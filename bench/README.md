# Behavioural bench

Measures how well an agent follows the distribution's commands: OpenCode, with the model and reasoning variant you choose, runs behavioural cases against the distribution built from this repository, and Claude judges the results. It costs money and its answers vary from run to run, so it is run on demand and is never part of `npm test`. Why it is built this way: [decision 11](../DECISIONS.md#11-a-behavioural-bench-run-on-demand-separate-from-the-tests).

## Three separate steps

1. **Run** (`npm run bench:run`): runs cells (a model with an explicit variant) over cases, and stores one result per run in `bench/results/<batch>/runs/`. It does not judge or compare.
2. **Judge** (`npm run bench:judge`): judges every stored run that has no judgment by the current judge, and stores the judgment next to it in `judgments/`. It runs no model under test.
3. **Compare** (`npm run bench:compare`): reads stored, judged results only, and writes a report. It runs nothing.

`npm run bench` is preparation, run and judge in one go. It does not compare: comparing is always a separate command over stored results, which can come from any number of batches.

## What you need

- Node.js 22, Git, Python 3, network (to fetch upstream at the pinned commit).
- OpenCode at the version of `pins.json`: `npm install -g @opencode/cli@2.4.5`.
- The key of each provider you run, in the environment: `OPENCODE_API_KEY` (OpenCode Go), `DASHSCOPE_API_KEY` (Alibaba), or whatever OpenCode reads for the provider.
- For judging only: Claude Code (`claude`), signed in or with `ANTHROPIC_API_KEY`.

## Running exactly what you want

```bash
npm run bench:list
```

lists the case ids, their modes and fixture, and the model aliases. Then, for example:

```bash
npm run bench -- --model 27b --variant medium --case cmd-query --repeat 1
npm run bench -- --model flash --variant low --case retract --case audit
npm run bench -- --models flash --variants none,low,medium,xhigh
npm run bench -- --cell alibaba/qwen3.8-27b#xhigh --repeats 1
npm run bench:run -- --model openrouter/some-model --variant high --check
```

- `--models`, `--variants`, `--cells`, `--cases`, `--modes` take lists (commas or repeated); each has a singular form (`--model`, `--variant`, `--cell`, `--case`, `--mode`).
- A model is an alias of `pins.json` or any OpenCode `provider/model`. The variant is always explicit; one the model does not declare is refused before anything is spent. `--check` validates the cells and prints the plan without running anything.
- `--repeats n` runs repetitions 1 to n; `--repeat 2` or `--repeat 2-3` runs only those.
- Modes: `natural` (the request as a plain message), `router` (`/wiki <request>`) and `command` (a direct command such as `/wiki-lint`).
- `--batch name` chooses the results folder (default: today's date). A batch resumes: runs already stored are skipped, so a stopped batch, or one extended with more cases, models or repetitions, continues where it was.
- Limits (`pins.json`): a run stops when the cost reported by the providers passes `limits.runCostUsd` (`--max-cost-usd`), or when provider failures pass 20 % of runs; judging stops when its cost passes `limits.judgeCostUsd` (`--max-judge-usd` with `npm run bench`, `--max-cost-usd` with `bench:judge`). Both exit with code 2 and can be resumed.

A single case run on its own is stored exactly like a full batch, and counts in later comparisons with every other result of the same case, build, OpenCode version and judge.

## Comparing

```bash
npm run bench:compare -- bench/results/2026-12-06 bench/results/2026-12-07 --out report.md
npm run bench:compare -- --cells alibaba/qwen3.8-27b#medium,opencode-go/qwen3.8-flash#medium
```

With no folders it reads every batch under `bench/results/`. The report has:

- the cells found (model#variant, build, OpenCode version, batches, runs);
- each pair of models at the same variant: verdict, mean difference with its 95 % interval, sign test, a summary (rubrics passed, mean score, deterministic checks, tokens, reasoning, time, cost) and the cases where they differ;
- each model with several variants: pass rate per case and variant, the curve of passes against tokens, time and cost, and the recommended variant;
- a report of each cell on its own, with its failures and the judge's reasons;
- the judge's variance (runs judged twice) and its cost;
- what it refused to compare, and why.

Rules, fixed before running: a model is "better" only with at least 10 points more rubrics passed and an interval that excludes 0, else "no difference shown"; the recommended variant is the lowest whose interval against the best does not go below −10 points. Results with different cases, OpenCode versions, builds or judges are not put side by side, nor different variants of different models.

## Files

- `pins.json`: OpenCode version, upstream commit, models, variant order, defaults, judge, limits and comparison rules.
- `cases.json`: the cases. Most take their request and rubric from upstream's `tests/promptfooconfig.yaml` by description; two are our own direct commands. (JSON rather than YAML, so the bench needs no dependency.)
- `prepare.mjs`, `run.mjs`, `judge.mjs`, `report.mjs`, `list.mjs`, `bench.mjs`, `lib.mjs`.
- `results/<batch>/`: `runs/` and `judgments/` (one JSON file per run; paths replaced by placeholders such as `<project>` and `<home>`), `batch.json`, and reports.

## In GitHub Actions

`bench.yml` runs only by hand (`workflow_dispatch`), with the models, variants, cases, repetitions and batch as inputs and the provider keys as repository secrets. It runs the cases and uploads the results as an artifact; judging and comparing are done where Claude Code is available.
