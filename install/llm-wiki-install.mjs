#!/usr/bin/env node
// Installs the llm-wiki distribution into a folder that an agent reads.
//
//   node llm-wiki-install.mjs <destination> [--from <archive>] [--project <dir>] [--force]
//   node llm-wiki-install.mjs <destination> --check [--project <dir>]
//
// <destination> is the agent's folder: for example `.claude` or `.opencode`
// in a project, or `~/.claude` or `~/.config/opencode` for every project.
// The commands go to <destination>/commands and the skill to
// <destination>/skills/wiki-manager.
//
// The texts of the distribution name their own files with paths that start
// with `.agents/`. This program rewrites them for the destination:
// - inside the project (the current folder, or --project): relative to the
//   project root, so the result is the same on every machine;
// - anywhere else: absolute, so the result belongs to this machine.
//
// --from     the distribution archive (llm-wiki-<version>.tar.gz, with a `+` of
//            the version written `_`). Without it,
//            the archive of this installer's version is downloaded.
// --check    changes nothing; fails if what is installed was modified.
// --force    overwrites files of the destination that this program did not install.
//
// The last line is `OK: …` (exit code 0) or `ERROR: …` (exit code 1).
// Needs Node.js 22 or later. No dependencies.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

const VERSION = '0.0.0-dev';
const RELEASES = 'https://github.com/hiebra/llm-wiki/releases/download';
const RECORD = 'skills/wiki-manager/.llm-wiki-install.json';

class Failure extends Error {}
const fail = (message) => { throw new Failure(message); };
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const posix = (path) => path.split(sep).join('/');

function parseArgs(argv) {
  const args = { project: process.cwd(), check: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--from' || a === '--project') {
      if (argv[i + 1] === undefined) fail(`${a} needs a value`);
      args[a.slice(2)] = argv[++i];
    } else if (a === '--check' || a === '--force') args[a.slice(2)] = true;
    else if (a.startsWith('-')) fail(`unknown option ${a}; see --help`);
    else if (args.destination === undefined) args.destination = a;
    else fail(`only one destination is expected; got ${args.destination} and ${a}`);
  }
  if (args.destination === undefined) fail('a destination folder is required, for example .claude or ~/.config/opencode');
  return args;
}

