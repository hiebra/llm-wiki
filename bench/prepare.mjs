#!/usr/bin/env node
// Prepares what a run needs, into .tmp/bench/prepared/:
// - the distribution built from this repository's build (build/build.mjs) at
//   the upstream ref of pins.json, so a run measures the adaptations as they
//   are in the working tree;
// - upstream at the commit of pins.json: its behavioural cases
//   (tests/promptfooconfig.yaml) and its golden wiki fixture;
// - the resolved cases (bench/cases.json with the upstream prompt and rubric
//   filled in), each with a hash, so results of different cases never mix.
//
//   node bench/prepare.mjs
//
// Needs git, Python 3 and network (or LLM_WIKI_UPSTREAM pointing to a clone).

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { build, listFiles } from '../build/build.mjs';
import { BENCH, PREPARED, loadPins, main, opencodeVersion, readJson, sha256, stop, writeJson } from './lib.mjs';

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.error || r.status !== 0) stop(`git ${args.join(' ')} failed: ${r.stderr || r.error}`);
  return r.stdout;
}

function fetchUpstream(pins, dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const url = process.env.LLM_WIKI_UPSTREAM || `https://github.com/${pins.upstream.repository}.git`;
  git(['init', '-q'], dir);
  git(['config', 'core.autocrlf', 'false'], dir);
  git(['fetch', '-q', '--depth', '1', url, pins.upstream.commit], dir);
  git(['checkout', '-q', 'FETCH_HEAD'], dir);
  const commit = git(['rev-parse', 'HEAD'], dir).trim();
  if (commit !== pins.upstream.commit) stop(`upstream is at ${commit}, not ${pins.upstream.commit}`);
}

// The prompt and the llm-rubric of an upstream promptfoo case, by description.
// Only the shapes used by upstream's file are read; anything else fails loudly.
function upstreamCase(yaml, description) {
  const blocks = yaml.split(/\n {2}- description: /).slice(1);
  const unquote = (s) => {
    const t = s.trim();
    if (t.startsWith('"')) return JSON.parse(t);
    if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    return t;
  };
  for (const block of blocks) {
    const [first] = block.split('\n', 1);
    if (unquote(first) !== description) continue;
    const prompt = block.match(/\n\s+prompt: (.+)/)?.[1];
    const rubric = block.match(/- type: llm-rubric\n\s+value: (.+)/)?.[1];
    if (!prompt || !rubric) stop(`upstream case "${description}" has no prompt or llm-rubric in the expected form`);
    return { prompt: unquote(prompt), rubric: unquote(rubric) };
  }
  return stop(`upstream case "${description}" was not found in tests/promptfooconfig.yaml`);
}

main(async () => {
  const pins = loadPins();
  const version = opencodeVersion();
  if (!version) stop(`opencode was not found; install it with: npm i -g @opencode/cli@${pins.opencode}`);
  if (version !== pins.opencode) console.log(`warning: opencode ${version} is installed; pins.json pins ${pins.opencode}`);

  const up = join(PREPARED, 'upstream');
  fetchUpstream(pins, up);

  const dist = join(PREPARED, 'dist');
  const built = build({ ref: pins.upstream.ref, out: dist });
  if (built.problems.length) stop(`the build does not hold its invariants:\n${built.problems.join('\n')}`);
  const archive = built.archive;
  const archiveSha256 = sha256(readFileSync(archive));

  const golden = join(PREPARED, 'fixtures', 'golden');
  rmSync(golden, { recursive: true, force: true });
  cpSync(join(up, 'tests', 'fixtures', 'golden-wiki'), golden, { recursive: true });
  const goldenHash = sha256(listFiles(golden).map((f) => `${f}\0${sha256(readFileSync(join(golden, f)))}`).join('\n'));
  const fixtures = { empty: { hash: sha256('empty') }, golden: { path: golden, hash: goldenHash } };

  const yaml = readFileSync(join(up, 'tests', 'promptfooconfig.yaml'), 'utf8');
  const spec = readJson(join(BENCH, 'cases.json'));
  const ids = new Set();
  const cases = spec.cases.map((c) => {
    if (ids.has(c.id)) stop(`case ${c.id} is defined twice`);
    ids.add(c.id);
    if (!fixtures[c.fixture]) stop(`case ${c.id}: unknown fixture ${c.fixture}`);
    const text = c.upstream ? upstreamCase(yaml, c.upstream) : { prompt: c.prompt, rubric: c.rubric };
    if (!text.rubric) stop(`case ${c.id} has no rubric`);
    for (const m of c.modes) if (!['natural', 'router', 'command'].includes(m)) stop(`case ${c.id}: unknown mode ${m}`);
    if (c.modes.includes('command') && !c.command) stop(`case ${c.id}: mode command needs a command`);
    const resolved = { ...c, ...text, source: c.upstream ? `${pins.upstream.repository}@${pins.upstream.commit}:tests/promptfooconfig.yaml` : 'bench/cases.json' };
    resolved.hash = sha256(JSON.stringify({ ...resolved, fixtureHash: fixtures[c.fixture].hash })).slice(0, 16);
    return resolved;
  });

  writeJson(join(PREPARED, 'prepared.json'), {
    preparedAt: new Date().toISOString(),
    opencode: version,
    upstream: pins.upstream,
    build: { version: built.version, upstreamCommit: built.commit, archive, archiveSha256, id: `${built.version}@${archiveSha256.slice(0, 12)}` },
    fixtures,
    cases,
  });
  if (!existsSync(archive)) stop('the archive was not written');
  console.log(`OK: prepared llm-wiki ${built.version} (archive ${archiveSha256.slice(0, 12)}), opencode ${version}, ${cases.length} cases`);
});
