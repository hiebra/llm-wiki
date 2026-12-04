// Tests of the build and of the installer. They need no model: they build the
// distribution once from upstream (LLM_WIKI_REF, default v1.0.0; network, or
// a local clone in LLM_WIKI_UPSTREAM) and check what can be verified mechanically.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { before, after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { adaptText, build, invariants, listFiles, python } from '../build/build.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REF = process.env.LLM_WIKI_REF || 'v1.0.0';
const WORK = mkdtempSync(join(tmpdir(), 'llm-wiki-test-'));
const OUT = join(WORK, 'dist');
let built;
let archive;
let installer;
let tree;

before(() => {
  built = build({ ref: REF, out: OUT });
  archive = built.archive;
  installer = join(OUT, 'llm-wiki-install.mjs');
  tree = join(OUT, 'tree');
});
after(() => rmSync(WORK, { recursive: true, force: true }));

let counter = 0;
const folder = (name = 'folder') => {
  const dir = join(WORK, `${name}-${++counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

function install(args, cwd) {
  const r = spawnSync(process.execPath, [installer, ...args], { cwd, encoding: 'utf8' });
  const lines = r.stdout.trim().split('\n');
  return { code: r.status, out: r.stdout, err: r.stderr, last: lines[lines.length - 1] };
}

const markdown = (dir) => listFiles(dir).filter((f) => f.endsWith('.md')).map((f) => ({ f, text: readFileSync(join(dir, f), 'utf8') }));

// Every path of the installation that a text mentions, under the given prefix.
function mentioned(dir, prefix) {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}((?:skills/wiki-manager|commands)/[A-Za-z0-9_./-]*[A-Za-z0-9])`, 'g');
  return [...new Set(markdown(dir).flatMap(({ text }) => [...text.matchAll(re)].map((m) => m[1])))];
}

// ---------- the distribution ----------

test('the build reports the upstream version and commit', () => {
  const manifest = JSON.parse(readFileSync(join(tree, 'llm-wiki.json'), 'utf8'));
  assert.equal(manifest.name, 'llm-wiki');
  assert.equal(manifest.version, built.version);
  assert.equal(manifest.upstream.repository, 'nvk/llm-wiki');
  assert.equal(manifest.upstream.ref, REF);
  assert.match(manifest.upstream.commit, /^[0-9a-f]{40}$/);
  assert.equal(manifest.upstream.commit, built.commit);
});

test('the distribution is one .agents folder with the commands and the skill', () => {
  const files = listFiles(join(tree, '.agents'));
  assert.ok(files.includes('commands/wiki.md'));
  assert.ok(files.includes('skills/wiki-manager/SKILL.md'));
  assert.ok(files.includes('skills/wiki-manager/LICENSE'));
  assert.ok(files.includes('skills/wiki-manager/bin/llm-wiki'));
  assert.ok(files.includes('skills/wiki-manager/bin/llm-wiki-session'));
  assert.ok(files.some((f) => f.startsWith('skills/wiki-manager/references/')));
  for (const f of files) assert.match(f, /^(commands\/wiki(-[a-z-]+)?\.md|skills\/wiki-manager\/.+)$/, f);
  assert.deepEqual(readdirSync(tree).sort(), ['.agents', 'llm-wiki.json']);
});

test('every command is /wiki or /wiki-<name>', () => {
  const commands = readdirSync(join(tree, '.agents', 'commands'));
  assert.ok(commands.length >= 20, `only ${commands.length} commands`);
  for (const c of commands) assert.match(c, /^wiki(-[a-z-]+)?\.md$/);
});

test('the distribution holds its invariants', () => {
  assert.deepEqual(invariants(tree), []);
});

test('the invariants catch what must not be left', () => {
  const bad = folder('bad');
  const write = (path, text) => { mkdirSync(dirname(join(bad, path)), { recursive: true }); writeFileSync(join(bad, path), text); };
  write('.agents/skills/wiki-manager/LICENSE', 'x');
  write('.agents/commands/wiki.md', [
    'Run /wiki:lint now.',
    'Use ${CLAUDE_PLUGIN_ROOT}/bin/llm-wiki here.',
    'Read `skills/wiki-manager/references/x.md`.',
    'Read `.claude/skills/wiki-manager/references/x.md`.',
    'See /wiki-nothing and `.agents/skills/wiki-manager/references/none.md`.',
  ].join('\n'));
  const problems = invariants(bad).join('\n');
  for (const expected of ['a /wiki: reference is left', 'CLAUDE_PLUGIN_ROOT is left', 'a path relative to the plugin root is left',
    'a path of another agent is written out', '/wiki-nothing is mentioned and does not exist', 'references/none.md is mentioned and does not exist']) {
    assert.ok(problems.includes(expected), `${expected}\n${problems}`);
  }
});