// The files of a .tar.gz, as { name, data }. Only regular files; a path that
// would leave the folder it is unpacked in is refused.
function readArchive(buffer) {
  let tar;
  try {
    tar = gunzipSync(buffer);
  } catch {
    fail('the archive is not a .tar.gz');
  }
  const text = (from, length) => tar.toString('utf8', from, from + length).replace(/\0.*$/s, '');
  const entries = [];
  for (let at = 0; at + 512 <= tar.length;) {
    const name = text(at, 100);
    if (name === '') break;
    const prefix = text(at + 345, 155);
    const size = Number.parseInt(text(at + 124, 12).trim(), 8) || 0;
    const type = text(at + 156, 1);
    const path = prefix ? `${prefix}/${name}` : name;
    if (type === '0' || type === '') {
      if (isAbsolute(path) || path.split('/').includes('..')) fail(`the archive has an unsafe path: ${path}`);
      entries.push({ name: path, data: tar.subarray(at + 512, at + 512 + size) });
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

async function loadArchive(from) {
  if (from) {
    if (!existsSync(from)) fail(`${from} does not exist`);
    return readFileSync(from);
  }
  if (VERSION === '0.0.0-dev') fail('this installer is not from a release; give the archive with --from');
  // The tag keeps the `+` of a fix (v1.0.0+2), encoded in the URL; the archive
  // name writes it `_` (llm-wiki-1.0.0_2.tar.gz).
  const url = `${RELEASES}/${encodeURIComponent(`v${VERSION}`)}/llm-wiki-${VERSION.replace('+', '_')}.tar.gz`;
  let response;
  try {
    response = await fetch(url);
  } catch (e) {
    fail(`could not download ${url} (${e.cause?.code ?? e.message}); download it yourself and give it with --from`);
  }
  if (!response.ok) fail(`could not download ${url} (HTTP ${response.status}); download it yourself and give it with --from`);
  return Buffer.from(await response.arrayBuffer());
}

// Where the destination is, and the text that replaces `.agents/` in the paths.
function locate(destination, project) {
  const expanded = destination === '~' || destination.startsWith('~/') || destination.startsWith('~\\')
    ? join(homedir(), destination.slice(1))
    : destination;
  const root = resolve(project);
  const dest = resolve(root, expanded);
  const rel = relative(root, dest);
  const inside = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  return { dest, inside, prefix: `${posix(inside ? rel : dest)}/` };
}

// Rewrites the paths of a text for the destination. A path that is run with
// Python is quoted when the destination has a space in it.
function rewrite(text, prefix) {
  const quoted = /\s/.test(prefix);
  return text
    .replace(/python3 \.agents\/(skills\/wiki-manager\/bin\/[A-Za-z0-9_.-]+)/g, (_, path) => (quoted ? `python3 "${prefix}${path}"` : `python3 ${prefix}${path}`))
    .replace(/\.agents\/(?=(?:skills\/wiki-manager|commands)(?:\/|\b))/g, prefix);
}

// What the destination should hold: { relative path: data }.
function expected(entries, prefix) {
  const files = new Map();
  for (const { name, data } of entries) {
    if (!name.startsWith('.agents/')) continue;
    const path = name.slice('.agents/'.length);
    files.set(path, path.endsWith('.md') ? Buffer.from(rewrite(data.toString('utf8'), prefix)) : Buffer.from(data));
  }
  return files;
}

function readRecord(dest) {
  const file = join(dest, RECORD);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fail(`${posix(file)} is not valid JSON`);
  }
}

function removeEmptyDirs(dir, stopAt) {
  for (let d = dir; d !== stopAt && d.startsWith(stopAt); d = dirname(d)) {
    try {
      if (readdirSync(d).length > 0) return;
      rmdirSync(d);
    } catch {
      return;
    }
  }
}

function check(dest) {
  const record = readRecord(dest);
  if (!record) fail(`llm-wiki is not installed in ${posix(dest)}`);
  const wrong = [];
  for (const [path, hash] of Object.entries(record.files)) {
    const file = join(dest, path);
    if (!existsSync(file)) wrong.push(`missing: ${path}`);
    else if (sha256(readFileSync(file)) !== hash) wrong.push(`modified: ${path}`);
  }
  if (wrong.length) fail(`what is installed in ${posix(dest)} is not what was installed (llm-wiki ${record.version}):\n${wrong.join('\n')}`);
  return `llm-wiki ${record.version} in ${posix(dest)} is as installed (${Object.keys(record.files).length} files).`;
}

async function install({ destination, from, project, force }) {
  const entries = readArchive(await loadArchive(from));
  const manifestEntry = entries.find((e) => e.name === 'llm-wiki.json');
  if (!manifestEntry) fail('the archive is not an llm-wiki distribution (it has no llm-wiki.json)');
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
  for (const { name, data } of entries) {
    if (name !== 'llm-wiki.json' && manifest.files[name] !== sha256(data)) fail(`the archive is damaged: ${name} does not match its manifest`);
  }

  const { dest, inside, prefix } = locate(destination, project);
  const files = expected(entries, prefix);
  const previous = readRecord(dest);
  const ours = new Set(Object.keys(previous?.files ?? {}));

  const foreign = [...files.keys()].filter((path) => existsSync(join(dest, path)) && !ours.has(path));
  if (foreign.length && !force) {
    fail(`these files of ${posix(dest)} were not installed by this program and would be overwritten; use --force to replace them:\n${foreign.join('\n')}`);
  }

  // Files of an earlier installation that this version no longer has.
  for (const path of ours) {
    if (!files.has(path)) {
      rmSync(join(dest, path), { force: true });
      removeEmptyDirs(dirname(join(dest, path)), dest);
    }
  }
  let written = 0;
  for (const [path, data] of files) {
    const file = join(dest, path);
    if (existsSync(file) && readFileSync(file).equals(data)) continue;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
    written++;
  }
  const record = {
    name: 'llm-wiki',
    version: manifest.version,
    upstream: manifest.upstream,
    paths: inside ? 'relative to the project root' : 'absolute',
    prefix,
    files: Object.fromEntries([...files].map(([path, data]) => [path, sha256(data)])),
  };
  const recordText = `${JSON.stringify(record, null, 2)}\n`;
  const recordFile = join(dest, RECORD);
  if (!existsSync(recordFile) || readFileSync(recordFile, 'utf8') !== recordText) writeFileSync(recordFile, recordText);

  const how = inside ? 'paths relative to the project root' : 'absolute paths, for this machine only';
  return written === 0
    ? `nothing to do; llm-wiki ${manifest.version} is already installed in ${posix(dest)}.`
    : `llm-wiki ${manifest.version} installed in ${posix(dest)} (${files.size} files, ${how}).`;
}

const HELP = `Installs the llm-wiki distribution into a folder that an agent reads.

  node llm-wiki-install.mjs <destination> [--from <archive>] [--project <dir>] [--force]
  node llm-wiki-install.mjs <destination> --check [--project <dir>]

<destination>  the agent's folder: .claude or .opencode in a project,
               ~/.claude or ~/.config/opencode for every project
--from         the distribution archive; without it, the one of this
               installer's version (${VERSION}) is downloaded
--project      the project root (default: the current folder)
--check        changes nothing; fails if what is installed was modified
--force        overwrites files that this program did not install`;

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(HELP);
} else if (argv.includes('--version')) {
  console.log(VERSION);
} else {
  try {
    const args = parseArgs(argv);
    const message = args.check ? check(locate(args.destination, args.project).dest) : await install(args);
    console.log(`OK: ${message}`);
  } catch (e) {
    if (!(e instanceof Failure)) throw e;
    const [first, ...rest] = e.message.split('\n');
    if (rest.length) console.log(rest.join('\n'));
    console.log(`ERROR: ${first}`);
    process.exitCode = 1;
  }
}
