---
name: linear-issues
description: "Works a team's Linear issues with `bb linear issue`: lists and edits them, attaches files, links bb threads, and dispatches agents. Use when an issue such as ENG-12 needs a file, a thread or an agent, or to list issues as JSON."
---

# Linear issues

Keep the issue useful to the next reader, and report the outcome on it.

The `linear_get_issue`, `linear_comment`, `linear_update_issue` and
`linear_create_issue` tools also read and write issues, including labels and
assignees. Use `bb linear issue` for files, linked threads, dispatch, lists, due
dates, sub-issues, and output a script reads.

## Work an issue

1. **Read it before acting:** `bb linear issue show ENG-12` prints the issue and
   its comments. `bb linear issue attachment list ENG-12` lists its files, those
   on comments included.

2. **Fetch the files that matter** instead of guessing what is in them:

   ```sh
   bb linear issue attachment get <attachment-id> --out <path>
   ```

3. **Link this thread** if it was not dispatched from the issue:
   `bb linear issue attach ENG-12`.

4. **Do the work.** Comment at each real milestone: a finished investigation, a
   change ready to validate, a blocker. Say what changed or was learned, what
   validation ran, and what risk is left. No progress pings.

   ```sh
   bb linear issue comment ENG-12 --body "Implemented the change; focused tests pass."
   ```

5. **Attach results** that belong with the issue, such as a report or screenshot:

   ```sh
   bb linear issue attachment add ENG-12 --file ./report.md
   ```

6. **Set the status:** `done` only when the completion criteria are met,
   `in_review` when a person or agent still has to review.

   ```sh
   bb linear issue update ENG-12 --status in_review
   ```

   If you are blocked, keep the status accurate, and comment with the blocker,
   what you tried, and what would unblock it.

In a Captain's crew thread, the brief says how to report. Follow it instead of
steps 3 to 6.

## Find and organize

- **Team:** `--project` takes a Linear team key such as `ENG`, never a bb project
  ID (`proj_...`). Without it, commands use the team mapped to this bb project.
  `bb linear issue team list` shows the teams and the mapping.
- **Status:** `backlog`, `todo`, `in_progress`, `in_review`, `done` or `canceled`,
  whatever the team calls its own states.
- **Lists:** `list` returns 100 rows; pass `--limit 1-500`. A search or several
  priorities can return fewer rows than exist. While `nextCursor` is set, repeat
  the same filters with `--cursor <nextCursor>`.
- **Sub-issues:** `update ENG-12 --parent ENG-10` nests it, and `--no-parent`
  moves it to the top level.
- **Threads:** `threads ENG-12` lists the linked threads with their status.
  `detach ENG-12 [--thread <id>]` unlinks one, by default this one.
- **Output:** each command prints one JSON value; `--json` makes it compact, and
  prints a failure as `{"ok":false,"error":{"code","message","hint"?}}`.
- `bb linear issue <command> --help` lists a command's options and values.

## Files

- **On a comment:** give the comment's ID in place of the issue:
  `bb linear issue attachment add <comment-id> --file ./screenshot.png`.
- **Limit:** 10 MiB per file.
- **Machine:** paths in `--file`, `--out`, `--body-file` and `--description-file`
  belong to the thread's machine. For another one, pass `--machine <id-or-name>`
  with an absolute path. Outside a thread, `--machine` is required when several
  machines are enrolled.

## Dispatch an agent

```sh
bb linear issue dispatch ENG-12 --provider codex --model <model> --effort high \
  --machine <id-or-name> --base-branch scott/feature \
  --parent-thread "$BB_THREAD_ID" --parent-notifications stuck \
  --instructions "Comment on ENG-12 with the result."
```

- It starts a bb thread in this bb project (or `--project <proj_...>`) and links
  it to the issue. The status stays as it is.
- The prompt is only the issue's key, title and description, then
  `--instructions`. Put how to report there.
- `--base-branch` needs `--machine`. Without `--machine`, the project's default
  environment is used.

## When a command fails

- **`Thread <id> started, attach failed`:** the agent already runs. Link it with
  `attach ENG-12 --thread <id>`; a second `dispatch` would start another agent.
- **The error prints an `assetUrl`:** the file is uploaded but not on the issue. Run
  `attachment add` again with `--asset-url <url>` in place of `--file`.
- **`unknown_outcome`:** the change may have reached Linear. Read the issue before
  trying again, so nothing is written twice.
- **Only `offline` or `rate_limited`:** the change was not made. Try again later.
- **`Specify a unique Linear team`:** pass `--project <TEAM>`.
