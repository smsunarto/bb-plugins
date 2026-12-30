<div align="center">

# smsunarto's bb-plugins

**Plugins for [bb](https://github.com/get-bb/bb), the agent IDE — in one GitHub repository.**

![bb 0.40+](https://img.shields.io/badge/bb-0.40%2B-88C0D0?style=flat-square)
![Bun workspace](https://img.shields.io/badge/Bun-1.5.0-3FA266?style=flat-square)
![macOS · Linux](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux-F1B467?style=flat-square)

</div>

<picture><img src="docs/media/hero.png" alt="A staged overview of bb with the Monokai palette, GTD Sidebar, Agent Proxy, Agentation, and GitHub Stack" width="100%" /></picture>

### Dev Productivity

<table>
<tr>
<td align="center" width="60"><picture><source media="(prefers-color-scheme: dark)" srcset="plugins/agentation/assets/logo-dark.svg" /><img src="plugins/agentation/assets/logo.svg" width="40" height="40" alt="" /></picture></td>
<td align="center"><a href="plugins/agentation/"><b>Agentation</b></a></td>
<td>Turns a click on any part of bb into a structured annotation an agent can act on.</td>
</tr>
</table>

### Utilities

<table>
<tr>
<td align="center" width="60"><picture><source media="(prefers-color-scheme: dark)" srcset="plugins/gtd-sidebar/assets/logo-dark.svg" /><img src="plugins/gtd-sidebar/assets/logo.svg" width="40" height="40" alt="" /></picture></td>
<td align="center"><a href="plugins/gtd-sidebar/"><b>GTD Sidebar</b></a></td>
<td>An action-oriented thread list with Next Action and Waiting sections. Forked from <a href="https://github.com/get-bb/bb/tree/main/examples/plugins/t3sidebar">bb's own example</a>.</td>
</tr>
</table>

### Themes

<table>
<tr>
<td align="center" width="60"><picture><source media="(prefers-color-scheme: dark)" srcset="plugins/monokai/assets/logo-dark.svg" /><img src="plugins/monokai/assets/logo.svg" width="40" height="40" alt="" /></picture></td>
<td align="center"><a href="plugins/monokai/"><b>bb Monokai</b></a></td>
<td>A dark Monokai-family palette for the whole app: one meaning per hue, a single text ladder, all 16 ANSI colors, and a matching diff viewer.</td>
</tr>
</table>

## Install

Add this repository as a marketplace once, then install by name:

```sh
bb marketplace add git:github.com/smsunarto/bb-plugins
bb plugin install gtd-sidebar
```

Adding a marketplace installs nothing — it caches the catalog, so these plugins
become findable by name in `bb plugin search` and in bb's plugin browser. `<id>`
is `agentation`, `gtd-sidebar`, or `monokai`; if another
marketplace you have added publishes the same name, spell it
`gtd-sidebar@smsunarto`.

Every plugin ships as a git tag, and the catalog entry carries its release line.
bb resolves the newest `<id>/vX.Y.Z` tag, clones it, installs the plugin's
runtime dependencies, and builds both bundles against your bb — a plugin is
never shipped prebuilt, so it always matches the host it runs on. `bb plugin
update <id>` follows the same line.

## Build from source

This is the route for unreleased work. It puts each plugin in as a **local path source**, so bb reads the files in place: edit, rebuild, reload — no reinstall.

```sh
git clone https://github.com/smsunarto/bb-plugins
cd bb-plugins
bun install                              # one hoisted node_modules at the repo root
bun run build                            # bb plugin build for every plugin
bb plugin install ./plugins/<id>         # from the repo root
```

## Run workspace checks

`bun install --frozen-lockfile` installs the workspace versions of Bun and
[Moon](https://moonrepo.dev/). Use `bun run` to pick up those versions even if
your shell has an older Bun. The first Moon run downloads its JavaScript and
Bun toolchains. Keep Node 22 on PATH for BB and the SQLite compatibility test.
The SQLite and canvas packages ship their own native binaries.
Postinstall prunes packages outside the lockfile, then restores the shared
UI links BB uses to scan Tailwind classes. This clears stale nested versions
when switching branches and keeps Bun's download cache intact.

All workspaces use the root TypeScript 7 compiler. Three source checks import
`typescript6` for the JavaScript compiler API they use to inspect syntax trees.

All workspace suites run on Bun. Existing `vitest` imports and jsdom annotations
use Bun 1.5's built-in compatibility API and `bun-types/vitest` declarations.
New tests can import `bun:test` directly. The SDK's fake host and database
tests use the same `better-sqlite3` driver on Bun and Node. Its test dependency
and types live at the workspace root.

```sh
bun run check:affected                   # working tree, including downstream consumers
bun run check:affected --base origin/main --head HEAD
bun run check                            # lint, typecheck and test everything
bun run moon run genui:test genui:typecheck  # one plugin, from the repo root
bun run moon run genui:build                 # restore or rebuild its complete dist/
bun run test --force                     # rerun every suite without cache hits
```

`bun run test`, `bun run typecheck`, and `bun run build` reuse successful tasks.
For a focused test, run the package’s own script,
for example `(cd plugins/genui && bun run test core/acceptance.test.ts)`.
Use `MOON_CONCURRENCY=2 BUN_TEST_WORKERS=1 bun run check` on a busy machine.
Checks default to three jobs. The larger suites use two Bun workers per job.
The browser suites need Chromium and Firefox
(`bunx playwright-core install --only-shell chromium firefox`). Builds and some tests
also need the BB CLI.

`bun run doctor` and the pre-commit hook run the pinned React Doctor CLI from
Bun's shared cache. The first scan needs network access to download it.

Moon discovers projects from `plugins/*/package.json` and `packages/*/package.json`.
Declare shared packages with `workspace:*`. For a test that imports a different
plugin directly, declare a development dependency in the consumer's `moon.yml`
as in [GTD Sidebar](plugins/gtd-sidebar/moon.yml). The pre-push hook uses the
pushed revisions and the same relationships. Test-only imports never trigger
runtime reloads or pull another plugin into a bundle.

Repository documentation keeps the root checks without adding plugin checks.
This covers top-level Markdown, the plugin and package indexes, Markdown in
`docs/` and `.agents/skills/`, and the README's hero image. A mixed push still
checks the affected workspaces and their dependents. Markdown inside a workspace
can be a runtime input, such as a plugin's instructions.

Linked worktrees share cached checks. On a cache miss, overlapping Moon tests,
typechecks and lint runs with the same task hash share one execution. Each caller
gets the output and exit status. A failed check can be retried immediately.
Use `--force` for an independent run.

BB source maps contain absolute paths, so
build results stay specific to the checkout. If a direct BB build overwrites
the files in `dist/`, the next Moon build verifies and restores them.

## Develop a plugin

Use BB's own build-and-reload loop for the plugin you are changing:

```sh
bb plugin install ./plugins/monokai
bb plugin dev ./plugins/monokai
```

The watcher targets the running BB selected by the CLI. It rebuilds and reloads the plugin on save.
Use `bb plugin source monokai`, `bb plugin list`, and `bb plugin logs monokai` to inspect it.
Run focused tests with BB's SDK testing harnesses, then verify the changed user flow in the app.
For Captain prompt changes, [run the behavioral eval](scripts/captain-eval/README.md) to check actions, approvals, and user-visible replies.

For changes to the advisor's instructions, [run its benchmark](scripts/advisor-eval/README.md) to check that it finds planted faults and approves sound work.

## Shared UI controls

Shared controls live in `packages/ui`: buttons, inputs, textareas, class merging,
and hover motion. Plugins keep thin re-exports for their existing import paths;
compact sizing, native focus, and repository border styles remain explicit variants.
Their CSS ships with the components so BB builds do not depend on Tailwind scanning
hoisted package sources. Selectors carry a content fingerprint to isolate different
released versions. After editing control CSS, run `bun scripts/shared-ui-styles.ts`.
CI checks the fingerprint, re-exports, and each consumer's built CSS.

Release Please tracks plugin paths. A shared UI change must include a change under
every consuming plugin path and release those consumers together: agent-instructions,
agentation, dotfiles, gtd-sidebar, and scott-tasks. Private plugins use the same rebuild
step when installed from source.

## Test another BB build

Use BB's own launcher from the BB checkout, following its `docs/debugging-and-qa.md`:

```sh
cd ~/git/bb
scripts/bb-dev-app current
scripts/bb-dev-app status
eval "$(scripts/bb-dev-app env)"
pnpm bb:dev plugin install /absolute/path/to/bb-plugins/plugins/monokai
pnpm bb:dev plugin dev /absolute/path/to/bb-plugins/plugins/monokai
```

The launcher reports the build's URLs, data directory, and logs. Use `scripts/bb-dev-app stop` when finished.
This repository does not manage BB checkouts, ports, or server processes.

## Amp orbs

Fresh orbs run `.agents/setup`: it installs missing native-build prerequisites,
uses the Bun version in `package.json` and Node 22.19+, installs the latest BB CLI,
checks its native modules, and installs the frozen workspace lockfile. Repeated
runs reuse installed tools and dependencies. If the registry is unavailable,
setup keeps an already installed BB release; a fresh install requires network access.

`.agents/resume` only checks the installed tools and dependencies; it does not
install packages, authenticate, or start a BB instance. No secrets are required
for setup, builds, or local unit tests. For integration work, create a separate
test instance and reproduce the live configuration as described in `AGENTS.md`.
Configure provider credentials privately only when the affected flow needs them.

Run `.agents/setup` to repair an incomplete orb. To apply lifecycle changes to
future orbs, publish them to the Amp project's default branch.
