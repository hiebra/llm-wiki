// Detection test with the real OpenCode: installs the distribution into a
// project and checks, through `opencode serve`, that OpenCode lists the router
// command, every /wiki-<name> command and the wiki-manager skill. It needs no
// model and no key: nothing is sent to a model. It is skipped when the
// `opencode` command is not installed (CI installs the version of
// bench/pins.json on Linux).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { build } from '../build/build.mjs';
import { isolatedEnv, loadPins, opencodeVersion, startServer, waitForCommands } from '../bench/lib.mjs';

const REF = process.env.LLM_WIKI_REF || 'v1.0.0';
const version = opencodeVersion();
const skip = version ? false : 'opencode is not installed';
let WORK;
let server;
let commandFiles;

before(async () => {
  if (skip) return;
  WORK = mkdtempSync(join(tmpdir(), 'llm-wiki-opencode-'));
  const out = join(WORK, 'dist');
  const built = build({ ref: REF, out });
  const project = join(WORK, 'project');
  const home = join(WORK, 'home');
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: project });
  const r = spawnSync(process.execPath, [join(out, 'llm-wiki-install.mjs'), '.opencode', '--from', built.archive], { cwd: project, encoding: 'utf8' });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  commandFiles = readdirSync(join(project, '.opencode', 'commands')).filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3)).sort();
  server = await startServer(project, isolatedEnv(home));
});
after(() => {
  server?.stop();
  if (WORK) rmSync(WORK, { recursive: true, force: true });
});

test('the installed OpenCode is the pinned version', { skip }, () => {
  assert.equal(version, loadPins().opencode);
});

test('OpenCode lists /wiki and every installed /wiki-<name> command', { skip }, async () => {
  assert.ok(commandFiles.includes('wiki'));
  assert.ok(commandFiles.length > 1);
  const names = await waitForCommands(server.api, (n) => commandFiles.every((c) => n.includes(c)));
  const listed = names.filter((n) => n === 'wiki' || n.startsWith('wiki-'));
  assert.deepEqual(listed, commandFiles);
});

test('OpenCode lists the wiki-manager skill', { skip }, async () => {
  let skills = [];
  for (let i = 0; i < 40 && !skills.includes('wiki-manager'); i++) {
    const r = await server.api('GET', '/api/skill');
    skills = (r.data?.data ?? []).map((s) => s.name ?? s.id);
    if (!skills.includes('wiki-manager')) await new Promise((res) => setTimeout(res, 500));
  }
  assert.ok(skills.includes('wiki-manager'), `skills listed: ${skills.join(', ')}`);
});
