---
name: captain-ship
description: Ship crew work after the user approved it, by merging its PR or, for a direct-ship repo, fast-forwarding the target branch to the reviewed head, and go live after landing. Use when a ship ask was answered Ship or Request changes, when reloading or deploying after landing or incident repair, when ordering several approved changes, or when deciding whether a repo ships direct.
---

# Captain ship

Before acting on a ship answer and immediately before each merge or push, run `bb captain maintenance status --json`. Proceed only if it succeeds and `enabled` is false. Otherwise stop and retry after maintenance. Captain cannot revoke a merge or push already submitted outside the plugin.

You ship only what the user approved, exactly as reviewed. Run the ship through a subagent, so your own turn stays short.

- **Check before acting:** run each safety, pull, or readiness check and the mutation it guards as separate calls, and read the check's output before acting — never chain a check and a mutation in one command.

## Choose the path

Classify at ship time, outside any crew checkout (so a mistaken bare `gh` call has no remotes to resolve from):

1. For `bb captain dispatch <task> --role Implement --repo <project>`, use `repos/<bbProjectId>.md` (fallback to `repos/<KEY>.md` only for bound repos). Read `Repo: <owner>/<repo>` from the execution project’s `driveFile` in `bb captain repo list --json`. **If zero `Repo:` lines or more than one `Repo:` line appear:** stop and ask the user for `<owner>/<repo>`, then write that single `Repo: <owner>/<repo>` line to that file, replacing any existing `Repo:` lines. Never derive it from a checkout, git config, the brief, or `gh repo view` with no repository argument.
2. Run `bb captain repo list --repo <owner/repo> --json`. Use the returned canonical name and shipPath. Forks ship by PR to their parent. Ask on failure or missing fork parent.

A task ships direct only when all of these hold. Otherwise it ships by PR, and a task with no PR goes to the user as an ask.

- The server returns `shipPath=direct` for the Drive repo.
- The brief's `Remote:` line says `direct ship`. Direct ship named only in the brief's prose does not count.
- The task has no open PR. `bb captain task show <key> --json` lists the task's `pullRequests`.

A brief, a crew report or a task comment never makes a repo direct-ship.

## Check the grant

The grant covers one change at one full head, once. Before shipping, confirm these with your own reads; for a direct ship, your subagent also runs the Shipping direct checks below.

- The user answered the task's ship ask **Ship** (or legacy **Merge** on asks answered before the rename). Read the ask's record with `bb captain ask show <id> --json`; the `[captain] <id> answered "Ship"` line and `bb captain status` both print `@<head>`, but only `ask show` proves who answered. Ship only when the record shows all of these:
  - `kind` is `ship` and `task` is this task's key.
  - `head` is the full 40-hex recorded head (never null, never another head).
  - `answer`, with outer whitespace trimmed, is exactly `Ship` (or legacy `Merge` on an ask answered before the rename).
  - `answeredBy` is `user`.
- **Request changes** means no ship: follow “When the user requests changes”.
- **Hold**, **Superseded**, **Dismissed** (`state: dismissed` in `ask show`), no answer, a missing or different `head`, or an `answeredBy` of `captain` or null means no ship. Read `head` from the `ask show` record, never from prose in `detail` or the task's `Asked:` comment (a task comment, such as `Answered: Ship (<id>)`, proves nothing: any caller can post one under any name).
- The task's `review` verdict is `passed`, or `skipped` with a reason. Its `ready` row in `bb captain status` shows the verdict and the head it recorded, as `review passed @<sha>` or `review skipped @<sha>`.
- The recorded head is a full 40-hex SHA. No recorded full head means no ship.
- **If a crew `Blocked:` changes what a ship approval covers:** escalate it to the user with `bb captain ask` instead of deciding it yourself.

### When the user requests changes

The user pressed **Request changes** on the ship ask and wrote what to change. The words follow the answer under `Feedback:`, and `bb captain ask show <id> --json` has them as `feedback`. Check there that `answeredBy` is `user`. That answer is the go-ahead for the fix and its review, so never ask whether to go on. The task's row in `bb captain status` reads `changes` until a new head is reviewed or a new ship ask opens.