test('the upstream license is included unchanged', () => {
  const text = readFileSync(join(tree, '.agents', 'skills', 'wiki-manager', 'LICENSE'), 'utf8');
  assert.match(text, /^MIT License/);
  assert.match(text, /Copyright \(c\) \d{4} nvk/);
});

test('the same input gives the same archive', () => {
  const again = build({ ref: REF, out: join(WORK, 'dist-again') });
  assert.ok(readFileSync(again.archive).equals(readFileSync(archive)));
});

test('a suffix gives a version of its own', () => {
  const r = build({ ref: REF, suffix: '2', out: join(WORK, 'dist-suffix') });
  assert.equal(r.version, `${built.version}+2`);
  assert.ok(existsSync(join(WORK, 'dist-suffix', `llm-wiki-${built.version}_2.tar.gz`)));
});

test('the mechanical adaptations rewrite what depends on the plugin', () => {
  const text = [
    'allowed-tools: Read, Bash(python3:*), Bash(${CLAUDE_PLUGIN_ROOT}/bin/llm-wiki:*)',
    'Run /wiki:ingest or /wiki:*.',
    '"${CLAUDE_PLUGIN_ROOT}/bin/llm-wiki" lint',
    'scripts/llm-wiki retract --value x',
    'llm-wiki-session status',
    'Read `skills/wiki-manager/references/x.md`, `commands/wiki.md` and `commands/lint.md`.',
  ].join('\n');
  assert.equal(adaptText(text, ['llm-wiki-session']), [
    'allowed-tools: Read, Bash(python3:*)',
    'Run /wiki-ingest or /wiki-*.',
    'python3 .agents/skills/wiki-manager/bin/llm-wiki lint',
    'python3 .agents/skills/wiki-manager/bin/llm-wiki retract --value x',
    'python3 .agents/skills/wiki-manager/bin/llm-wiki-session status',
    'Read `.agents/skills/wiki-manager/references/x.md`, `.agents/commands/wiki.md` and `.agents/commands/wiki-lint.md`.',
  ].join('\n'));
});

// ---------- the installer ----------

test('the installer is stamped with the version', () => {
  assert.equal(install(['--version']).out.trim(), built.version);
});

test('inside a project: paths relative to the project root, and all of them exist', () => {
  const project = folder('project');
  const r = install(['.claude', '--from', archive], project);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.last, /^OK: llm-wiki .* installed .*paths relative to the project root/);
  const dest = join(project, '.claude');
  for (const { f, text } of markdown(dest)) assert.ok(!/\.agents\/(skills\/wiki-manager|commands)/.test(text), `${f} still has .agents/`);
  const paths = mentioned(dest, '.claude/');
  assert.ok(paths.length > 10, `only ${paths.length} paths mentioned`);
  for (const p of paths) assert.ok(existsSync(join(dest, p)), `.claude/${p} is mentioned and does not exist`);
  assert.deepEqual(listFiles(dest).filter((f) => !f.endsWith('.llm-wiki-install.json')), listFiles(join(tree, '.agents')));
});

test('the same works for any folder name', () => {
  const project = folder('project');
  assert.equal(install(['.opencode', '--from', archive], project).code, 0);
  const dest = join(project, '.opencode');
  for (const p of mentioned(dest, '.opencode/')) assert.ok(existsSync(join(dest, p)), p);
  assert.ok(readFileSync(join(dest, 'commands', 'wiki-session.md'), 'utf8').includes('python3 .opencode/skills/wiki-manager/bin/llm-wiki-session'));
});

