#!/usr/bin/env node
// Builds the distribution from an upstream release of nvk/llm-wiki.
//
//   node build/build.mjs --ref v1.0.0 [--suffix 2] [--out dist] [--upstream <url or path>] [--draft]
//
// 1. Fetches upstream at <ref> into a temporary folder.
// 2. Copies the Claude Code plugin (commands, the wiki-manager skill, the
//    helpers) and the upstream license into `.agents/`.
// 3. Applies the mechanical adaptations (`adaptText`) and then the manual ones
//    (`adaptations.patch`).
// 4. Checks the invariants of the result.
// 5. Writes, into <out>:
//      llm-wiki-<version>.tar.gz   the distribution, with the `+` of a version
//                                  written `_` (GitHub may rename it in asset names)
//      llm-wiki-install.mjs        the installer, stamped with the version
//      tree/                       the same content, unpacked (for the tests)
//
// --draft writes the result even when it does not hold its invariants, and
// lists what fails. It is for working on `adaptations.patch` when a new
// upstream release changes a text; a draft is never published.
//
// The last line is `OK: …` (exit code 0) or `ERROR: …` (exit code 1).
// LLM_WIKI_UPSTREAM replaces the upstream URL (for example, a local clone).
// Needs git and Python 3. No dependencies.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const PATCH = join(HERE, 'adaptations.patch');
const INSTALLER = join(ROOT, 'install', 'llm-wiki-install.mjs');
const SKILL = '.agents/skills/wiki-manager';
const COMMANDS = '.agents/commands';
const BIN = `${SKILL}/bin`;

class Failure extends Error {}
const fail = (message) => { throw new Failure(message); };

function run(cmd, args, { cwd, allowFailure = false } = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.error) {
    if (allowFailure) return { status: 1, stdout: '', stderr: String(r.error) };
    fail(`could not run ${cmd}: ${r.error.message}`);
  }
  if (r.status !== 0 && !allowFailure) {
    fail(`${cmd} ${args.join(' ')} exited with code ${r.status}\n${r.stderr || ''}${r.stdout || ''}`.trim());
  }
  return r;
}
const git = (args, opts) => run('git', args, opts);

export function python() {
  for (const c of [['python3'], ['py', '-3'], ['python']]) {
    const r = spawnSync(c[0], [...c.slice(1), '--version'], { encoding: 'utf8' });
    if (!r.error && r.status === 0 && /^Python 3\./.test(`${r.stdout}${r.stderr}`.trim())) return c;
  }
  return fail('Python 3 was not found (python3, py -3 or python)');
}

// Every file under `dir`, as paths relative to it with `/`, sorted.
export function listFiles(dir, base = dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? listFiles(p, base) : [relative(base, p).split(sep).join('/')];
  }).sort();
}

function copy(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

// ---------- mechanical adaptations ----------

// The original texts are written for an installed plugin. These rules, applied
// line by line to every Markdown file, make them refer to the distribution:
// 1. `/wiki:<command>` becomes `/wiki-<command>`: outside a plugin there is no
//    `wiki:` namespace, and `:` is not valid in a file name on Windows.
// 2. `${CLAUDE_PLUGIN_ROOT}/bin/<helper>` becomes `python3 <BIN>/<helper>`;
//    in `allowed-tools` the entry is dropped, because those commands already
//    allow `Bash(python3:*)`.
// 3. `scripts/<helper> <args>`, the path in a checkout of upstream, becomes
//    the same invocation; so does `llm-wiki-session` used as a command.
// 4. Paths relative to the plugin root (`skills/wiki-manager/…`,
//    `commands/<command>.md`) become paths in the distribution.
export function adaptText(text, scripts) {
  const names = ['llm-wiki', ...scripts].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const reScripts = new RegExp(`(^|[^A-Za-z0-9_./-])scripts/(${names}) `, 'g');
  return text.split('\n').map((line) => {
    let l = line.replace(/\/wiki:/g, '/wiki-');
    const allowed = /^allowed-tools:/.test(l);
    if (allowed) l = l.replace(/, Bash\(\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/[^)]*\)/g, '');
    if (!allowed) l = l.replace(/"?\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/([A-Za-z0-9_.-]+)"?/g, `python3 ${BIN}/$1`);
    if (!allowed) l = l.replace(reScripts, `$1python3 ${BIN}/$2 `);
    l = l.replace(/^llm-wiki-session /, `python3 ${BIN}/llm-wiki-session `);
    l = l.replace(/`llm-wiki-session (disable|enable)/g, `\`python3 ${BIN}/llm-wiki-session $1`);
    l = l.replace(/`skills\/wiki-manager\//g, `\`${SKILL}/`);
    l = l.replace(/`commands\/wiki\.md/g, `\`${COMMANDS}/wiki.md`);
    l = l.replace(/`commands\/([a-z-]+)\.md/g, `\`${COMMANDS}/wiki-$1.md`);
    return l;
  }).join('\n');
}

