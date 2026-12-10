---
name: project-scripts
description: Generate, update, and keep BB project scripts in Kitchen Sink's thread-details card in sync with a repository's commands. Use when setting up project scripts, reconciling stale entries, or after adding, renaming, or removing a repo's dev, test, lint, or build entrypoints.
---

# Project scripts

Inspect the repository, reconcile its commands against Kitchen Sink's saved scripts, and persist updates to the thread-details card. Saved scripts are shared by every thread in the BB project and run in a terminal at each thread's checkout root.

## 1. Resolve target and read current scripts

1. Run `bb status --json` for the current `project.id` and `thread.environment.hostId` (it does not return a checkout path). For another repo, run `bb project list --json` and match by name or Git remote; resolve ambiguous matches before saving.
2. Run `bb project show <project-id> --json` and pick the `sources[].path` whose `hostId` matches the thread's checkout host. When already inside a checkout of that project (including a worktree), inspect the active working directory. Verify the path exists locally; if the checkout lives on another host, use that host's connection tools or report it unreachable rather than treating a remote path as local.
3. Read the project's current scripts before inspecting or changing anything, using the selected `projectId` for every RPC call:

```sh
TMP_DIR="${BB_THREAD_STORAGE:-${TMPDIR:-/tmp}}"
printf '{"projectId":"%s"}\n' "$PROJECT_ID" > "$TMP_DIR/project-scripts-list.json"
bb plugin rpc call kitchen-sink projectScripts --input-file "$TMP_DIR/project-scripts-list.json" --json
```

If an RPC call rejects its input, inspect the live contract instead of guessing:

```sh
bb plugin rpc inspect kitchen-sink projectScripts
bb plugin rpc inspect kitchen-sink saveProjectScript
```

**Done when:** you have the target `projectId`, verified local repo path, and current saved script list.

## 2. Inspect repository commands

- Read the repo's agent instructions, README, task manifests (`package.json`, `mise.toml`, `Makefile`, `Justfile`, `Taskfile.yml`, etc.), and lockfiles. Prefer existing entrypoints using the package manager and runtime the repo declares; follow a command to its config when its purpose or working directory is unclear.
- **Specific request:** create, update, or remove only the requested script(s).
- **Initial setup or full sync:** choose a concise set of everyday development commands with the main dev/run command first (typically dev/run, test, lint/typecheck, build/apply as useful for this repo). An available task alone does not justify a card entry.
- **Proactive upkeep (after editing repo entrypoints):** update only scripts affected by the entrypoint changes, or add initial scripts if the project has none and you just defined its core commands.
- **Naming and portability:**
  - Use short action names such as `Dev server`, `Run tests`, or `Lint`.
  - Commands start at the checkout root: use relative paths, and prefix subdirectory commands with `cd <quoted-relative-path> && ...`.
  - Keep machine-specific absolute paths and credentials out of saved commands. Commands should work across the project's supported checkout hosts; note any platform or prerequisite limits in the report.

**Done when:** every intended command maps to a verified repository entrypoint.

## 3. Reconcile and save in BB

Use Kitchen Sink's RPC directly; no repo config file or wrapper script is needed just to populate the card. Classify every saved script before writing:

- **Unchanged and valid:** still resolves to the intended repo entrypoint -> keep without writing.
- **Drifted:** the repo renamed or changed the command, flags, package manager, or working directory -> `upsert` with the **existing `id`** to update it in place.
- **Stale or broken:** references a removed task, deleted path, or retired script -> `delete` by `scriptId` (or update in place when a clear replacement exists).
- **Custom user script:** a personal or external-tool command that is not a broken repo entrypoint -> preserve unless the user asked to remove it.
- **Missing:** a core command is absent -> `upsert` with a new stable slug `id` (<= 64 chars, e.g. `dev`, `test`, `lint`, `build`), `name` <= 80 chars, `command` <= 4000 chars. Pass `"index": 0` only when inserting a new primary dev/run script ahead of existing entries (`index` applies to inserts; updates stay in place).

A project holds at most 20 scripts. Delete stale entries before inserting new ones; if still full, report the limit and propose which existing entry to replace.

Apply one edit at a time (`upsert` or `delete`):

```json
{
  "projectId": "<resolved-project-id>",
  "edit": {
    "kind": "upsert",
    "script": { "id": "<script-id>", "name": "Dev server", "command": "<verified-repo-command>" }
  }
}
```

```json
{
  "projectId": "<resolved-project-id>",
  "edit": {
    "kind": "delete",
    "scriptId": "<stale-script-id>"
  }
}
```

```sh
bb plugin rpc call kitchen-sink saveProjectScript --input-file "$TMP_DIR/project-scripts-edit.json" --json
```

Each `saveProjectScript` call returns the project's full saved list; check the last one for every intended `id`, `name`, `command`, and deletion. If a write's outcome is uncertain, re-read with `projectScripts` before retrying with the same `id`. Remove this run's temporary input files.

**Done when:** the last returned script list matches the reconciled set and temporary files are removed.

## 4. Verify and report

- Confirm every saved command resolves to a real repo entrypoint and note its prerequisites.
- Saving a script does not require running it: execute a script only when requested or needed for verification, and clean up any processes you start. Separate commands tested live from commands verified through repo configuration.
- Report the target project, what changed (added, updated, deleted, preserved), the final script names and commands, and any untested prerequisites. If the plugin is unavailable or saving fails, return the prepared script changes and state that they were not saved.
