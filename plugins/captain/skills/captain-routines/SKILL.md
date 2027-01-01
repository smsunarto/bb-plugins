---
name: captain-routines
description: Set, change, test, pause or remove a Captain routine, a message that wakes you on a schedule. Use when the user asks for recurring or later work, such as "every weekday at 9, sweep stalled crew" or "in two hours, check the deploy".
---

# Captain routines

A routine is a scheduled message to you. bb Automations holds the schedule; each run wakes this thread with the instruction, and you handle it as any wake. Set one only when the user asks in this thread.
See `bb captain routine list` for current schedules. Removed defaults stay removed.

## Set one up

1. Write the instruction to a file, such as `tmp/routine-<name>.md` in your Drive; `add` keeps its own copy. A file the instruction itself names must lie outside `tmp/`. Write it as a standalone request: what to do on each run and what to report when something needs the user (otherwise end the turn with no text). Have the report measure the user's outcome rather than a narrower proxy. Keep it under 4000 characters. **Any routine that produces fixes or PRs** must end by opening a ship ask (`bb captain verdict <task> review passed --head <sha> --report <token> --ship`) once reviewed — never stop at an unshipped PR.
2. Before adding a routine, if you added any limit or narrowing the user did not state (such as archiving instead of deleting, or skipping a task state), read it back through a `bb captain ask --kind improve` (or create a task first and pass `--task <key>`) so the user can confirm or drop it first.
3. Add it with one schedule:
   - Recurring: `bb captain routine add --name "<name>" --cron "<cron>" --timezone <iana> --prompt-file <path>`. Ask the user's time zone when you do not know it; the default is the bb server's.
   - Once: `--in 2h`, or `--at <ISO time with offset>`, in place of `--cron`.
4. Tell the user the schedule in words and the next run, as `add` printed them.
5. Run it once with `bb captain routine run <id>`. The test wakes you with `· test`; handle it as a real run, since it does real work.

Done when the routine is listed in `bb captain routine list`, the user has its schedule in words, and its test run reached you.

## Change or stop one

- `bb captain routine update <id-or-name>` with `--name`, `--cron`, `--timezone`, `--in`, `--at` or `--prompt-file`. Repeat the new schedule in words.
- **When the user corrects one Captain's default routine:** after updating it here, propose the same change to the plugin default in one `bb captain ask --kind improve` (or create a task first and pass `--task <key>`).
- `bb captain routine pause|resume|remove <id-or-name>`. `show <id> --runs` lists its last runs: `sent`, `queued`, `skipped` or `failed`.

## Limits

- At most 20 routines per Captain. A cron runs at most every 15 minutes: each run is a turn of yours.
- A new routine waits for its next time. A time missed while bb was down runs once, late.
- A run that finds the previous one still queued behind your turn is skipped, shown as `skipped: previous run still queued`. An unedited **Stuck crew cleanup** or **Rebase crew work** with nothing to check shows `skipped: no crew work needs it`; its test run always reaches you.

## Examples

Weekdays at 09:00, `--cron "0 9 * * 1-5"`, named **Stalled crew sweep**:

> In a background subagent, run `bb captain status --all`. Nudge each crew thread stalled over two hours with `bb captain tell <eligible-thread-id>... --if-stalled --message-file <path>`. For a thread blocked on an interaction for over an hour, check that it is in Needs you. For any task whose review passed at a full recorded head and that has no ship ask for that head, open or answered Ship, Request changes or Hold, open one with `bb captain verdict <task> review passed --head <recorded sha> --report <token> --ship`; a Superseded ask does not count. Reply with one line only if something needs the user or a step failed; otherwise end the turn with no text.

Mondays at 10:00, `--cron "0 10 * * 1"`, named **Stale PR check**:

> For each repo of this Captain, list open PRs from this Captain's crew that are over seven days without an update, failing CI, or conflicted. For one tied to an open task, dispatch Implement on that task to rebase or fix, and once re-verified open its ship ask. Put the rest in one ask: Close or Keep. Never close or merge a PR yourself.

Use `routine show <id> --runs --json` to distinguish delivery status from outcomeState, outcomeAction, outcomeDetail and outcomeAt.