// ---------- building the tree ----------

function fetchUpstream(upstream, ref, dir) {
  mkdirSync(dir, { recursive: true });
  git(['init', '-q'], { cwd: dir });
  // Upstream's files are taken byte for byte: no line-ending conversion, which
  // git does by default on Windows and would keep the patch from applying.
  git(['config', 'core.autocrlf', 'false'], { cwd: dir });
  const r = git(['fetch', '-q', '--depth', '1', upstream, ref], { cwd: dir, allowFailure: true });
  if (r.status !== 0) fail(`could not fetch ${ref} from ${upstream}\n${r.stderr || ''}`.trim());
  git(['checkout', '-q', 'FETCH_HEAD'], { cwd: dir });
  return {
    commit: git(['rev-parse', 'HEAD'], { cwd: dir }).stdout.trim(),
    // Seconds since the epoch of the upstream commit: the date of every file in the archive.
    time: Number(git(['log', '-1', '--format=%ct'], { cwd: dir }).stdout.trim()),
  };
}

function buildTree(up, stage, config) {
  const v = join(up, config.variant);
  for (const f of listFiles(join(v, 'skills', 'wiki-manager'))) copy(join(v, 'skills', 'wiki-manager', f), join(stage, SKILL, f));
  for (const f of readdirSync(join(v, 'bin'))) copy(join(v, 'bin', f), join(stage, BIN, f));
  for (const s of config.scripts) copy(join(up, 'scripts', s), join(stage, BIN, s));
  copy(join(up, 'LICENSE'), join(stage, SKILL, 'LICENSE'));
  for (const f of readdirSync(join(v, 'commands')).filter((n) => n.endsWith('.md'))) {
    copy(join(v, 'commands', f), join(stage, COMMANDS, f === 'wiki.md' ? f : `wiki-${f}`));
  }
  for (const f of listFiles(join(stage, '.agents')).filter((p) => p.endsWith('.md'))) {
    const file = join(stage, '.agents', f);
    writeFileSync(file, adaptText(readFileSync(file, 'utf8'), config.scripts));
  }
}

function applyPatch(stage) {
  if (readFileSync(PATCH, 'utf8').trim() === '') return;
  git(['init', '-q'], { cwd: stage });
  git(['config', 'core.autocrlf', 'false'], { cwd: stage });
  const r = git(['apply', PATCH], { cwd: stage, allowFailure: true });
  rmSync(join(stage, '.git'), { recursive: true, force: true });
  if (r.status !== 0) {
    fail(`adaptations.patch does not apply: upstream changed a text that the patch modifies\n${r.stderr || ''}`.trim());
  }
}

// ---------- invariants ----------

// Accepted exceptions, each with its reason; any other match fails the build.
// - Commands upstream mentions knowing they do not exist ("There is no /wiki:migrate").
const NO_SUCH_COMMAND = new Set(['migrate']);
// - Text that matches a pattern but is not an instruction for this distribution
//   (fixed string looked for in the line): it describes upstream's plugin for Codex.
const ALLOWED = ['call the copied helper in the plugin root'];

