#!/usr/bin/env node
// One batch of the bench: prepare, run and judge. It does not compare: the
// comparison is a separate step (npm run bench:compare) over stored results.
//
//   npm run bench -- [run options…] [--max-judge-usd x]
//
// The run options are those of run.mjs (--models, --variants, --cells, --cases,
// --modes, --repeats, --repeat, --concurrency, --batch, --timeout,
// --max-cost-usd), each list option also in singular form. Case ids and model
// aliases: npm run bench:list. Examples:
//   npm run bench                                              (the cells of pins.json defaults)
//   npm run bench -- --model 27b --variant medium --case cmd-query --repeat 1
//   npm run bench -- --model flash --variant low --case retract --case audit
//   npm run bench -- --models flash --variants none,low,medium,xhigh
//   npm run bench -- --cell alibaba/qwen3.8-27b#low --repeats 1
// Runs of a single case are stored like any other (same folder layout, same
// metadata) and count in later comparisons when cases, versions and judge match.

import { spawnSync } from 'node:child_process';
import { join, relative } from 'node:path';

import { BENCH, RESULTS, ROOT, parseArgs } from './lib.mjs';

const argv = process.argv.slice(2);
const args = parseArgs(argv, { lists: ['models', 'variants', 'cells', 'cases', 'modes', 'repeat'], flags: ['check', 'keep'] });
const batch = args.batch ?? new Date().toISOString().slice(0, 10);
const runArgv = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--max-judge-usd') { i++; continue; }
  if (argv[i].startsWith('--max-judge-usd=')) continue;
  runArgv.push(argv[i]);
}
if (!args.batch) runArgv.push('--batch', batch);

const step = (script, list) => {
  console.log(`\n== ${script} ${list.join(' ')}`);
  const r = spawnSync(process.execPath, [join(BENCH, script), ...list], { stdio: 'inherit' });
  return r.status ?? 1;
};

let code = step('prepare.mjs', []);
if (code === 0) code = step('run.mjs', runArgv);
if (code === 0 && !args.check) code = step('judge.mjs', [join(RESULTS, batch), ...(args['max-judge-usd'] ? ['--max-cost-usd', args['max-judge-usd']] : [])]);
if (code === 0 && !args.check) console.log(`\nOK: batch ${batch} run and judged. Compare stored results with: npm run bench:compare -- ${relative(ROOT, join(RESULTS, batch)) || '.'} [other result folders…]`);
process.exitCode = code;