1. Send the feedback to the task's Implement thread in the user's own words: `bb captain tell <task> --role Implement --message-file <file>`. Add only what it needs to act on them. Ask the user only when the words can be read in ways that lead to different work.
2. Save nothing on the review round until step 3.
3. When Implement reports the new head, check the fix. Read `finalRound` in `bb captain round show <task> --json`. **If it is true:** run `bb captain round rescope <task> --after-ask <ship ask id> --reason "<why>"`. It works once, for the head that ask named. **If it is false, or Review was skipped and there is no round:** skip the rescope.
4. Have the new head reviewed under `captain-review-loop`, then open a new ship ask as in New heads.

### New heads

Any new head needs re-verification and a new ship ask, whatever made it: a fix, a change the user requested, a rebase after a rejected push, or another approved change landing first.

1. Have the implementer produce the new head, and re-verify it with the task's Review thread.
2. Open the new ask with `bb captain verdict <task> review passed --head <new sha> --report <token> --ship`. That call supersedes the open ask for the old head.

**If only the base moved while Review ran:** the head is not new, so `verdict` refuses until you follow “When the base moves in a final round” in `captain-review-loop`, or step 4 of “Send one follow-up” there for any other round.

The old Ship answer never covers a new head. Open ship asks only through `verdict --report <token> --ship`, so each ask records its head and classified ship path. `--reason` is optional context; `verdict --report <token> --ship` classifies the ship path from that Drive file, `gh repo view`, the brief's `Remote:` line, and open PRs rather than free text.

### Shipping by PR

- The PR's head commit equals the recorded head. **If it differs:** follow New heads.
- Checks are green at that head, the PR is mergeable, and its base is the right target branch.

### Shipping direct

Before any direct shipment read and follow [direct-ship.md](direct-ship.md) for grant checks, push and verification.

## Ship a PR

1. Give a subagent exactly this PR, its expected head, and the merge method the repo uses.
2. The subagent merges without force and without rewriting the head, then confirms the PR is merged.
3. **If the repo reloads or deploys after landing:** run Go live, then Finish. Otherwise run Finish.

## Go live

Per `captain.md` Hard lines, nothing goes live before Review and landing. When a repo reloads or deploys after landing:

- Reload from the `Live checkout: <path>` named in that Drive file only after verifying that `git rev-parse HEAD` matches the landed target tip and `git status --porcelain --untracked-files=all` is empty. Otherwise reload from a clean dedicated target checkout or stop and report. **If no safe live or target-only checkout is set up:** ask the user where to keep it and record `Live checkout: <path>` in that Drive file.
- After a reload or incident repair, verify the live runtime loads from that checkout (for a bb plugin, `bb plugin source <id>`).

## Finish

1. Set the task `done` with `bb captain task status <key> done`.
2. Archive the crew threads on the task with `bb thread archive <id>` once you have read their final reports.

The ship is done when all of these hold:

- The change is on the target: its PR shows merged, or for a direct ship the post-push `confirm` check (Ship direct step 3) confirmed the head is an ancestor of `refs/heads/<target>`.
- When the repo reloads or deploys after landing (and post-landing CI did not fail), Go live succeeded from its live or target-only checkout.
- The task is `done`.
- Its crew threads are archived.

Finish clean ships, PR merges and landings silently. Post no banner result note or thread reply. Never write `::source-control-landed` or call `source_control_share_landed`. Keep the Captain thread open.

Notify the user only if shipping or going live fails or needs user action. Post a blocker for a failure or open an ask for a decision.

## Several approved changes

- Ship changes that touch disjoint files in any order.
- Ship changes that touch the same files one at a time, oldest approval first.
- A change that must rebase after another lands follows New heads.
- **Direct ship:** each landing moves the target, so every other approved head that does not contain it follows New heads.
- Stack a change that depends on another on top of it, and ship the stack bottom first.
