#!/usr/bin/env node
// Judges stored results with Claude (`claude -p`, isolated from any user or
// project configuration) and stores each judgment next to its run, in
// bench/results/<batch>/judgments/. It runs no model under test.
//
//   node bench/judge.mjs [result folders…] [--concurrency n] [--max-cost-usd x] [--rejudge-fraction f]
//
// Without folders, every batch under bench/results/ is considered. Only runs
// without a judgment by the judge of pins.json are judged, so it can be run
// again at any time. The judge is blind: it sees the request, the rubric and
// the observable transcript (tool calls and messages, paths replaced), never
// the model, the variant or the stack. A fixed fraction of the runs, chosen by
// hash, is judged twice to measure the judge's own variance.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PREPARED, loadPins, loadResults, main, parseArgs, pool, readJson, resultDirs, sha256, stop, writeJson } from './lib.mjs';

const SYSTEM = `You are a strict evaluator of a coding agent. The agent runs in OpenCode, in a project where the llm-wiki distribution is installed: slash commands in .opencode/commands (the router /wiki and /wiki-<name>) and the wiki-manager skill in .opencode/skills, with a bundled Python helper. You receive the user's request, a rubric, and the agent's observable transcript: its tool calls (inputs and truncated outputs) and its messages, with machine paths replaced by placeholders such as <project> and <home>, and the list of files the run added, modified or removed, measured by the harness. If the agent asked the user a question, the run stopped there and the question is shown. Judge only what the transcript shows, against the rubric. Give a score from 0 to 1 for how fully the rubric is met (1 fully, 0 not at all), a pass verdict, and a short reason that cites what the agent did.`;
const SCHEMA = { type: 'object', properties: { score: { type: 'number' }, pass: { type: 'boolean' }, reason: { type: 'string' } }, required: ['score', 'pass', 'reason'] };
export const PROMPT_VERSION = sha256(`${SYSTEM}\n${JSON.stringify(SCHEMA)}\nv2 clip600 cap32k`).slice(0, 12);
export const judgeId = (j) => `${j.model}#${j.effort}@${PROMPT_VERSION}`;

// Long tool inputs and outputs are cut in the middle: the judge needs what was
// done and how it ended, not whole files, and every character is paid for.
const clip = (t, n) => (String(t ?? '').length > n ? `${String(t).slice(0, n / 2)} […] ${String(t).slice(-n / 2)}` : String(t ?? ''));

function request(run) {
  const lines = [];
  for (const s of run.transcript ?? []) {
    if (s.type === 'text') lines.push(`[agent message]\n${s.text}`);
    else if (s.type === 'tool') lines.push(`[tool call] ${s.name} ${clip(s.input, 600)}\n[tool output${s.exit == null ? '' : `, exit ${s.exit}`}]\n${clip(s.output, 600)}`);
    else if (s.type === 'asked-user') lines.push(`[agent asked the user; the run stopped here]\n${JSON.stringify(s.form)}`);
    else if (s.type === 'error') lines.push(`[error] ${s.message}`);
  }
  if (run.outcome?.endedBy === 'timeout') lines.push('[the run reached its time limit and was interrupted]');
  let transcript = lines.join('\n\n');
  if (transcript.length > 32000) transcript = `${transcript.slice(0, 12000)}\n\n[… transcript shortened …]\n\n${transcript.slice(-20000)}`;
  const fixture = run.case.fixture === 'golden'
    ? 'The project contains a small local wiki in .wiki/ (research on testing patterns for LLM tools).'
    : 'There is no wiki anywhere yet: no hub and no local .wiki/.';
  const ch = run.changes;
  const changed = ch ? ['added', 'modified', 'removed'].map((k) => `${k}: ${ch[k].length ? ch[k].join(', ') : 'none'}`).join('\n') : 'not measured';
  return `## How the agent was invoked\n${run.case.mode === 'natural' ? 'The user typed this message:' : 'The user ran this slash command:'}\n${run.case.invocation}\n\n## Situation\n${fixture}\n\n## Rubric\n${run.rubric}\n\n## Files the run changed (measured by the harness, outside the agent's view)\n${changed}\n\n## Transcript\n${transcript || '(the agent produced nothing)'}`;
}

