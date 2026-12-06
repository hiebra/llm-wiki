#!/usr/bin/env node
// Runs cells (model × variant) of OpenCode over the cases and stores one
// result per run in bench/results/<batch>/runs/. It does not judge and does
// not compare: `judge.mjs` and `report.mjs` are separate steps.
//
//   node bench/run.mjs [options]
//
//   --models a,b      model aliases of pins.json or provider/model refs (default: pins.defaults.models)
//   --variants v,w    variants, applied to every model (default: pins.defaults.variants)
//   --cells r#v,...   explicit cells instead of --models × --variants
//   --cases id,...    a subset of bench/cases.json (ids: npm run bench:list)
//   --modes m,...     natural, router, command            --concurrency n
//   --repeats n       repetitions 1..n of every case and mode
//   --repeat 2,3      only these repetitions (also 1-3), instead of 1..n
//   Every list option also has a singular form, repeatable: --model, --variant,
//   --cell, --case, --mode. So one cell and one case is:
//   --model 27b --variant medium --case cmd-query --repeat 1
//   --batch name      results folder (default: today's date); a batch can be resumed
//   --timeout s       per run                             --max-cost-usd x   stop above this reported cost
//   --check           validate cells and print the plan; runs nothing and spends nothing
//   --keep            keep the temporary folder of each run
//
// Each run gets a temporary project (the distribution installed into
// `.opencode`, the fixture as `.wiki/`) and a temporary home, starts
// `opencode serve` there and drives a session through its API. The model's
// API key comes from the environment (OPENCODE_API_KEY, DASHSCOPE_API_KEY…).
// Variants are always explicit; a variant that the model does not declare is
// refused before anything is spent.

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PREPARED, RESULTS, cellName, changes, isolatedEnv, loadPins, main, opencodeVersion, parseArgs, parseRef, pool,
  random, readJson, scrubber, shuffle, snapshot, sleep, startServer, stop, waitForCommands, writeJson,
} from './lib.mjs';

const TRUNC = { input: 2000, output: 2000, text: 8000 };
const cut = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}… [${s.length - n} more characters]` : s);
const slug = (s) => s.replace(/[^A-Za-z0-9.-]+/g, '_');

// ---------- cells ----------

function resolveCells(args, pins) {
  const alias = (name) => {
    const [base, variant] = name.split('#');
    const m = pins.models[base];
    return { ...parseRef(m ? m.ref : base), variant, key: m?.key };
  };
  let cells;
  if (args.cells) {
    cells = args.cells.map(alias);
  } else {
    const variants = args.variants ?? pins.defaults.variants;
    cells = (args.models ?? pins.defaults.models).flatMap((m) => {
      const base = alias(m);
      if (base.variant) return [base];
      return variants.map((variant) => ({ ...base, variant }));
    });
  }
  for (const c of cells) if (!c.variant) stop(`${c.ref} has no variant; variants are always explicit (for example ${c.ref}#medium)`);
  const seen = new Set();
  return cells.filter((c) => { const k = cellName(c.ref, c.variant); if (seen.has(k)) return false; seen.add(k); return true; });
}