// Returns the list of problems of a built tree; empty when it is sound.
export function invariants(tree) {
  const problems = [];
  const files = listFiles(join(tree, '.agents'));
  const lines = [];
  for (const f of files.filter((p) => p.endsWith('.md'))) {
    readFileSync(join(tree, '.agents', f), 'utf8').replace(/\r\n/g, '\n').split('\n')
      .forEach((l, i) => lines.push({ f: `.agents/${f}`, n: i + 1, l }));
  }
  const check = (what, re) => {
    for (const { f, n, l } of lines) {
      if (re.test(l) && !/^allowed-tools:/.test(l) && !ALLOWED.some((a) => l.includes(a))) problems.push(`${what}: ${f}:${n}: ${l.trim()}`);
    }
  };
  check('a /wiki: reference is left', /\/wiki:/);
  check('CLAUDE_PLUGIN_ROOT is left', /CLAUDE_PLUGIN_ROOT/);
  check('the installed plugin root is mentioned', /[Pp]lugin root|installed plugin/);
  check('a path relative to the plugin root is left', /`(skills|commands)\//);
  check('an upstream scripts/ invocation is left', /(^|[\s|;&(`])scripts\/[A-Za-z0-9_.-]+ +[A-Za-z-]/);
  check('a conflict marker is left', /^(<<<<<<<|>>>>>>>)( |$)/);
  check('a path of another agent is written out', /`\.(claude|opencode)\/(skills|commands)\//);

  const unique = (re, pick) => [...new Set(lines.flatMap(({ l }) => [...l.matchAll(re)].map(pick)))].sort();
  for (const name of unique(/(^|[^A-Za-z0-9_./-])\/wiki-([a-z][a-z-]*[a-z])/g, (m) => m[2])) {
    if (!NO_SUCH_COMMAND.has(name) && !existsSync(join(tree, COMMANDS, `wiki-${name}.md`))) problems.push(`/wiki-${name} is mentioned and does not exist`);
  }
  for (const path of unique(/(\.agents\/(?:skills|commands)\/[A-Za-z0-9_./-]*[A-Za-z0-9])/g, (m) => m[1])) {
    if (!existsSync(join(tree, path))) problems.push(`${path} is mentioned and does not exist`);
  }
  if (files.some((f) => basename(f) === 'plugin.json')) problems.push('plugin.json was copied');
  if (!existsSync(join(tree, SKILL, 'LICENSE'))) problems.push('the upstream license is missing');
  const links = [];
  (function walk(dir) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) links.push(relative(tree, join(dir, e.name)));
      else if (e.isDirectory()) walk(join(dir, e.name));
    }
  })(join(tree, '.agents'));
  if (links.length) problems.push(`there are symbolic links: ${links.join(', ')}`);
  return problems;
}

// ---------- the archive ----------

function tarHeader(name, size, mtime) {
  const h = Buffer.alloc(512);
  let prefix = '';
  let rest = name;
  if (Buffer.byteLength(rest) > 100) {
    // A long path is split at a `/`: the first part goes in the prefix field.
    let i = name.indexOf('/');
    while (i !== -1 && Buffer.byteLength(name.slice(i + 1)) > 100) i = name.indexOf('/', i + 1);
    if (i === -1 || Buffer.byteLength(name.slice(0, i)) > 155) fail(`path too long for the archive: ${name}`);
    prefix = name.slice(0, i);
    rest = name.slice(i + 1);
  }
  h.write(rest, 0, 100, 'utf8');
  h.write('0000644\0', 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  h.write(`${mtime.toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');
  h.write('0', 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

// A .tar.gz with the given entries ({ name, data }), in order. Deterministic:
// fixed owner, mode and date, so the same content gives the same bytes.
export function tarGz(entries, mtime) {
  const parts = [];
  for (const { name, data } of entries) {
    parts.push(tarHeader(name, data.length, mtime), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts), { level: 9 });
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// ---------- main ----------

function parseArgs(argv) {
  const args = { out: 'dist' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--ref', '--suffix', '--out', '--upstream'].includes(a)) args[a.slice(2)] = argv[++i];
    else if (a === '--draft') args.draft = true;
    else fail(`unknown option ${a}. Options: --ref <tag or commit>, --suffix <n>, --out <dir>, --upstream <url or path>, --draft`);
  }
  if (!args.ref) fail('--ref <tag or commit> is required, for example --ref v1.0.0');
  if (args.suffix !== undefined && !/^[1-9]\d*$/.test(args.suffix)) fail('--suffix takes a number, for example --suffix 2');
  return args;
}

// The name of the archive of a version. A `+` is written `_`, because GitHub
// may rename asset names with special characters (1.0.0+2 -> llm-wiki-1.0.0_2.tar.gz).
export function archiveName(version) {
  return `llm-wiki-${version.replace('+', '_')}.tar.gz`;
}

export function build({ ref, suffix, out, upstream, draft = false }) {
  const config = JSON.parse(readFileSync(join(HERE, 'upstream.json'), 'utf8'));
  const url = upstream || process.env.LLM_WIKI_UPSTREAM || `https://github.com/${config.repository}.git`;
  const tmp = mkdtempSync(join(tmpdir(), 'llm-wiki-build-'));
  try {
    const up = join(tmp, 'upstream');
    const stage = join(tmp, 'stage');
    const { commit, time } = fetchUpstream(url, ref, up);
    const upstreamVersion = JSON.parse(readFileSync(join(up, config.variant, '.claude-plugin', 'plugin.json'), 'utf8')).version;
    if (/^v\d/.test(ref) && ref !== `v${upstreamVersion}`) fail(`${ref} declares version ${upstreamVersion} in its plugin.json`);
    // A fix of this repository's own adaptations is build metadata (semver):
    // 1.0.0+2 is not ordered before 1.0.0, as the pre-release 1.0.0-2 would be.
    const version = suffix ? `${upstreamVersion}+${suffix}` : upstreamVersion;

    mkdirSync(stage, { recursive: true });
    buildTree(up, stage, config);
    applyPatch(stage);

    const problems = invariants(stage);
    const py = python();
    for (const helper of ['llm-wiki', ...config.scripts]) {
      const r = run(py[0], [...py.slice(1), join(stage, BIN, helper), '--help'], { allowFailure: true });
      if (r.status !== 0) problems.push(`${BIN}/${helper} --help fails`);
    }
    if (problems.length && !draft) fail(`the distribution does not hold its invariants:\n${problems.join('\n')}`);

    const files = listFiles(join(stage, '.agents')).map((f) => ({ name: `.agents/${f}`, data: readFileSync(join(stage, '.agents', f)) }));
    const manifest = {
      name: 'llm-wiki',
      version,
      upstream: { repository: config.repository, ref, commit, version: upstreamVersion },
      files: Object.fromEntries(files.map(({ name, data }) => [name, sha256(data)])),
    };
    const entries = [{ name: 'llm-wiki.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) }, ...files];

    const outDir = resolve(out);
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    const archive = archiveName(version);
    writeFileSync(join(outDir, archive), tarGz(entries, time));
    const installer = readFileSync(INSTALLER, 'utf8');
    if (!installer.includes("const VERSION = '0.0.0-dev';")) fail('the installer has no version line to stamp');
    writeFileSync(join(outDir, 'llm-wiki-install.mjs'), installer.replace("const VERSION = '0.0.0-dev';", `const VERSION = '${version}';`));
    for (const { name, data } of entries) {
      mkdirSync(dirname(join(outDir, 'tree', name)), { recursive: true });
      writeFileSync(join(outDir, 'tree', name), data);
    }
    return { version, commit, archive: join(outDir, archive), files: files.length, problems };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const r = build(parseArgs(process.argv.slice(2)));
    if (r.problems.length) {
      console.log(r.problems.join('\n'));
      console.log(`ERROR: draft of llm-wiki ${r.version} written; it does not hold its invariants and must not be published`);
      process.exit(1);
    }
    console.log(`OK: llm-wiki ${r.version} built from upstream ${r.commit.slice(0, 7)}: ${r.files} files in ${relative(process.cwd(), r.archive) || r.archive}`);
  } catch (e) {
    if (!(e instanceof Failure)) throw e;
    const [first, ...rest] = e.message.split('\n');
    if (rest.length) console.log(rest.join('\n'));
    console.log(`ERROR: ${first}`);
    process.exitCode = 1;
  }
}