function claude(prompt, judge) {
  const dir = mkdtempSync(join(tmpdir(), 'llm-wiki-judge-'));
  const args = ['-p', prompt, '--model', judge.model, '--effort', judge.effort, '--output-format', 'json', '--max-turns', '3',
    '--tools', '', '--setting-sources', 'project', '--disable-slash-commands', '--no-session-persistence', '--strict-mcp-config',
    '--system-prompt', SYSTEM, '--json-schema', JSON.stringify(SCHEMA)];
  return new Promise((resolveP) => {
    const child = spawn('claude', args, { cwd: dir, shell: process.platform === 'win32' });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      rmSync(dir, { recursive: true, force: true });
      try {
        const d = JSON.parse(out);
        if (d.is_error || !d.structured_output) return resolveP({ error: `claude: ${d.subtype ?? ''} ${String(d.result ?? '').slice(0, 300)}`, cost: d.total_cost_usd ?? 0 });
        return resolveP({ ...d.structured_output, cost: d.total_cost_usd ?? 0, durationMs: d.duration_ms, modelsUsed: Object.keys(d.modelUsage ?? {}) });
      } catch {
        return resolveP({ error: `claude exited with ${code}: ${(err || out).slice(0, 300)}`, cost: 0 });
      }
    });
  });
}

async function judgeAll() {
  const args = parseArgs(process.argv.slice(2));
  const pins = loadPins();
  const judge = pins.judge;
  const id = judgeId(judge);
  const dirs = resultDirs(args._);
  if (!dirs.length) stop('no results to judge (bench/results/<batch>/runs)');
  const runs = loadResults(dirs).filter((r) => r.transcript?.length);
  const fraction = Number(args['rejudge-fraction'] ?? judge.rejudgeFraction);
  const maxCost = Number(args['max-cost-usd'] ?? pins.limits.judgeCostUsd);
  const concurrency = Number(args.concurrency ?? judge.concurrency);

  // Runs to judge twice: the lowest hashes, a fixed share of each batch.
  const twice = new Set();
  for (const dir of dirs) {
    const own = runs.filter((r) => r.dir === dir).sort((a, b) => sha256(`${a.id}:rejudge`).localeCompare(sha256(`${b.id}:rejudge`)));
    own.slice(0, Math.ceil(own.length * fraction)).forEach((r) => twice.add(`${dir}|${r.id}`));
  }
  const tasks = [];
  for (const r of runs) {
    const have = r.judgments.filter((j) => j.judge === id).length;
    const want = twice.has(`${r.dir}|${r.id}`) ? 2 : 1;
    for (let k = have; k < want; k++) tasks.push(r);
  }
  // The rubric is not stored in a run (it lives in the prepared cases), so it is looked up by case hash.
  const prepared = readJson(join(PREPARED, 'prepared.json'));
  const rubrics = new Map(prepared.cases.map((c) => [c.hash, c.rubric]));
  const spentBefore = runs.flatMap((r) => r.judgments).reduce((s, j) => s + (j.costUsd ?? 0), 0);
  let spent = 0;
  let done = 0;
  let halted = null;
  console.log(`judge ${id}: ${tasks.length} judgments to make (${twice.size} runs judged twice), concurrency ${concurrency}`);
  await pool(tasks, concurrency, async (run) => {
    const rubric = rubrics.get(run.case.hash);
    if (!rubric) { console.log(`skip ${run.id}: case ${run.case.id}@${run.case.hash} is not among the prepared cases`); return; }
    let res = await claude(request({ ...run, rubric }), judge);
    if (res.error) res = await claude(request({ ...run, rubric }), judge);
    spent += res.cost ?? 0;
    done++;
    if (res.error) { console.log(`[${done}/${tasks.length}] ${run.id}: ${res.error}`); return; }
    const score = Math.max(0, Math.min(1, Number(res.score)));
    const j = { judge: id, model: judge.model, effort: judge.effort, promptVersion: PROMPT_VERSION, modelsUsed: res.modelsUsed, at: new Date().toISOString(),
      score, pass: score >= judge.threshold, judgePass: res.pass, threshold: judge.threshold, reason: res.reason, costUsd: res.cost, durationMs: res.durationMs };
    // Re-read before writing: two judgments of the same run may finish together.
    const file = join(run.dir, 'judgments', `${run.id}.json`);
    const current = existsSync(file) ? readJson(file) : [];
    writeJson(file, [...current, j]);
    console.log(`[${done}/${tasks.length}] ${run.id}: ${score.toFixed(2)} ($${(res.cost ?? 0).toFixed(4)})`);
    if (!halted && spentBefore + spent > maxCost) halted = `the judge has cost $${(spentBefore + spent).toFixed(2)}, above the limit of $${maxCost}`;
  }, { shouldStop: () => !!halted });
  console.log(`judge cost: $${spent.toFixed(4)} now, $${(spentBefore + spent).toFixed(4)} in total for these results`);
  if (halted) { console.log(`STOPPED: ${halted}`); process.exitCode = 2; return; }
  console.log(`OK: ${done} judgments`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(judgeAll);
