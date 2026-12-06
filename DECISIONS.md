# Decisions

Why this repository is the way it is. Each decision states what was chosen, what was considered instead and what evidence there is. A decision can still change; this file is updated when one does.

## 1. A single source: the Claude Code plugin of upstream

Everything in the distribution is derived from the Claude Code plugin of [`nvk/llm-wiki`](https://github.com/nvk/llm-wiki): its commands, its `wiki-manager` skill with its references, and its Python helpers. No other variant of upstream is used.

*Why:* with one source, every agent gets the same commands and the same skill, and there is one set of adaptations to maintain.

## 2. Commands stay commands

The `/wiki` and `/wiki-<name>` commands are distributed as command files, not converted into skills.

*Considered instead:* publishing in the [Agent Skills](https://agentskills.io/specification) layout and installing with a skills installer such as [`vercel-labs/skills`](https://github.com/vercel-labs/skills). That format and that tool handle skills only; they have no notion of command files. Converting each command into a skill would fit the format, but not every agent lets the user invoke a skill as `/name` with arguments, which is how these commands are used.

## 3. One release per upstream release, in a neutral folder

A release is one archive with a single folder, `.agents/`, holding `commands/` and `skills/wiki-manager/`. It is the same archive for every agent.

*Considered instead:* one archive per agent (`.claude/`, `.opencode/`). Two archives for the same content means two things to keep identical. The name `.agents/` belongs to no agent in particular; the installer puts the content where each agent reads it.

*Versions:* a release carries the version of the upstream release it is built from. A fix to this repository's own adaptations between two upstream releases is published with a suffix (`1.0.0+2`); a published release is never changed, so that anyone can tell which one they have.

*The suffix is `+N`, not `-N`:* in semver, `1.0.0-2` is a pre-release, ordered **before** `1.0.0`, so any tool that understands semver would take the fix for an older, unstable version. `+N` is build metadata: the same upstream version, packaged again, not ordered before it. The tag keeps the `+` (`v1.0.0+2`, written `%2B` in a URL). The archive name writes it `_` (`llm-wiki-1.0.0_2.tar.gz`), because GitHub renames asset names with special characters to dots and documents no list of them; with `_` the name does not depend on it.

## 4. The Python helpers live inside the skill

The helpers are in `skills/wiki-manager/bin/` and are always run through the interpreter (`python3 <path>`), never directly.

*Why:* the skill carries everything it needs, with no separate scripts folder. Going through the interpreter avoids depending on the shebang line and the executable bit, which do not work on Windows. Python accepts `/` in paths on Windows.

## 5. Paths are written out, and rewritten at install time

The texts of the commands and of the skill name the files they need: a reference document to read, a helper to run. In the original plugin those paths go through a variable that only exists inside an installed plugin. Outside a plugin there are two ways to replace it.

- **Written out.** The text contains the path, for example `.claude/skills/wiki-manager/bin/llm-wiki`. It is only right for one location, so installing somewhere else means rewriting it.
- **Location-independent.** The text names no location. The agent loads a skill, the agent runtime tells it where that skill is, and the agent builds the path itself. Nothing has to be rewritten, wherever the files are copied.

The second is simpler to distribute, so it was tested before choosing.

### The test

Run on 2026-12-01, without a user interface (`opencode run` and `claude -p`), on Linux.

Setup: the real `wiki-manager` skill, plus a five-line "locator" skill whose only content is where `wiki-manager` is, relative to itself. Two commands were adapted to use it: the real lint command, which reads one reference document, and a short command that runs the lint helper and reports its last line. Each command starts by asking the agent to load the locator, and not to load the much larger `wiki-manager` skill. The same files were placed, unchanged, in several locations.

**OpenCode 2.4.1 with `alibaba/qwen3.8-27b`, variant `medium`.** Locations: `.opencode/` in the project, `.agents/` in the project, `.opencode/` in a parent folder, `~/.config/opencode` and `$XDG_CONFIG_HOME/opencode`.

| What was measured | Result |
|---|---|
| The lint command read the right reference document, from the install location | 5 of 5 locations |
| The model loaded the large skill it was told not to load | 16 of 16 runs |
| The model loaded the locator skill | 4 of 13 runs that had one |
| Short command, location-independent: ran the helper as told and reported its result | 5 of 8 runs |
| Short command, path written out: same check | 3 of 3 runs |

In the three location-independent runs that went wrong, the model applied a fix nobody asked for (twice) or reported a clean result without running the helper (once).

**Claude Code 2.1 with `claude-opus-5-5`, effort `medium`.** Locations: `.claude/` in the project, `~/.claude`, `.agents/` in the project and `.claude/` in a parent folder.

| What was measured | Result |
|---|---|
| `.claude/` in the project and `~/.claude`: loaded only the locator, read the right reference and ran the right helper | 4 of 4 runs |
| `.agents/` in the project and `.claude/` in a parent folder: the command was recognised | 0 of 4 runs |

### What the test does and does not show

- Resolving a location from a loaded skill works: both runtimes tell the agent where a skill is.
- With `qwen3.8-27b`, the location-independent form was followed less faithfully than a written-out path. The numbers are small, but they point one way, and a written-out path does not depend on the model at all.
- With `claude-opus-5-5` the location-independent form worked as designed, in the two locations Claude Code reads.
- Claude Code did not pick up commands from `.agents/` or from a parent folder's `.claude/`.
- **A limitation of the OpenCode runs:** `opencode run` does not expand a `/command`. The model received the text as typed and looked for the command file on disk by itself. So these runs do not show whether OpenCode recognises commands in each of those locations when used interactively; that remains to be tested. Skill loading did go through OpenCode's own skill tool, and worked in all five locations.

### The decision

Paths are written out. In the release they start with `.agents/`, and the installer rewrites them for the destination. This applies to everyone, including agents and models for which the location-independent form worked: one way of installing, one thing to test, and no difference in behaviour between users.

*Considered instead:* distributing the location-independent form for the models that handle it, with the rewriting as an optional extra for the rest. It would mean two forms of the same distribution, and a user would have to know in advance which one their model needs.

## 6. The installer is separate from the distribution

The installer is a Node.js program with no dependencies, published next to the archive and not inside it. It takes a destination folder, copies the content there and rewrites the paths: relative to the project root when the destination is inside a project, absolute when it is outside.

*Why:* an installation inside a project is the same on every machine and can be committed; an installation outside a project depends on the machine and has to be run on each one. One program covers both. Keeping it out of the archive keeps the archive to what the agent reads.

## 7. The tests run on every change need no model

`npm test`, run by `test.yml` on every push and pull request, checks what can be verified mechanically: the structure of the distribution, that no path of the original plugin is left, that the installer produces paths that exist, that the helpers start on Linux and on Windows, and, where OpenCode is installed (on Linux in CI, at the version pinned in `bench/pins.json`), that OpenCode itself lists the router command, every `/wiki-<name>` command and the `wiki-manager` skill. That last check starts `opencode serve` but sends nothing to a model.

*Why:* these tests have to run on every change, for free, and give the same answer every time. How a model follows the commands is real and matters (see decision 5), but it varies by model and costs money to measure, so it is measured apart, on demand (decision 11), and never decides whether a change or a release goes in.

## 8. Releases are built and published by a GitHub Action

The Action checks upstream periodically for a new release and can be started by hand. It builds from the upstream release, applies the adaptations, runs the tests and publishes only if they pass.

*Why:* every release comes out of the same process, not out of someone's machine. If an adaptation no longer applies to a new upstream release, the build fails and nothing is published until the adaptation is fixed.

*Considered instead:* publishing when a tag is pushed to this repository. Releases here follow upstream's releases, not this repository's own changes, so the trigger is upstream.

## 9. Upstream's texts are changed only where the plugin form requires it

The adaptations are limited to what stops working outside a plugin: the command namespace, the path of the helpers and the paths relative to the plugin root. Everything else is upstream's text, unchanged, including its defaults.

*Why:* the distribution should behave like `llm-wiki`. A project that wants different defaults, for example to keep a project wiki under version control, sets them in the project, not in the distribution.

*How it is kept:* the mechanical rules are in `build/build.mjs` and the few manual rewordings in `build/adaptations.patch`. The build fails if the patch does not apply or if anything that depends on the plugin is left.

## 10. Why not the plugin itself

Upstream publishes `llm-wiki` as a Claude Code plugin, and its repository is also a plugin marketplace. Where that plugin can be installed, it is the natural way to use `llm-wiki`, and this distribution is not needed for Claude Code. It exists for the places where the plugin cannot be relied on. For Claude Code on the web, we checked three ways of getting it, on 2026-12-01 with Claude Code 2.1.333:

| Way | Result |
|---|---|
| The plugin catalog offered in the product | `nvk/llm-wiki` was not found in it. A search by name returned other wiki plugins, by other authors. This was a keyword search, not a full listing. |
| Declaring upstream's marketplace in the project (`extraKnownMarketplaces` and `enabledPlugins` in `.claude/settings.json`) | In a new session with a clean user configuration, run without a user interface, the marketplace was not added and the plugin did not load: `/wiki:lint` was not available. |
| Adding the marketplace by hand (`claude plugin marketplace add nvk/llm-wiki`) | It works, but it is recorded in the user's configuration, which does not survive the container. |

So a project cannot make the plugin available to its own cloud sessions by committing a declaration, which is what an ephemeral container needs. Files committed to the repository are there in every session.

There is a second reason, which would hold even if one of those ways worked: a container starts from scratch, so a plugin would have to be downloaded and installed at the start of every session. Files committed to the repository cost nothing at startup and need no network.

*What this test does not cover:* an interactive session on a user's own machine, where Claude Code can ask whether to trust a marketplace declared by the project. There the plugin may well be the better choice.

## 11. A behavioural bench, run on demand, separate from the tests

`bench/` runs the behavioural cases of upstream's `tests/promptfooconfig.yaml` (at the upstream commit pinned in `bench/pins.json`) plus cases of our own, through OpenCode, against the distribution built from this repository, and has Claude judge the results. It lives here, next to what it measures, but it is not part of `npm test` and `test.yml` never runs it; `bench.yml` runs it only by hand.

How it works:

- **Run, judge and compare are separate steps.** `bench:run` runs cells (one model with one explicit reasoning variant) over cases and stores one result per run. `bench:judge` judges stored runs that lack a judgment by the current judge. `bench:compare` only reads stored, judged results and writes a report; it runs no model. `npm run bench` is prepare, run and judge; it never compares.
- **Everything is a parameter.** Any OpenCode model, any variant it declares, any subset of cases, modes and repetitions (`--model 27b --variant medium --case cmd-query --repeat 1`) can be run on its own, with no code change. A variant the model does not declare is refused before anything is spent. `npm run bench:list` lists the case ids and the model aliases.
- **Results carry what they were made with:** model, variant, build, OpenCode version and case hash (the case's text, rubric and fixture), and each judgment carries its judge (model, effort and prompt version). So results of different runs, days and batches combine, and the comparison refuses to put side by side what differs, saying why: different cases, OpenCode versions, builds or judges, or different variants of different models.
- **Comparisons are fixed before running.** Models are compared only at the same variant: one is "better" only with at least 10 points more rubrics passed and a 95 % bootstrap interval of the paired difference (per case and mode) that excludes 0; otherwise "no difference shown". Variants of a model are compared in the order none < low < medium < xhigh against cost in tokens and time; the recommended one is the lowest whose interval against the best does not fall below −10 points.
- **The judge is blind and measured.** It sees the request, the rubric, the observable transcript and the files the run changed (measured by the harness), never the model, variant or stack. A fixed 10 % of runs, chosen by hash, is judged twice, and the report gives the judge's own variance.
- **Spending has limits.** A batch stops when the cost reported by the providers, or the judge's cost, passes the limits of `pins.json`, or when provider failures (key, quota, rate limit) pass 20 % of runs. A stopped batch resumes where it stopped.
- **Stored results say nothing about the machine.** Paths of the run, the home and personal folders are replaced by placeholders before anything is written.

*Why:* decision 5 showed that how a model follows the commands decides whether the distribution works, and that it varies by model and variant. Measuring it needs money, time and a judge, and gives answers that vary from run to run: useful to choose a model or a variant, or to see whether an adaptation helps, but not something to gate a change on. Every run costs money and the work is incremental, so the bench runs exactly what is asked, keeps every result, and compares only what is comparable.

*What it does not show:* the cases are short and run on small fixtures; a model that passes them can still fail on a real wiki. The judge is one model and can be wrong; its variance is reported, its bias is not measured. Upstream's own comparison with Claude Code is out of scope.