test('outside the project: absolute paths, quoted when the folder has a space', () => {
  const project = folder('project');
  const dest = join(folder('global dir'), 'opencode');
  const r = install([dest, '--from', archive], project);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.last, /absolute paths, for this machine only/);
  const prefix = `${dest.split('\\').join('/')}/`;
  const paths = mentioned(dest, prefix);
  assert.ok(paths.length > 10);
  for (const p of paths) assert.ok(existsSync(join(dest, p)), p);
  assert.ok(readFileSync(join(dest, 'commands', 'wiki-session.md'), 'utf8').includes(`python3 "${prefix}skills/wiki-manager/bin/llm-wiki-session"`));
  assert.ok(!existsSync(join(project, '.agents')));
});

test('the helpers start from where they are installed', () => {
  const project = folder('project');
  install(['.claude', '--from', archive], project);
  const py = python();
  for (const helper of ['llm-wiki', 'llm-wiki-session']) {
    const r = spawnSync(py[0], [...py.slice(1), `.claude/skills/wiki-manager/bin/${helper}`, '--help'], { cwd: project, encoding: 'utf8' });
    assert.equal(r.status, 0, `${helper}: ${r.stderr}`);
  }
});

test('installing again changes no file', () => {
  const project = folder('project');
  install(['.claude', '--from', archive], project);
  const dest = join(project, '.claude');
  const before = listFiles(dest).map((f) => `${f} ${statSync(join(dest, f)).mtimeMs}`);
  const r = install(['.claude', '--from', archive], project);
  assert.equal(r.code, 0);
  assert.match(r.last, /^OK: nothing to do/);
  assert.deepEqual(listFiles(dest).map((f) => `${f} ${statSync(join(dest, f)).mtimeMs}`), before);
});

test('--check passes as installed and fails naming what was modified or is missing', () => {
  const project = folder('project');
  install(['.claude', '--from', archive], project);
  assert.equal(install(['.claude', '--check'], project).code, 0);
  writeFileSync(join(project, '.claude', 'commands', 'wiki-lint.md'), 'changed');
  rmSync(join(project, '.claude', 'skills', 'wiki-manager', 'SKILL.md'));
  const r = install(['.claude', '--check'], project);
  assert.equal(r.code, 1);
  assert.match(r.out, /modified: commands\/wiki-lint\.md/);
  assert.match(r.out, /missing: skills\/wiki-manager\/SKILL\.md/);
  assert.match(r.last, /^ERROR: /);
  // Installing again repairs it.
  assert.equal(install(['.claude', '--from', archive], project).code, 0);
  assert.equal(install(['.claude', '--check'], project).code, 0);
});

test('--check fails where nothing is installed', () => {
  const r = install(['.claude', '--check'], folder('project'));
  assert.equal(r.code, 1);
  assert.match(r.last, /^ERROR: llm-wiki is not installed/);
});

test('other files of the destination are left alone, and not overwritten without --force', () => {
  const project = folder('project');
  const dest = join(project, '.claude');
  mkdirSync(join(dest, 'commands'), { recursive: true });
  writeFileSync(join(dest, 'commands', 'mine.md'), 'my own command');
  writeFileSync(join(dest, 'commands', 'wiki-lint.md'), 'my own lint');
  const refused = install(['.claude', '--from', archive], project);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /commands\/wiki-lint\.md/);
  assert.equal(readFileSync(join(dest, 'commands', 'wiki-lint.md'), 'utf8'), 'my own lint');
  assert.ok(!existsSync(join(dest, 'skills')));
  assert.equal(install(['.claude', '--from', archive, '--force'], project).code, 0);
  assert.equal(readFileSync(join(dest, 'commands', 'mine.md'), 'utf8'), 'my own command');
  assert.notEqual(readFileSync(join(dest, 'commands', 'wiki-lint.md'), 'utf8'), 'my own lint');
});

test('a file that is not a distribution is refused', () => {
  const project = folder('project');
  const fake = join(project, 'fake.tar.gz');
  writeFileSync(fake, 'not an archive');
  const r = install(['.claude', '--from', fake], project);
  assert.equal(r.code, 1);
  assert.match(r.last, /^ERROR: the archive is not a \.tar\.gz/);
  assert.ok(!existsSync(join(project, '.claude')));
});

test('the installer in the repository asks for --from, since it is not from a release', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'install', 'llm-wiki-install.mjs'), '.claude'], { cwd: folder('project'), encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /ERROR: this installer is not from a release/);
});
