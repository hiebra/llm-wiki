#!/usr/bin/env node
// Compares stored, judged results. It runs no model and judges nothing: it
// only reads bench/results/<batch>/{runs,judgments}, so results of batches run
// at different times can be put together without repeating anything.
//
//   node bench/report.mjs [result folders…] [--cells ref#variant,…] [--out report.md]
//
// A cell is one model with one variant, on one build of the distribution and
// one version of OpenCode. From the cells it finds, it writes:
// - a report of every cell on its own;
// - a comparison of models, only between cells with the same variant;
// - a comparison of variants, within one model, in the order of pins.json;
// and it lists what it refuses to compare and why: different variants of
// different models, different builds or versions of OpenCode, other judges,
// or cases whose definition differs. Only judgments by the judge of pins.json
// count; a second judgment of a run measures the judge's variance.
// The verdict rules are fixed in pins.json (`rules`) before anything is run.

import { writeFileSync } from 'node:fs';

import { judgeId } from './judge.mjs';
import { cellName, loadPins, loadResults, main, parseArgs, random, resultDirs, stop } from './lib.mjs';

const pct = (x) => (x === null || Number.isNaN(x) ? '–' : `${Math.round(x * 100)} %`);
const num = (x, d = 0) => (x === null || Number.isNaN(x) ? '–' : Number(x).toFixed(d));
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const rate = (bools) => { const b = bools.filter((x) => x !== undefined && x !== null); return b.length ? b.filter(Boolean).length / b.length : null; };
const row = (cells) => `| ${cells.join(' | ')} |`;
const table = (head, rows) => [row(head), row(head.map(() => '---')), ...rows.map(row)].join('\n');

function bootstrap(diffs, n, confidence, seed) {
  const rnd = random(seed);
  const means = [];
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = 0; k < diffs.length; k++) s += diffs[Math.floor(rnd() * diffs.length)];
    means.push(s / diffs.length);
  }
  means.sort((a, b) => a - b);
  const tail = (1 - confidence) / 2;
  return [means[Math.floor(tail * n)], means[Math.min(n - 1, Math.ceil((1 - tail) * n) - 1)]];
}

// Exact two-sided sign test over the units whose difference is not zero.
function signTest(diffs) {
  const pos = diffs.filter((d) => d > 0).length;
  const neg = diffs.filter((d) => d < 0).length;
  const n = pos + neg;
  if (!n) return 1;
  const k = Math.min(pos, neg);
  let c = 1;
  let p = 0;
  for (let i = 0; i <= k; i++) { p += c; c = (c * (n - i)) / (i + 1); }
  return Math.min(1, (2 * p) / 2 ** n);
}

// ---------- cells ----------

function buildCells(runs, judge) {
  const cells = new Map();
  for (const r of runs) {
    const key = [r.stack.build.id, r.stack.opencode, cellName(r.cell.ref, r.cell.variant)].join('|');
    if (!cells.has(key)) cells.set(key, { key, ref: r.cell.ref, variant: r.cell.variant, build: r.stack.build.id, opencode: r.stack.opencode, runs: [], batches: new Set() });
    const c = cells.get(key);
    c.runs.push(r);
    c.batches.add(r.batch);
  }
  for (const c of cells.values()) {
    c.units = new Map();
    c.excluded = 0;
    c.otherJudges = 0;
    for (const r of c.runs) {
      const js = r.judgments.filter((j) => j.judge === judge);
      if (r.judgments.length && !js.length) c.otherJudges++;
      r.verdict = js[0] ?? null;
      r.rejudge = js[1] ?? null;
      if (!r.verdict) { c.excluded++; continue; }
      const unit = `${r.case.id}|${r.case.mode}|${r.case.hash}`;
      if (!c.units.has(unit)) c.units.set(unit, []);
      c.units.get(unit).push(r);
    }
  }
  return [...cells.values()];
}

const unitRate = (rs) => rs.filter((r) => r.verdict.pass).length / rs.length;
const unitLabel = (u) => { const [id, mode] = u.split('|'); return `${id} (${mode})`; };