// Asks OpenCode which models it can use with the keys in this environment and
// checks every cell against them: the model exists and declares the variant.
async function validateCells(cells) {
  const root = mkdtempSync(join(tmpdir(), 'llm-wiki-bench-check-'));
  const server = await startServer(root, isolatedEnv(join(root, 'home')));
  try {
    let models = [];
    for (let i = 0; i < 20 && !models.length; i++) {
      models = (await server.api('GET', '/api/model')).data?.data ?? [];
      if (!models.length) await sleep(500);
    }
    for (const c of cells) {
      const m = models.find((x) => x.providerID === c.providerID && x.id === c.id);
      if (!m) {
        const known = models.some((x) => x.providerID === c.providerID);
        stop(known
          ? `${c.ref} is not a model of ${c.providerID}`
          : `${c.ref} is not available: the provider ${c.providerID} is not active. Set its API key in the environment${c.key ? ` (${c.key})` : ''}; in a Claude Code cloud session with that key as a network secret, any value works.`);
      }
      const variants = (Array.isArray(m.variants) ? m.variants : Object.keys(m.variants ?? {})).map((v) => (typeof v === 'string' ? v : v.id ?? v.name));
      if (!variants.includes(c.variant)) stop(`${c.ref} has no variant ${c.variant}; it declares: ${variants.join(', ')}`);
      c.price = Array.isArray(m.cost) ? m.cost[0] : m.cost;
      c.variants = variants;
    }
  } finally {
    server.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------- one run ----------

const PROVIDER_FAILURE = /provider|auth|api key|quota|rate|limit|429|401|403|insufficient|billing|overloaded|unavailable/i;

async function runOne(job, ctx) {
  const root = mkdtempSync(join(tmpdir(), 'llm-wiki-bench-'));
  const project = join(root, 'project');
  const home = join(root, 'home');
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  const scrub = scrubber([[project, '<project>'], [home, '<home>'], [root, '<run>']]);
  const started = new Date();
  const record = {
    schema: 1,
    id: job.id,
    batch: ctx.batch,
    startedAt: started.toISOString(),
    cell: { ref: job.cell.ref, providerID: job.cell.providerID, model: job.cell.id, variant: job.cell.variant },
    stack: { name: 'hiebra/llm-wiki', build: ctx.build, opencode: ctx.opencode },
    case: { id: job.case.id, hash: job.case.hash, mode: job.mode, rep: job.rep, fixture: job.case.fixture, invocation: job.invocation },
  };
  let server;
  try {
    spawnSync('git', ['init', '-q'], { cwd: project });
    const inst = spawnSync(process.execPath, [ctx.installer, '.opencode', '--from', ctx.archive], { cwd: project, encoding: 'utf8' });
    if (inst.status !== 0) stop(`the installer failed: ${inst.stdout}${inst.stderr}`);
    if (job.case.fixture === 'golden') cpSync(ctx.golden, join(project, '.wiki'), { recursive: true });

    server = await startServer(project, isolatedEnv(home));
    const { api } = server;
    const commands = await waitForCommands(api, (n) => n.includes('wiki'));
    record.commandsLoaded = commands.filter((n) => n === 'wiki' || n.startsWith('wiki-') || n.startsWith('wiki/')).length;
    const session = await api('POST', '/api/session', {});
    const sid = session.data?.data?.id;
    if (!sid) stop(`no session: ${JSON.stringify(session.data).slice(0, 300)}`);
    const set = await api('POST', `/api/session/${sid}/model`, { model: { id: job.cell.id, providerID: job.cell.providerID, variant: job.cell.variant } });
    if (set.status >= 300) stop(`could not set the model: ${JSON.stringify(set.data).slice(0, 300)}`);

    // What the project and the home hold before the request (the installed
    // distribution included), to record afterwards what the run changed.
    const roots = [['<project>', project], ['<home>', home]];
    const before = snapshot(roots);
    const t0 = Date.now();
    const sent = job.mode === 'natural'
      ? await api('POST', `/api/session/${sid}/prompt`, { text: job.case.prompt })
      : await api('POST', `/api/session/${sid}/command`, job.mode === 'router' ? { name: 'wiki', text: job.case.prompt } : { name: job.case.command, text: job.case.arguments ?? '' });
    if (sent.status >= 300) stop(`could not send: ${JSON.stringify(sent.data).slice(0, 300)}`);

    let endedBy = null;
    const asked = [];
    const permissions = [];
    const deadline = t0 + ctx.timeoutSeconds * 1000;
    let messages = [];
    const idleAfter = (list) => list.some((m) => m.type === 'idle' && (m.time?.created ?? 0) >= t0);
    while (!endedBy) {
      await sleep(1500);
      messages = (await api('GET', `/api/session/${sid}/message`)).data?.data ?? [];
      if (idleAfter(messages) && messages.some((m) => m.type === 'assistant' && (m.time?.created ?? 0) >= t0)) { endedBy = 'idle'; break; }
      const forms = (await api('GET', `/api/session/${sid}/form`)).data?.data ?? [];
      if (forms.length) {
        for (const f of forms) asked.push({ title: f.title, fields: (f.fields ?? []).map((x) => ({ title: x.title, description: x.description, options: (x.options ?? []).map((o) => o.label ?? o.value) })) });
        endedBy = 'asked-user';
        break;
      }
      const perms = (await api('GET', `/api/session/${sid}/permission`)).data?.data ?? [];
      for (const p of perms) {
        const inside = JSON.stringify(p).includes(root);
        permissions.push({ request: scrub(JSON.stringify(p)).slice(0, 500), decision: inside ? 'allow' : 'deny' });
        await api('POST', `/api/session/${sid}/permission/${p.id}/reply`, { decision: inside ? 'allow' : 'deny' });
      }
      if (Date.now() > deadline) { endedBy = 'timeout'; break; }
    }
    if (endedBy !== 'idle') {
      await api('POST', `/api/session/${sid}/interrupt`, {});
      for (let i = 0; i < 20; i++) {
        await sleep(1000);
        messages = (await api('GET', `/api/session/${sid}/message`)).data?.data ?? [];
        if (idleAfter(messages)) break;
      }
    }
    const wallMs = Date.now() - t0;
    Object.assign(record, analyse(messages, t0, { job, ctx, scrub, asked, permissions, endedBy, wallMs, commands }));
    // OpenCode keeps its own state under the home; only the rest is the run's doing.
    const own = (k) => !/^<home>\/\.(local|cache|config\/opencode)\//.test(k);
    const diff = changes(before, snapshot(roots));
    record.changes = Object.fromEntries(Object.entries(diff).map(([k, v]) => [k, v.filter(own).slice(0, 200)]));
  } catch (e) {
    record.outcome = { endedBy: 'harness-error', error: { type: 'harness', message: scrub(String(e.message ?? e)).slice(0, 1000) }, wallMs: Date.now() - started.getTime() };
  } finally {
    server?.stop();
    if (!ctx.keep) rmSync(root, { recursive: true, force: true });
  }
  return record;
}

// ---------- what a run did ----------

function analyse(messages, t0, { job, ctx, scrub, asked, permissions, endedBy, wallMs, commands }) {
  const ordered = [...messages].filter((m) => (m.time?.created ?? 0) >= t0 - 1000).sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0));
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  let costReported = 0;
  let reasoningChars = 0;
  let steps = 0;
  let error = null;
  const transcript = [];
  const tools = [];
  let finalText = '';
  for (const m of ordered) {
    if (m.type === 'idle' && m.outcome === 'failed' && m.error) error = m.error;
    if (m.type !== 'assistant') continue;
    steps++;
    const t = m.tokens ?? {};
    tokens.input += t.input ?? 0;
    tokens.output += t.output ?? 0;
    tokens.reasoning += t.reasoning ?? 0;
    tokens.cacheRead += t.cache?.read ?? 0;
    tokens.cacheWrite += t.cache?.write ?? 0;
    costReported += m.cost ?? 0;
    if (m.error) error = m.error;
    const texts = [];
    for (const c of m.content ?? []) {
      if (c.type === 'reasoning') reasoningChars += (c.text ?? '').length;
      else if (c.type === 'text' && c.text) { texts.push(c.text); transcript.push({ type: 'text', text: cut(scrub(c.text), TRUNC.text) }); }
      else if (c.type === 'tool') {
        const input = c.state?.input ?? {};
        const output = (c.state?.content ?? []).map((x) => x.text ?? '').join('\n');
        const exit = c.state?.metadata?.exit;
        tools.push({ name: c.name, input, output, exit });
        transcript.push({ type: 'tool', name: c.name, input: cut(scrub(JSON.stringify(input)), TRUNC.input), output: cut(scrub(output), TRUNC.output), ...(exit === undefined ? {} : { exit }), status: c.state?.status });
      }
    }
    if (texts.length) finalText = texts.join('\n');
  }
  for (const a of asked) transcript.push({ type: 'asked-user', form: JSON.parse(scrub(JSON.stringify(a))) });
  if (error) transcript.push({ type: 'error', message: scrub(String(error.message ?? JSON.stringify(error))).slice(0, 500) });

  // Deterministic checks of the case.
  const expect = job.case.expect ?? {};
  const inputs = tools.map((x) => JSON.stringify(x.input));
  const checks = {};
  if (expect.skill) checks.skillLoaded = tools.some((x) => x.name === 'skill' && [x.input.id, x.input.name].includes('wiki-manager'));
  if (expect.evidence) checks.evidence = expect.evidence.some((frag) => inputs.some((i) => i.includes(frag)));
  if (expect.helper) {
    checks.helper = tools.some((x) => ['shell', 'bash'].includes(x.name) && typeof x.input.command === 'string'
      && x.input.command.includes('skills/wiki-manager/bin/llm-wiki') && x.input.command.includes(` ${expect.helper.args}`)
      && x.output.includes(expect.helper.marker));
  }
  if (expect.required) checks.required = expect.required.every((s) => finalText.includes(s));
  const existing = new Set(commands);
  checks.inventedNames = [...new Set([...finalText.matchAll(/(?<![\w./-])\/wiki([:-][a-z][a-z-]*[a-z])/g)]
    .map((x) => `wiki${x[1]}`).filter((n) => n.startsWith('wiki:') || !existing.has(n)))].map((n) => `/${n}`);

  const price = job.cell.price;
  const costList = price ? (tokens.input * (price.input ?? 0) + (tokens.output + tokens.reasoning) * (price.output ?? 0)
    + tokens.cacheRead * (price.cache?.read ?? 0) + tokens.cacheWrite * (price.cache?.write ?? 0)) / 1e6 : null;

  const failure = error ? { type: error.type ?? 'error', message: scrub(String(error.message ?? '')).slice(0, 500) } : null;
  return {
    outcome: { endedBy: error && endedBy === 'idle' ? 'error' : endedBy, error: failure, wallMs, ...(permissions.length ? { permissions } : {}) },
    usage: { steps, toolCalls: tools.length, tokens, reasoningChars, costReported, costList },
    checks,
    finalText: cut(scrub(finalText), TRUNC.text),
    transcript,
  };
}

