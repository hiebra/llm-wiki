# llm-wiki

A distribution of [`nvk/llm-wiki`](https://github.com/nvk/llm-wiki) for coding agents that cannot use it as a plugin.

`nvk/llm-wiki` lets an agent build and maintain a wiki: it ingests sources, compiles them into linked articles and answers questions from them. It is published as a Claude Code plugin. This repository repackages that plugin as plain files (commands, one skill and its Python helpers) that can be placed in a project or in an agent's global folder.

It is useful for two things:

1. **Using `llm-wiki` with Claude Code where its plugin is not available**, such as Claude Code on the web. The plugin is not in the catalog offered there, and a project cannot bring it in by declaring upstream's marketplace in its settings: in our test the plugin did not load ([details](DECISIONS.md#10-why-not-the-plugin-itself)). With the files in the repository, they are there when the session starts.
2. **Using `llm-wiki` with OpenCode.** Taking the plugin out of its plugin form is most of what OpenCode needs, so the same adaptation gives OpenCode the full set of commands and the skill, placed in the folders it reads.

This is an independent repackaging. It is not affiliated with or endorsed by the authors of `nvk/llm-wiki`. All the wiki functionality is theirs; see [Credits and license](#credits-and-license).

## Releases

Releases are on the [releases page](https://github.com/hiebra/llm-wiki/releases). Each one corresponds to a release of `nvk/llm-wiki` and carries its version number; the first is 1.0.0.

The reasons behind each choice made here, with the measurements that support them, are in [DECISIONS.md](DECISIONS.md).

## Why this exists

- **The plugin is not always an option.** On Claude Code on the web, `nvk/llm-wiki` is not in the plugin catalog, declaring its marketplace in the project's settings did not load it, and adding the marketplace by hand is lost with the container. There, the files have to live in the repository or in a folder the agent already reads. That is also the cheapest way: nothing to download or install when a session starts.
- **A plugin's paths do not work outside the plugin.** The original texts call their helper through a variable that only exists inside an installed plugin, and name their commands with a `wiki:` prefix that is not valid in a file name on Windows. Both have to be adapted, for any agent.
- **One adaptation serves every agent.** Once the texts no longer depend on the plugin, the same files work for Claude Code and for OpenCode. The distribution is derived only from the Claude Code plugin of `nvk/llm-wiki`, so both get the same commands and the same skill, and there is one set of adaptations to maintain.

## What a release contains

Two files:

1. **`llm-wiki-<version>.tar.gz`** (with a `+` of the version written `_`), the distribution: an archive with one folder, `.agents/`, and a manifest.

   ```
   llm-wiki.json                  version, upstream commit and a hash of every file
   .agents/
   ├── commands/                  the /wiki and /wiki-<name> commands
   └── skills/
       └── wiki-manager/
           ├── SKILL.md
           ├── references/
           ├── bin/               the Python helpers
           └── LICENSE            the license of nvk/llm-wiki
   ```

2. **`llm-wiki-install.mjs`**, the installer: a single Node.js program with no dependencies.

The texts in the distribution refer to their own files with paths that start with `.agents/`. Those paths are only right if the folder is used exactly there, so **the distribution is not meant to be copied by hand: it is installed with the installer**, which places the files in the folder you choose and rewrites those paths to match.

## Installing

Download `llm-wiki-install.mjs` from [a release](https://github.com/hiebra/llm-wiki/releases) and run it with the folder your agent reads. It downloads the distribution of its own version; to work offline, download the archive too and pass it with `--from`.

Inside a project, from the project root:

```bash
node llm-wiki-install.mjs .claude
```

```bash
node llm-wiki-install.mjs .opencode
```

Paths are written relative to the project root. The result is the same on every machine, so it can be committed.

For every project of a user:

```bash
node llm-wiki-install.mjs ~/.claude
```

```bash
node llm-wiki-install.mjs ~/.config/opencode
```

Paths are written as absolute paths. The result belongs to that machine, so the installer has to run on each one.

In both cases the commands go to `<destination>/commands` and the skill to `<destination>/skills/wiki-manager`. Other files in the destination are left alone.

| Option | What it does |
|---|---|
| `--from <archive>` | Uses that archive instead of downloading one |
| `--project <dir>` | The project root, when it is not the current folder |
| `--check` | Changes nothing; fails if what is installed was modified or is incomplete |
| `--force` | Overwrites files of the destination that the installer did not put there |

Running the installer again with a newer release upgrades in place: it removes the files of the earlier release that the new one no longer has. What it installed is recorded in `<destination>/skills/wiki-manager/.llm-wiki-install.json`.

Which folders an agent reads is up to the agent. Claude Code reads `.claude` in the project and `~/.claude`; in our tests it did not pick up commands from other folders.

### Why everyone has to run the installer

A distribution that works wherever it is copied, with no rewriting, would be simpler. We tried it and it was not reliable with every model; the test and its numbers are in [DECISIONS.md](DECISIONS.md#5-paths-are-written-out-and-rewritten-at-install-time). Paths written out in full were followed correctly by every model we tried, so that is what the installer produces, for everyone.

## Requirements

- **Python 3**, for the helpers of `llm-wiki`. On Windows, `py -3` or `python` if `python3` does not exist.
- **Node.js**, to run the installer.
- **git**, which `llm-wiki` uses for some of its commands.

## Versions

A release of this repository corresponds to a release of `nvk/llm-wiki` and carries the same version number. A new release is published when upstream publishes one.

If a mistake in this repository's own adaptations has to be fixed between two upstream releases, the corrected release gets a suffix: version `1.0.0+2`, tag `v1.0.0+2`, archive `llm-wiki-1.0.0_2.tar.gz`. A published release is never changed.

## How a release is built

A GitHub Action builds each release, so every release comes out of the same process:

1. It takes the upstream release.
2. It copies the Claude Code plugin and applies the adaptations: the mechanical ones in `build/build.mjs` and the manual ones in `build/adaptations.patch`.
3. It runs the tests.
4. Only if they pass, it publishes the release.

The Action looks for a new upstream release once a week and can also be started by hand. If an adaptation no longer applies to a new upstream release, nothing is published until it is fixed.

To build locally (needs git and Python 3):

```bash
node build/build.mjs --ref v1.0.0
```

The result is written to `dist/`. With `--draft`, the build writes its result even when a check fails and lists what fails, which is how `adaptations.patch` is brought up to date for a new upstream release.

## Tests

```bash
npm test
```

The tests are deterministic and need no model. They build the distribution from upstream and check its structure, that no path of the original plugin is left behind, that the installer produces paths that exist for a destination inside and outside a project, and that the Python helpers start. They run on Linux and on Windows. Where OpenCode is installed (on Linux in CI), they also check that OpenCode lists the commands and the skill of an installed distribution.

How well a given agent and model follow the commands is outside the scope of these tests: it depends on the model, costs money to measure and varies from run to run.

## Behavioural bench

[`bench/`](bench/README.md) measures that, on demand: it runs upstream's behavioural cases and some of our own through OpenCode with the models and reasoning variants you choose, has Claude judge the results blind, and compares stored results. Running and comparing are separate steps, and a single case can be run on its own:

```bash
npm run bench:list
npm run bench -- --model 27b --variant medium --case cmd-query --repeat 1
npm run bench:compare -- bench/results/<batch> [other batches…]
```

It is never part of `npm test`; see [decision 11](DECISIONS.md#11-a-behavioural-bench-run-on-demand-separate-from-the-tests).

## Credits and license

`llm-wiki` is the work of [nvk](https://github.com/nvk/llm-wiki) and is distributed under the MIT License. Each release of this repository includes the upstream license file, unchanged, and records the upstream version and commit it was built from.

This repository's own code (the build, the adaptations and the installer) is also under the MIT License; see [LICENSE](LICENSE).