function cellSummary(c) {
  const judged = [...c.units.values()].flat();
  const u = (f) => judged.map((r) => f(r)).filter((x) => x !== null && x !== undefined);
  return {
    runs: c.runs.length,
    judged: judged.length,
    passRate: rate(judged.map((r) => r.verdict.pass)),
    score: mean(u((r) => r.verdict.score)),
    skill: rate(judged.map((r) => r.checks?.skillLoaded)),
    evidence: rate(judged.map((r) => r.checks?.evidence)),
    helper: rate(judged.map((r) => r.checks?.helper)),
    required: rate(judged.map((r) => r.checks?.required)),
    invented: judged.filter((r) => r.checks?.inventedNames?.length).length,
    changedFiles: judged.filter((r) => r.changes && (r.changes.added.length + r.changes.modified.length + r.changes.removed.length)).length,
    ended: c.runs.reduce((m, r) => { const k = r.outcome?.endedBy ?? '?'; m[k] = (m[k] ?? 0) + 1; return m; }, {}),
    out: mean(u((r) => r.usage?.tokens.output)),
    reasoning: mean(u((r) => r.usage?.tokens.reasoning)),
    reasoningChars: mean(u((r) => r.usage?.reasoningChars)),
    input: mean(u((r) => (r.usage ? r.usage.tokens.input + r.usage.tokens.cacheRead + r.usage.tokens.cacheWrite : null))),
    wall: mean(u((r) => r.outcome.wallMs / 1000)),
    wallMedian: median(u((r) => r.outcome.wallMs / 1000)),
    costReported: c.runs.reduce((s, r) => s + (r.usage?.costReported ?? 0), 0),
    costList: c.runs.reduce((s, r) => s + (r.usage?.costList ?? 0), 0),
  };
}

function judgeVariance(runs) {
  const pairs = runs.filter((r) => r.verdict && r.rejudge);
  if (!pairs.length) return null;
  return { n: pairs.length, meanAbs: mean(pairs.map((r) => Math.abs(r.verdict.score - r.rejudge.score))), agree: rate(pairs.map((r) => r.verdict.pass === r.rejudge.pass)) };
}

// ---------- comparisons ----------

function why(a, b, judgeNote) {
  if (a.build !== b.build) return `builds distintas (${a.build} y ${b.build})`;
  if (a.opencode !== b.opencode) return `versiones de OpenCode distintas (${a.opencode} y ${b.opencode})`;
  if (a.ref !== b.ref && a.variant !== b.variant) return 'modelos distintos con variantes distintas: los modelos solo se comparan a igual variante';
  return judgeNote;
}

function paired(a, b, rules, seed) {
  const common = [...a.units.keys()].filter((u) => b.units.has(u)).sort();
  const onlyA = [...a.units.keys()].filter((u) => !b.units.has(u));
  const onlyB = [...b.units.keys()].filter((u) => !a.units.has(u));
  const diffs = common.map((u) => unitRate(b.units.get(u)) - unitRate(a.units.get(u)));
  const d = mean(diffs);
  const ci = diffs.length ? bootstrap(diffs, rules.bootstrap, rules.confidence, seed) : [null, null];
  return { common, onlyA, onlyB, diffs, mean: d, ci, p: signTest(diffs) };
}

function unitTable(cells, units) {
  return table(['Caso (modo)', ...cells.map((c) => cellName(c.ref, c.variant))], units.map((u) => [unitLabel(u), ...cells.map((c) => {
    const rs = c.units.get(u);
    if (!rs) return '–';
    return `${rs.filter((r) => r.verdict.pass).length}/${rs.length} · ${num(mean(rs.map((r) => r.verdict.score)), 2)}`;
  })]));
}

