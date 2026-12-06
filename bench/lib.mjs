// Shared helpers of the behavioural bench. No dependencies.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BENCH = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(BENCH, '..');
export const WORK = join(ROOT, '.tmp', 'bench');
export const PREPARED = join(WORK, 'prepared');
// Where results are stored; BENCH_RESULTS moves them (for example, for a smoke run).
export const RESULTS = process.env.BENCH_RESULTS ? resolve(process.env.BENCH_RESULTS) : join(BENCH, 'results');

export class Stop extends Error {}
export const stop = (message) => { throw new Stop(message); };

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');
export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
export function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const loadPins = () => readJson(join(BENCH, 'pins.json'));

// The singular form of a list option means the same: `--case a --case b` is `--cases a,b`.
const SINGULAR = { model: 'models', variant: 'variants', case: 'cases', mode: 'modes', cell: 'cells' };

// `--key value`, `--key=value` and `--flag`; repeated keys and commas make lists.
export function parseArgs(argv, { lists = [], flags = [] } = {}) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { args._.push(a); continue; }
    let [key, value] = a.slice(2).split(/=(.*)/s, 2);
    if (SINGULAR[key] && lists.includes(SINGULAR[key])) key = SINGULAR[key];
    if (flags.includes(key)) { args[key] = true; continue; }
    if (value === undefined) {
      value = argv[++i];
      if (value === undefined) stop(`--${key} needs a value`);
    }
    if (lists.includes(key)) args[key] = [...(args[key] ?? []), ...value.split(',').map((s) => s.trim()).filter(Boolean)];
    else args[key] = value;
  }
  return args;
}

export function main(fn) {
  fn().catch((e) => {
    if (!(e instanceof Stop)) throw e;
    console.log(`ERROR: ${e.message}`);
    process.exitCode = 1;
  });
}

// ---------- OpenCode ----------

const WIN = process.platform === 'win32';

export function opencodeVersion() {
  const r = spawnSync('opencode', ['--version'], { encoding: 'utf8', shell: WIN });
  if (r.error || r.status !== 0) return null;
  return r.stdout.trim().replace(/^opencode\s+v?/i, '').replace(/^v/, '');
}

// The environment of a run: everything of this process (keys included), with
// a home of its own, so no configuration, credential or wiki of the user is seen.
export function isolatedEnv(home, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    ...extra,
  };
}

// Starts `opencode serve` in `dir` and returns a small client of its API.
export async function startServer(dir, env, { timeoutMs = 30000 } = {}) {
  const child = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', '0'], { cwd: dir, env, shell: WIN, windowsHide: true });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  let url;
  let password;
  const started = Date.now();
  while (!(url && password)) {
    if (child.exitCode !== null) stop(`opencode serve exited: ${out.trim().slice(-500)}`);
    if (Date.now() - started > timeoutMs) { kill(child); stop(`opencode serve did not start in ${timeoutMs / 1000} s`); }
    await sleep(100);
    url = out.match(/listening on (http:\/\/\S+)/)?.[1];
    password = out.match(/server password (\S+)/)?.[1];
  }
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, 'content-type': 'application/json' };
  async function api(method, path, body) {
    const r = await fetch(url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: r.status, data };
  }
  return { api, stop: () => kill(child) };
}

function kill(child) {
  if (child.exitCode !== null) return;
  if (WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else child.kill('SIGTERM');
}

// Waits until the server lists what it loads from the project (it loads lazily).
export async function waitForCommands(api, predicate, timeoutMs = 30000) {
  const started = Date.now();
  let last = [];
  let stable = 0;
  while (Date.now() - started < timeoutMs) {
    const r = await api('GET', '/api/command');
    const names = (r.data?.data ?? []).map((c) => c.name).sort();
    stable = JSON.stringify(names) === JSON.stringify(last) ? stable + 1 : 0;
    last = names;
    if (predicate(names) && stable >= 2) return names;
    await sleep(500);
  }
  return last;
}

// "provider/model" and "provider/model#variant".
export function parseRef(text) {
  const [ref, variant] = text.split('#');
  const i = ref.indexOf('/');
  if (i <= 0) stop(`${text} is not provider/model`);
  return { ref, providerID: ref.slice(0, i), id: ref.slice(i + 1), variant };
}
export const cellName = (ref, variant) => `${ref}#${variant}`;

// The files under each root as label/relative path → content hash (without
// .git), to tell afterwards which files a run added, modified or removed.
export function snapshot(roots) {
  const out = new Map();
  const walk = (dir, rel, label) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (name === '.git') continue;
      const full = join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(full);
      if (st.isDirectory()) walk(full, r, label);
      else if (st.isFile()) out.set(`${label}/${r}`, sha256(readFileSync(full)));
    }
  };
  for (const [label, dir] of roots) walk(dir, '', label);
  return out;
}
export function changes(before, after) {
  const added = [...after.keys()].filter((k) => !before.has(k)).sort();
  const removed = [...before.keys()].filter((k) => !after.has(k)).sort();
  const modified = [...after.keys()].filter((k) => before.has(k) && before.get(k) !== after.get(k)).sort();
  return { added, modified, removed };
}

// ---------- results ----------

// Replaces the paths of a run, and anything that looks like a personal path,
// so a stored result says nothing about the machine it ran on.
export function scrubber(pairs) {
  const ordered = pairs.filter(([from]) => from).sort((a, b) => b[0].length - a[0].length);
  return (text) => {
    if (typeof text !== 'string') return text;
    let t = text;
    for (const [from, to] of ordered) {
      t = t.split(from).join(to);
      t = t.split(from.split('\\').join('/')).join(to);
    }
    return t
      .replace(/\/(?:home|Users)\/[^/\s"'`]+/g, '<path>')
      .replace(/\/root(?=[/\s"'`]|$)/g, '<path>')
      .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, '<path>')
      .replace(/\/tmp\/[^\s"'`)]*/g, '<tmp>');
  };
}

export function resultDirs(selection) {
  const dirs = selection.length ? selection.map((s) => resolve(s)) : (existsSync(RESULTS) ? readdirSync(RESULTS).map((d) => join(RESULTS, d)) : []);
  return dirs.filter((d) => existsSync(join(d, 'runs')));
}

export function loadResults(dirs) {
  const runs = [];
  for (const dir of dirs) {
    for (const f of readdirSync(join(dir, 'runs')).filter((n) => n.endsWith('.json')).sort()) {
      const run = readJson(join(dir, 'runs', f));
      const jf = join(dir, 'judgments', f);
      run.judgments = existsSync(jf) ? readJson(jf) : [];
      run.dir = dir;
      runs.push(run);
    }
  }
  return runs;
}

// Runs async jobs with at most `limit` at a time; `next()` decides whether to go on.
export async function pool(items, limit, worker, { shouldStop = () => false } = {}) {
  let i = 0;
  const workers = Array.from({ length: Math.max(1, limit) }, async () => {
    while (i < items.length && !shouldStop()) {
      const item = items[i++];
      await worker(item);
    }
  });
  await Promise.all(workers);
}

// Deterministic pseudo-random numbers (mulberry32), for shuffling and bootstrap.
export function random(seed) {
  let a = typeof seed === 'number' ? seed : Number.parseInt(sha256(String(seed)).slice(0, 8), 16);
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function shuffle(list, rnd) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