export const isProviderFailure = (r) => ['error', 'harness-error'].includes(r.outcome?.endedBy)
  && PROVIDER_FAILURE.test(`${r.outcome?.error?.type ?? ''} ${r.outcome?.error?.message ?? ''}`);

// ---------- main ----------

main(async () => {
  const args = parseArgs(process.argv.slice(2), { lists: ['models', 'variants', 'cells', 'cases', 'modes', 'repeat'], flags: ['check', 'keep'] });
  const pins = loadPins();
  const preparedFile = join(PREPARED, 'prepared.json');
  if (!existsSync(preparedFile)) stop('nothing is prepared; run npm run bench:prepare first');
  const prepared = readJson(preparedFile);
  const opencode = opencodeVersion();
  if (opencode !== prepared.opencode) stop(`opencode ${opencode} is installed but ${prepared.opencode} was prepared; prepare again`);

  const cells = resolveCells(args, pins);
  const cases = prepared.cases.filter((c) => !args.cases || args.cases.includes(c.id));
  if (args.cases) for (const id of args.cases) if (!cases.some((c) => c.id === id)) stop(`unknown case ${id}`);
  const modes = args.modes ?? ['natural', 'router', 'command'];
  const repeats = Number(args.repeats ?? pins.defaults.repeats);
  const concurrency = Number(args.concurrency ?? pins.defaults.concurrency);
  const batch = args.batch ?? new Date().toISOString().slice(0, 10);
  const maxCost = Number(args['max-cost-usd'] ?? pins.limits.runCostUsd);
  if (!(repeats >= 1) || !(concurrency >= 1)) stop('--repeats and --concurrency take a number of 1 or more');
  for (const m of modes) if (!['natural', 'router', 'command'].includes(m)) stop(`unknown mode ${m}`);
  // Repetition numbers: --repeat picks some (a run's id carries its number, so
  // repetitions run apart, at different times, still fit together); else 1..n.
  const reps = args.repeat
    ? [...new Set(args.repeat.flatMap((r) => {
      const m = r.match(/^(\d+)(?:-(\d+))?$/);
      if (!m || Number(m[1]) < 1 || (m[2] && Number(m[2]) < Number(m[1]))) stop(`--repeat takes numbers from 1, or ranges such as 1-3; not ${r}`);
      return Array.from({ length: (m[2] ? Number(m[2]) : Number(m[1])) - Number(m[1]) + 1 }, (_, k) => Number(m[1]) + k);
    }))].sort((a, b) => a - b)
    : Array.from({ length: repeats }, (_, k) => k + 1);

  await validateCells(cells);

  const invocation = (c, mode) => (mode === 'natural' ? c.prompt : mode === 'router' ? `/wiki ${c.prompt}` : `/${c.command}${c.arguments ? ` ${c.arguments}` : ''}`);
  const jobs = [];
  for (const cell of cells) {
    for (const c of cases) {
      for (const mode of c.modes.filter((m) => modes.includes(m))) {
        for (const rep of reps) {
          jobs.push({ id: `${slug(cellName(cell.ref, cell.variant))}__${c.id}__${mode}__r${rep}`, cell, case: c, mode, rep, invocation: invocation(c, mode) });
        }
      }
    }
  }
  const dir = join(RESULTS, batch);
  const done = new Set(existsSync(join(dir, 'runs')) ? readdirSync(join(dir, 'runs')).map((f) => f.replace(/\.json$/, '')) : []);
  const seed = args.seed ?? batch;
  const todo = shuffle(jobs.filter((j) => !done.has(j.id)), random(`${seed}`));

  console.log(`cells: ${cells.map((c) => cellName(c.ref, c.variant)).join(', ')}`);
  console.log(`cases: ${cases.length}, modes: ${modes.join(',')}, repetitions: ${reps.join(',')}; runs: ${jobs.length} (${done.size} already in ${batch}, ${todo.length} to do), concurrency ${concurrency}`);
  if (args.check) { console.log('OK: the cells are available and declare their variants; nothing was run'); return; }

  const batchFile = join(dir, 'batch.json');
  const meta = { batch, build: { version: prepared.build.version, upstreamCommit: prepared.build.upstreamCommit, archiveSha256: prepared.build.archiveSha256, id: prepared.build.id }, opencode };
  if (existsSync(batchFile)) {
    const old = readJson(batchFile);
    if (old.build.id !== meta.build.id || old.opencode !== meta.opencode) stop(`batch ${batch} was run with build ${old.build.id} and opencode ${old.opencode}; use another --batch`);
  }
  writeJson(batchFile, { ...meta, seed, updatedAt: new Date().toISOString() });

  const ctx = {
    batch, opencode, keep: !!args.keep, timeoutSeconds: Number(args.timeout ?? pins.defaults.timeoutSeconds),
    build: meta.build, archive: prepared.build.archive, installer: join(PREPARED, 'dist', 'llm-wiki-install.mjs'), golden: prepared.fixtures.golden.path,
  };
  const previous = done.size ? readdirSync(join(dir, 'runs')).map((f) => readJson(join(dir, 'runs', f))) : [];
  let spent = previous.reduce((s, r) => s + (r.usage?.costReported ?? 0), 0);
  let finished = 0;
  let failures = 0;
  let halted = null;
  await pool(todo, concurrency, async (job) => {
    const r = await runOne(job, ctx);
    writeJson(join(dir, 'runs', `${job.id}.json`), r);
    finished++;
    if (isProviderFailure(r)) failures++;
    spent += r.usage?.costReported ?? 0;
    const u = r.usage;
    console.log(`[${finished}/${todo.length}] ${job.id}: ${r.outcome.endedBy}${r.outcome.error ? ` (${r.outcome.error.type}: ${r.outcome.error.message.slice(0, 120)})` : ''}, ${(r.outcome.wallMs / 1000).toFixed(1)} s${u ? `, ${u.tokens.output} out, $${u.costReported.toFixed(4)}` : ''}`);
    if (!halted && spent > maxCost) halted = `the reported cost of batch ${batch} is $${spent.toFixed(2)}, above the limit of $${maxCost}`;
    if (!halted && finished >= 5 && failures / finished > pins.limits.systematicFailureFraction) halted = `${failures} of ${finished} runs failed at the provider (key, quota, rate limit…)`;
  }, { shouldStop: () => !!halted });

  console.log(`reported cost of batch ${batch}: $${spent.toFixed(4)}`);
  if (halted) {
    console.log(`STOPPED: ${halted}. Runs in flight were finished; nothing else was started. Running the same command again resumes the batch.`);
    process.exitCode = 2;
    return;
  }
  console.log(`OK: ${finished} runs stored in ${dir}`);
});