function summaryTable(cells) {
  const s = cells.map(cellSummary);
  const line = (label, f) => [label, ...s.map(f)];
  return table(['', ...cells.map((c) => cellName(c.ref, c.variant))], [
    line('Ejecuciones (juzgadas)', (x) => `${x.runs} (${x.judged})`),
    line('Rúbricas superadas', (x) => pct(x.passRate)),
    line('Puntuación media', (x) => num(x.score, 2)),
    line('Skill wiki-manager cargada', (x) => pct(x.skill)),
    line('Flujo esperado tocado', (x) => pct(x.evidence)),
    line('Helper bien ejecutado', (x) => pct(x.helper)),
    line('Texto obligatorio presente', (x) => pct(x.required)),
    line('Ejecuciones con nombres inventados', (x) => String(x.invented)),
    line('Ejecuciones que cambiaron ficheros', (x) => String(x.changedFiles)),
    line('Final (idle/pregunta/límite/error)', (x) => `${x.ended.idle ?? 0}/${x.ended['asked-user'] ?? 0}/${x.ended.timeout ?? 0}/${(x.ended.error ?? 0) + (x.ended['harness-error'] ?? 0)}`),
    line('Tokens de entrada medios (con caché)', (x) => num(x.input)),
    line('Tokens de salida medios', (x) => num(x.out)),
    line('Razonamiento medio: tokens / caracteres', (x) => `${num(x.reasoning)} / ${num(x.reasoningChars)}`),
    line('Tiempo medio / mediano (s)', (x) => `${num(x.wall, 1)} / ${num(x.wallMedian, 1)}`),
    line('Coste informado (USD)', (x) => num(x.costReported, 4)),
    line('Coste a precio de lista (USD)', (x) => num(x.costList, 4)),
  ]);
}

