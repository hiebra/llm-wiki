#!/usr/bin/env node
// Lists what can be run: the cases with their ids, modes and fixture, and the
// model aliases of pins.json. It reads files only and runs nothing.
//
//   npm run bench:list              cases and models
//   npm run bench:list -- --long    also each case's request and rubric

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { BENCH, PREPARED, loadPins, main, parseArgs, readJson } from './lib.mjs';

main(async () => {
  const args = parseArgs(process.argv.slice(2), { flags: ['long'] });
  const pins = loadPins();
  const preparedFile = join(PREPARED, 'prepared.json');
  // Prepared cases carry the upstream request and rubric; without them, only bench/cases.json is read.
  const prepared = existsSync(preparedFile) ? readJson(preparedFile) : null;
  const cases = prepared?.cases ?? readJson(join(BENCH, 'cases.json')).cases;
  console.log(`Cases (${cases.length})${prepared ? `, as prepared (build ${prepared.build.id}, opencode ${prepared.opencode})` : ', from bench/cases.json (not prepared yet)'}:`);
  for (const c of cases) {
    const what = c.upstream ?? c.description ?? (c.command ? `/${c.command}${c.arguments ? ` ${c.arguments}` : ''}` : '');
    console.log(`  ${c.id.padEnd(18)} ${c.modes.join(',').padEnd(15)} ${c.fixture.padEnd(7)} ${c.hash ? `${c.hash}  ` : ''}${what}`);
    if (args.long) {
      if (c.prompt) console.log(`      request: ${c.prompt}`);
      if (c.command) console.log(`      command: /${c.command}${c.arguments ? ` ${c.arguments}` : ''}`);
      if (c.rubric) console.log(`      rubric:  ${c.rubric}`);
    }
  }
  console.log('\nModels (alias → provider/model, key):');
  for (const [alias, m] of Object.entries(pins.models)) console.log(`  ${alias.padEnd(8)} ${m.ref}  (${m.key})`);
  console.log(`\nVariants, in order: ${pins.variantOrder.join(', ')}. Defaults: models ${pins.defaults.models.join(',')}, variants ${pins.defaults.variants.join(',')}, ${pins.defaults.repeats} repetitions.`);
  console.log('Any other OpenCode model works as provider/model; npm run bench:run -- --check validates a cell without spending.');
  console.log('\nOne case, one cell, one repetition: npm run bench -- --model 27b --variant medium --case <id> --repeat 1');
});