main(async () => {
  const args = parseArgs(process.argv.slice(2), { lists: ['cells'] });
  const pins = loadPins();
  const judge = judgeId(pins.judge);
  const rules = pins.rules;
  const dirs = resultDirs(args._);
  if (!dirs.length) stop('no results found (bench/results/<batch>/runs)');
  let cells = buildCells(loadResults(dirs), judge);
  if (args.cells) cells = cells.filter((c) => args.cells.includes(cellName(c.ref, c.variant)));
  if (!cells.length) stop('no cell matches the selection');
  const order = (c) => { const aliases = Object.values(pins.models).map((m) => m.ref); const i = aliases.indexOf(c.ref); return i < 0 ? 1000 : i; };
  const vorder = (v) => { const i = pins.variantOrder.indexOf(v); return i < 0 ? 1000 : i; };
  cells.sort((a, b) => a.build.localeCompare(b.build) || a.opencode.localeCompare(b.opencode) || order(a) - order(b) || a.ref.localeCompare(b.ref) || vorder(a.variant) - vorder(b.variant));

  const out = [];
  out.push('# Banco de comportamiento de llm-wiki: comparación de resultados guardados', '');
  out.push('Este informe solo lee resultados ya ejecutados y juzgados; no ejecuta ningún modelo.', '');
  out.push(`- Resultados: ${dirs.map((d) => d.split(/[\\/]/).slice(-2).join('/')).join(', ')}`);
  out.push(`- Juez: ${judge} (umbral ${pins.judge.threshold})`);
  out.push(`- Reglas fijadas antes de ejecutar: entre modelos, uno es «mejor» solo si supera al otro en al menos ${rules.modelMargin * 100} puntos de rúbricas superadas y el intervalo del ${rules.confidence * 100} % de la diferencia excluye 0; si no, «sin diferencia demostrada». Entre variantes, la recomendada es la más baja cuyo intervalo de diferencia con la mejor no baja de −${rules.variantMargin * 100} puntos. Intervalos por bootstrap (${rules.bootstrap} remuestreos) sobre las unidades caso × modo; prueba de signo exacta como referencia.`, '');
  out.push('## Celdas encontradas', '');
  out.push(table(['Celda', 'Build', 'OpenCode', 'Tandas', 'Ejecuciones', 'Sin juicio de este juez'], cells.map((c) => [cellName(c.ref, c.variant), c.build, c.opencode, [...c.batches].join(', '), String(c.runs.length), String(c.excluded)])), '');

  // Model comparisons: same build, same OpenCode, same variant.
  const comparisons = [];
  const refused = [];
  for (let i = 0; i < cells.length; i++) {
    for (let k = i + 1; k < cells.length; k++) {
      const a = cells[i];
      const b = cells[k];
      if (a.build === b.build && a.opencode === b.opencode && a.ref === b.ref) continue; // variants of one model: below
      if (a.build === b.build && a.opencode === b.opencode && a.variant === b.variant) comparisons.push([a, b]);
      else refused.push(`${cellName(a.ref, a.variant)} [${a.build}, OpenCode ${a.opencode}] frente a ${cellName(b.ref, b.variant)} [${b.build}, OpenCode ${b.opencode}]: ${why(a, b, 'no comparable')}`);
    }
  }
  const variantGroups = new Map();
  for (const c of cells) {
    const k = [c.build, c.opencode, c.ref].join('|');
    if (!variantGroups.has(k)) variantGroups.set(k, []);
    variantGroups.get(k).push(c);
  }

  out.push('## Comparaciones entre modelos (misma variante)', '');
  if (!comparisons.length) out.push('Ninguna: no hay dos modelos con la misma variante, build y versión de OpenCode.', '');
  for (const [a, b] of comparisons) {
    const p = paired(a, b, rules, `${a.key}|${b.key}`);
    out.push(`### ${cellName(a.ref, a.variant)} frente a ${cellName(b.ref, b.variant)}`, '');
    if (!p.common.length) { out.push('Rechazada: no tienen ningún caso en común con la misma definición.', ''); continue; }
    const A = cellName(a.ref, a.variant);
    const B = cellName(b.ref, b.variant);
    let verdict = 'sin diferencia demostrada';
    if (p.mean >= rules.modelMargin && p.ci[0] > 0) verdict = `${B} mejor`;
    else if (p.mean <= -rules.modelMargin && p.ci[1] < 0) verdict = `${A} mejor`;
    out.push(`**Veredicto: ${verdict}.** Diferencia de rúbricas superadas (${B} − ${A}), media sobre ${p.common.length} unidades caso × modo: ${num(p.mean * 100, 1)} puntos; intervalo del ${rules.confidence * 100} %: [${num(p.ci[0] * 100, 1)}, ${num(p.ci[1] * 100, 1)}]; prueba de signo: p = ${num(p.p, 3)}.`, '');
    if (p.onlyA.length || p.onlyB.length) out.push(`Unidades excluidas por no estar en las dos celdas con la misma definición: ${[...p.onlyA, ...p.onlyB].map(unitLabel).join(', ')}.`, '');
    out.push(summaryTable([a, b]), '');
    out.push('Por caso (rúbricas superadas / ejecuciones · puntuación media):', '');
    out.push(unitTable([a, b], p.common), '');
    const differ = p.common.filter((u, i) => p.diffs[i] !== 0);
    out.push(`Casos donde difieren: ${differ.length ? differ.map((u) => `${unitLabel(u)} (${num(p.diffs[p.common.indexOf(u)] * 100, 0)} puntos)`).join('; ') : 'ninguno'}.`, '');
  }

  out.push('## Comparaciones entre variantes de un mismo modelo', '');
  let anyVariant = false;
  for (const group of variantGroups.values()) {
    if (group.length < 2) continue;
    anyVariant = true;
    const g = [...group].sort((x, y) => vorder(x.variant) - vorder(y.variant));
    const units = [...g[0].units.keys()].filter((u) => g.every((c) => c.units.has(u))).sort();
    out.push(`### ${g[0].ref}: ${g.map((c) => c.variant).join(' < ')} [${g[0].build}, OpenCode ${g[0].opencode}]`, '');
    if (!units.length) { out.push('Rechazada: las variantes no tienen ningún caso en común con la misma definición.', ''); continue; }
    const rates = g.map((c) => mean(units.map((u) => unitRate(c.units.get(u)))));
    let best = 0;
    rates.forEach((r, i) => { if (r > rates[best]) best = i; });
    const rows = [];
    let recommended = best;
    for (let i = 0; i < g.length; i++) {
      let note = 'la mejor';
      if (i !== best) {
        const diffs = units.map((u) => unitRate(g[i].units.get(u)) - unitRate(g[best].units.get(u)));
        const ci = bootstrap(diffs, rules.bootstrap, rules.confidence, `${g[i].key}|${g[best].key}`);
        const ok = ci[0] >= -rules.variantMargin;
        note = `${num(mean(diffs) * 100, 1)} puntos frente a la mejor, intervalo [${num(ci[0] * 100, 1)}, ${num(ci[1] * 100, 1)}]: ${ok ? 'no peor' : 'peor'}`;
        if (ok && i < recommended) recommended = i;
      }
      const s = cellSummary(g[i]);
      rows.push([g[i].variant, pct(rates[i]), num(s.score, 2), num(s.out), `${num(s.reasoning)} / ${num(s.reasoningChars)}`, num(s.wall, 1), num(s.costList, 4), note]);
    }
    out.push(`**Variante recomendada: ${g[recommended].variant}** (la más baja que no resulta peor que la mejor, ${g[best].variant}, con el margen de ${rules.variantMargin * 100} puntos). Unidades comunes: ${units.length}.`, '');
    out.push('Curva de aciertos frente a tokens, tiempo y coste (o cuota, a precio de lista):', '');
    out.push(table(['Variante', 'Rúbricas superadas', 'Puntuación', 'Tokens de salida', 'Razonamiento: tokens / caracteres', 'Tiempo medio (s)', 'Coste a precio de lista (USD)', 'Frente a la mejor'], rows), '');
    out.push(unitTable(g, units), '');
  }
  if (!anyVariant) out.push('Ninguna: no hay un modelo con más de una variante en la misma build y versión de OpenCode.', '');

  out.push('## Informe de cada celda', '');
  for (const c of cells) {
    out.push(`### ${cellName(c.ref, c.variant)} [${c.build}, OpenCode ${c.opencode}]`, '');
    if (c.otherJudges) out.push(`${c.otherJudges} ejecuciones tienen solo juicios de otro juez y no cuentan.`, '');
    out.push(summaryTable([c]), '');
    const units = [...c.units.keys()].sort();
    out.push(unitTable([c], units), '');
    const failed = units.flatMap((u) => c.units.get(u)).filter((r) => !r.verdict.pass);
    if (failed.length) {
      out.push('Ejecuciones que no superan la rúbrica, con el motivo del juez:', '');
      for (const r of failed) out.push(`- ${unitLabel(`${r.case.id}|${r.case.mode}`)} r${r.case.rep}: ${num(r.verdict.score, 2)}. ${String(r.verdict.reason).replace(/\s+/g, ' ').slice(0, 300)}`);
      out.push('');
    }
  }

  out.push('## Varianza del juez', '');
  const v = judgeVariance(cells.flatMap((c) => c.runs));
  out.push(v ? `${v.n} ejecuciones juzgadas dos veces: diferencia media de puntuación ${num(v.meanAbs, 3)}; mismo veredicto en ${pct(v.agree)}.` : 'Ninguna ejecución juzgada dos veces.', '');
  const judgeCost = cells.flatMap((c) => c.runs).flatMap((r) => r.judgments).filter((j) => j.judge === judge).reduce((s, j) => s + (j.costUsd ?? 0), 0);
  out.push(`Coste del juez para estos resultados: ${num(judgeCost, 4)} USD (estimado por la CLI de Claude).`, '');

  out.push('## Comparaciones rechazadas', '');
  out.push(refused.length ? refused.map((r) => `- ${r}`).join('\n') : 'Ninguna.', '');

  const text = `${out.join('\n')}\n`;
  if (args.out) writeFileSync(args.out, text);
  process.stdout.write(text);
});
