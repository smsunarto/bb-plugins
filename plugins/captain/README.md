# Captain

A Captain is a long-lived bb thread that runs other threads for you. You hand it work in plain words; it briefs crew threads, checks what they report, and tells you only what needs you.

A thread can be a Captain, with its own rules, Drive and repos, and it runs crew on Tasks: dispatch, verdicts, tells, asks and status (build steps 2 to 4 of the Captain spec). A background check wakes a Captain once per crew thread that stays stalled for 15 minutes and retries undelivered answers.

Each role starts crew on a model ladder set in Captain settings (Crew models): ordered provider, model and reasoning rungs, Codex after the role's own preset by default. Dispatch takes the first rung that can start now. A Claude Code or Codex rung needs a ready Account Pooler account for that model family, read from the pool's `status.get`. Every rung is also checked against bb's server-wide provider catalog (`providers.catalog()`, even when the spawn machine is unknown) and the machine its thread spawns on (the preset's machine, else the repo's connected default source, as Tasks picks it): a rung is skipped when its provider is disabled in Settings → Providers (or its plugin is disabled), missing or unavailable in `providers.list`, lacks the role preset's permission mode (ACP agents take `full` and `accept-edits`, not `auto`), or reports `unauthenticated`, `expired`, `not_installed` or `unsupported_version` in `system.providerStates` on that machine (generic-dialect ACP agents such as `acp-antigravity` report `ready` whenever installed and do not expose sign-in state). Captain keeps its rung presets on the role preset's permission mode. A known machine that is not connected, or a repo with no connected checkout, refuses the rung, as Tasks would. Only candidate rungs are read: after the failed one in the fallback, and only the forced one under `--rung`. Each machine, project, catalog, provider list and candidate `(host, provider)` readiness probe is read once per dispatch or background pass, with bounded deadlines (10 seconds for a readiness probe during dispatch; during fallback passes, 3 seconds per probe and a 12-second total check budget so slow probes leave headroom inside the 20-second pass deadline). A machine Captain cannot tell skips only disabled providers. A readiness probe error, timeout or `unknown` status fails open so neither dispatch nor fallback stalls; an unread machine, project or provider list still starts under dispatch and waits for the next pass under fallback. A forced `--rung` skips the pool but not bb's check. `bb captain tell` checks the provider catalog too and refuses with a dispatch fix when a target thread's provider was disabled instead of hitting bb's bare HTTP 409. A crew thread that fails on a rate limit bb will not retry, before it reports, is restarted on the next eligible rung and archived, and the Captain gets one wake line. An ACP agent's error reaches bb as text with no classification, so its quota and rate-limit wording (`RESOURCE_EXHAUSTED`, `exhausted your quota`, `rate limit`, `429`) counts; an Antigravity (`agy`) turn that ends on agy's quota notice (`⚠ Individual quota reached.`) records no error and leaves the thread idle, so fallback reads that turn's last message and treats it as a rate limit too. After the last rung the wake says Blocked; an idle thread kept that way shows as `failed` until it runs again. Each rung runs through a Tasks preset Captain owns, such as `Captain Review · 2`, copied from the shared `Review` preset; Captain never changes the shared presets other dispatches use. The Needs you banner arrives in a later step.

```sh
bb captain new --name Plugins --repo bb-plugins [--repo rampage] [--prompt-file purpose.md]
bb captain repo add rampage [--tasks RAMP]
bb captain repo remove RAMP
bb captain migrate --captain Plugins [--dry-run]   # move a Captain from the shared Captains project to its own
bb captain drive read CREW.md
bb captain drive write NOTES.md --file ./notes.md
bb captain icon Star                 # or --clear, or no argument to show it
bb captain archive

bb captain create --project PLUG --title "Fix the thing" --description-file brief.md [--status todo] [--priority low]
bb captain claim PLUG-9 PLUG-10
bb captain release PLUG-9
bb captain dispatch PLUG-14 PLUG-15 --role Implement [--base-branch <ref>] [--rung <n>] [--again] [--dry-run]
bb captain dispatch PLUG-14 --role Review
bb captain dispatch PLUG-9 --role Implement --thread thr_abc
bb captain verdict PLUG-14 review passed --head <sha> [--ship]
bb captain verdict PLUG-14 review skipped --reason "Docs only"
bb captain tell PLUG-14 --role Implement --message-file findings.md
bb captain tell --all --rule --message "Never push to main."
bb captain tell --stalled --message-file nudge.md
bb captain ask "Pick the Unity account" --task PLUG-19 --option Studio --option Personal --detail-file why.md
bb captain ask --kind plan "Approve the plan for plan asks" --task PLUG-19 --plan-file plan.md
bb captain ask "Set up the Convex project and deploy key" --kind access --task PLUG-21 --detail-file why.md --steps-file steps.json
bb captain ask resolve a7 --answer Studio
bb captain ask resolve a8 --answer "Request changes" --feedback "Split the store change out"
bb captain ask show a7
bb captain status [--since <cursor>] [--all]
```

The Overview's Tasks list shows only the Captain's own open tasks: ones it created with `create` (in one of its repos), dispatched crew on once the thread started, or claimed with `claim`; `release` drops a mistaken claim. Crew the background check adopts as children count as dispatched. Tasks records no creator, so Captain keeps that record in its `task_owners` table. Tasks from before the record are placed once, from the first start: by crew threads in `crew_roles`, by a brief's `You are a crew thread for the <name> Captain.` header, by a Tasks system line written from the Captain's thread, by a follow-up's `from <key>`, and last by a comment from the Captain's own thread. Crew and brief owners are written before any comment is read. A run that fails or cannot read a project is retried after 30 seconds, doubling to 10 minutes; until it finishes, the Tasks section says older tasks may be missing. A task none of these place belongs to nobody until a Captain claims or dispatches it.

An ask's options are button labels, ≤12 columns each (wide characters count 2), with no ⭐/markers; the reasoning goes in `--detail-file`.

A plan ask (`--kind plan`) asks the user to approve a plan before work starts. Its plan is Markdown read from `--plan-file` (at most 64 KB, not empty), in place of `--detail`; it takes no `--option`, since its answers are always **Approve**, **Request changes** and **Hold**. The banner shows the plan clamped, with Read plan to open it, and the three buttons (keys 1 to 3; Enter never approves). Request changes opens a box for what should change: Ctrl- or ⌘-Enter sends, Escape cancels, and empty feedback is refused. The answer and its feedback are stored together and sent to the Captain as:

```
[captain] a8 answered "Request changes" · PLUG-19 Approve the plan for plan asks

Feedback:
Split the store change out
```

Approve and Hold arrive as the ordinary one-line answer. An older decision ask whose text starts `Approve the plan` or `Review the plan` still shows its detail as a plan, with its own options.

When a crew thread waits in bb's plan mode, its row shows that plan inline (from the interaction's `subject.plan`) with **Review in thread**, which opens the thread's own plan form. The user answers there; Captain never answers it.

### Guided steps

A manual task of two or more steps goes in as `--steps-file` on an access ask. The banner shows one step at a time: "Step 2 of 4", a progress bar, the step's title and Markdown body, its one control, and Back / Next. Next unlocks once the step is done. Progress is saved on the server, so a reload or another device resumes at the same step. The last step's Finish answers the ask with one line, such as `Finished 4 steps: 1 done · 2 done · 3 chose EU · 4 CONVEX_DEPLOY_KEY sent`. Every outcome is in the answer whole: the step caps keep the longest one under the answer limit, one-line surfaces preview it, and `bb captain ask show` prints it in full and lists each step's outcome. Nothing else answers an open steps ask: `bb captain ask resolve` and the answer box refuse it and list the steps not done.

`--steps-file` takes a path on the calling machine, or `drive:<path>` for a file in the Captain's Drive, such as `drive:crew/BBP-12-steps.json`.

```json
{
  "steps": [
    {
      "title": "Sign in to the Convex dashboard",
      "body": "Use the **team** account.",
      "action": { "kind": "link", "url": "https://dashboard.convex.dev", "label": "Open dashboard" }
    },
    { "title": "Create a project named game-studio", "action": { "kind": "confirm" } },
    { "title": "Pick the region", "action": { "kind": "choice", "options": ["EU", "US"] } },
    {
      "title": "Paste the deploy key",
      "action": { "kind": "secret", "name": "CONVEX_DEPLOY_KEY", "env": ".env.local" }
    }
  ]
}
```

- 1 to 12 steps. A title is one line of ≤80 characters; a body is Markdown of ≤2000.
- `link`: an `https:` URL (nothing else, loopback included, and no spaces), an optional `label` and `bbBrowser`. The steps file and the button check it the same way. The step unlocks once the page observably opened; when `window.open` returns nothing (a blocked pop-up) or the page opens through bb's own route (`bbBrowser`), which cannot confirm it, the step says so, offers the page as a plain link and waits for Done. Already done also unlocks it.
- `confirm`: a Done button, with an optional `label`.
- `choice`: 2 to 4 options, each one line of ≤32 characters with no `"`; the pick is recorded.
- `secret`: a variable `name` and the dotenv file `env` it goes to. The step fills the one `bb secret request <name> --write-env <env>` bound to it.
  - Binding: run the request in the background from the checkout root of the Captain or the task's crew thread, then `bb captain ask bind aN --step N` from that thread (the Captain binds a crew's with `--thread <crew>`). The server checks the request is pending (or already submitted through bb's own form, which binds it as `sent`; pass `--interaction <id>`, which a plain bind names when it finds no pending request), in the Captain's or the task's crew thread, for that one variable alone, and writes the file `env` resolves to in that checkout; no step of any ask, now or before, may hold it. The binding is stored on the ask with the request's host and absolute dotenv path, and never changes; the box shows that destination ("Goes to Dev PC · /home/…/.env.local") and bind prints it. Nothing binds on its own: an unbound step says it is waiting for the request.
  - Status: the crew read reads each bound request by its id, within its deadline. Pending shows the masked box; not read yet shows the same box disabled with "Checking…" and Retry, and rechecks after 2, 5, 15 and 30 s; submitted (through the box or bb's own form) records `sent`; cancelled or gone records the binding cancelled, and a new bind replaces it.
  - Hand-off: the box hands the value straight to the bound request through bb's `threads.interactions.respond`, and keeps the box disabled with "Checking…" until the server reads it submitted; focus then moves to Next or Finish. The box is keyed by the bound request, so a new binding starts empty. The secrets plugin writes the file after: whoever ran the request checks that command's exit status and summary before using the variable.
  - The value never reaches Captain's RPCs, database, answers or task comments. The bound request's banner row is folded into the step while the ask shows, and comes back when the ask is snoozed.
- A steps ask takes no `--option`, `--url` or `--browser-session`; its steps carry the buttons.
- A plain ask whose detail lists numbered steps gets a `tip:` to use `--steps-file`; prose is never turned into steps.

Long text goes through a file on the calling machine (`--message-file`, `--detail-file`). The stdin flags (`--message-stdin`, `--detail-stdin`) take one line only, as every bb plugin CLI stdin flag does.

Run `bb captain --help` for every option. Every command takes `--json`.

## Dismiss

Every banner item has a Dismiss button beside Remind me later. What it does depends on the item:

- **An ask** (decision, ship, access, improve, plan or guided steps) closes as dismissed: "not now", never an answer. It is stored as the `Dismissed` answer by `user` with its own `dismissedAt`, so a typed answer of the same word stays an ordinary answer. `ask show` reports it as `dismissed`. A dismissed ship ask is never Ship approval, and no later answer is taken on it.
- **A crew row** (a crew thread's pending approval, question, form, secret or sudo request) is only hidden. Captain never answers, denies or cancels the interaction; the crew thread's own form still works. The dismissal is keyed to the interaction's id: it holds while that interaction stays pending, however its request changes, and a new interaction shows as usual.
- **A health row** is hidden by its key, which already names its condition. An answer that never reached the Captain can be dismissed only while its row shows, after the last retry failed.
- **A note** is taken off the banner, as before.

Undo lives in the banner. A Dismiss hides the item at once and shows `Dismissed · <item> · Undo` for 5 seconds; each dismissed item keeps its own 5 seconds, and Undo brings back every one still inside them. Nothing reaches the server until an item's 5 seconds pass; then the banner sends its Dismiss once. The 5 seconds keep running when you switch threads or pages: coming back inside them still offers Undo, and coming back later finds the item gone. Only closing or reloading the app drops a Dismiss not yet sent, and the item shows again. Once sent, a Dismiss is final.

Sent, a dismissed ask is recorded and its Captain gets one wake line at once:

```
[captain] a7 dismissed · BBP-12 Pick the cache backend
```

A failed send keeps the Dismiss; the background check retries the wake as it does any answer. A send still in flight keeps its claim however long it takes, so the wake never goes out twice. A dismissed ship ask stays dismissed through a later verdict or the task's close. When the Captain opens the same ask again, the output notes that the user dismissed it.

Only the user can dismiss, and only on a running Captain. The server refuses a Dismiss for an ask already answered, a row not on the calling Captain's banner, or a crew row whose interaction is no longer pending; a refused Dismiss writes nothing. The banner then shows the item again (or leaves it gone if it was answered) and names each refused item with its reason, one line per reason.

## Who may act for a Captain

- A call from the user's terminal, with no thread, names its Captain with `--captain`.
- A thread-bound call acts only for its own Captain. A Captain thread acts for itself, and `--captain` may name only that same Captain.
- A crew thread is the child of a Captain in bb. Crew may run `drive read`, `drive write` and `ask show`, and nothing else that acts for a Captain.
- Other threads, neither a Captain nor its crew, are refused by every command that acts for a Captain, `drive read` and `drive write` included. They may still run `ask show` and `bb captain new`. Crew may not run `new`, nor may any thread ever dispatched as crew.
- `ask resolve` takes the user's terminal, the banner, or the ask's own Captain thread. The Captain may answer its own decision, access or improve asks, and may rerun any answer to retry its send. Only the user gives a ship or plan ask its first answer.
- Each ask records who answered it, `user` or `captain`, and each ship ask records its full 40-hex `head`, review `verdict`, and classified `shipPath` (`pr` or `direct`); `ask show` prints them. A superseded ship ask reads `captain`; asks answered before this was kept read `unknown`. `captain-ship` ships only on a Ship (or legacy pre-rename approval) whose record says `user` and whose `head` is the full 40-hex reviewed head.
- A review verdict supersedes the task's open ship asks from every Captain, not only the one recording it. Another Captain whose ask closes is sent its `Superseded` answer, as a resolved ask is.
- Crew read the whole Drive and write only under `crew/`. `CAPTAIN.md`, `CREW.md`, `NOTES.md`, `skills/` and every other path are the Captain's. The check uses the real path, so a symlink cannot point a crew write elsewhere.

### Limits

These checks stop cooperative clients' mistakes, not a hostile caller. bb gives a plugin no authenticated caller:

- The calling thread is request metadata the CLI reports. A call that drops `BB_THREAD_ID` reads as the user's terminal.
- An RPC handler sees only `client` or `plugin`, and the bb app, the `bb` CLI and every agent shell are all `client`. These RPC methods act for any client: `resolveAsk`, `dismiss`, `setLadder`, `defer`, `markSeen`, `adopt`, `newCaptain`, `setIcon`, `routineAction` and `saveRoutine`. Any agent can reach them with `bb plugin rpc call captain <method>`.
- So an ask's `answeredBy` of `user` means the answer did not come from the CLI in a thread: the banner, the user's terminal, or any client that calls `resolveAsk`. It does not prove the user clicked.
- `ask bind` trusts the same thread context: the request it binds is the calling thread's, or the `--thread` the Captain names. A call that claims another thread could bind that thread's request; the secret step shows the bound request's host and full dotenv path beside the box, so the user sees a wrong destination before typing.
- The `crew/` limit binds only `drive write`. Since bb 0.51.0 (#7994), bb's sandbox lets a workspace-write agent session write only its workspace and its own thread storage, so sandboxed crew cannot write the Drive by path. A process bb does not sandbox, such as a full-access session or the user's terminal, still can.

## Routines

A routine is a message a Captain gets on a schedule, like a Grok Bot routine: the Captain does its instruction under its usual rules and reports in its own thread. Each one is a script automation in bb's built-in Automations plugin, in the Captain's own project (a Captain started before BBP-292 keeps them in the shared Captains project until `migrate` moves it), named `Captain <name> · <routine>`; Captain keeps no timer of its own.

```sh
bb captain routine add --name "Stalled crew sweep" --cron "0 9 * * 1-5" [--timezone <iana>] --prompt-file sweep.md [--paused]
bb captain routine add --name "Check the deploy" --in 2h --prompt-file check.md   # or --at <iso>
bb captain routine list
bb captain routine show <id-or-name> [--runs]
bb captain routine update <id-or-name> [--name …] [--cron …] [--timezone …] [--in …] [--at …] [--prompt-file …]
bb captain routine pause|resume|remove <id-or-name>
bb captain routine run <id-or-name>      # a test run, now
```

- `add` and `update` print the schedule in words and the next run. A new routine waits for its next time. A new `--in` or `--at` arms a one-shot that already ran; a paused one stays paused. `--timezone` defaults to the bb server's.
- Limits: 20 routines per Captain, names unique per Captain, instructions up to 4000 characters, a cron at most every 15 minutes.
- A run sends the Captain `[captain] routine <id> "<name>" · scheduled` (or `· test`) and the text of `instructions/routine.md`, with `queue-if-active`: it waits behind a running turn instead of steering into it. While that message is still queued, or the queue cannot be read, the next run is skipped. Each run is recorded as `sent`, `queued`, `skipped` or `failed`, 20 per routine.
- Only a Captain's own thread, for its own routines, or the user's terminal with `--captain` manages routines; crew and other threads are refused. This guards against mistakes by cooperative clients, not a hostile one: the calling thread is request metadata the CLI reports, not an authenticated identity. The Captain sets one only when the user asks in its thread, following the `captain-routines` skill.
- Archiving a Captain pauses its routines; deleting it removes them. A `routines` maintenance service, apart from the crew check, schedules again a routine whose automation is gone, deletes a Captain automation no routine owns (only one running exactly Captain's script), and retries any Automations call that failed.
- The Captain's Overview tab gains a Routines section in a later step.

## What `new` sets up

- A Claude Code thread on the bb server's machine, pinned, carrying `pluginMetadata { captain: { name } }`, in the Captain's own bb project, **`<name> Captain`**. Its main folder, the thread's working folder, is `~/Captains/<slug>`: the name in lowercase with other characters as `-`, then `-2`, `-3`… when any bb project already uses that folder or the folder holds files. One `new` or `migrate` at a time picks a folder, so two Captains named alike never share a project.
- That project's extra folders (bb 0.51+ project folders): the Drive, and each repo's checkout on the bb server's machine. bb gives every turn read and write access to them and lists them in the thread's instructions; there is no read-only folder. Folders go on the project's source on that machine, whichever source is the default. A repo with no checkout on that machine is linked with a warning and no folder. `repo add` adds a repo's folder, also for a repo already linked, and records its path and source; when the checkout moves, the next sync removes the old folder before recording the new one. `repo remove` removes the recorded folder first and refuses, keeping the repo, until bb confirms it. A source at bb's folder limit (64) gets a warning and no folder. On bb without project folders, `new` warns and starts the Captain anyway.
- Empty `CAPTAIN.md`, `CREW.md` and `NOTES.md` in its thread storage, the Drive. They are created only when missing, so a rerun never overwrites them.
- A linked Tasks project for each repo, linking the one already linked to that bb project or creating one.
- Its push level set to `input-only` through Push notifications.
- `audience: "person"` in Generative UI's metadata (`genui`), so the Captain gets GenUI's instructions and `check_ui`. It is written before the first message is sent: the thread spawns with that message held, then it is sent. Plugin start re-marks every live Captain. Crew threads are never marked.
- The Implement and Review presets in Tasks, when missing.

Rerunning `new` with a live Captain's name converges that Captain instead of starting a second one, folders included. It keeps the Captain's project: a bb thread cannot move between projects.

Crew still start in each repo's own bb project, with its worktrees, scripts and agent instructions; the Captain's project holds no crew. Claude Code keys its memory by working folder, so each Captain has its own `~/.claude/projects/-…-Captains-<slug>/`. Archiving a Captain leaves its project; delete it in bb when no longer wanted.

## Moving a Captain into its own project

Captains started before BBP-292 live in one shared **Captains** project (`~/Captains`) and get no folders. `bb captain migrate --captain <thread-id-or-name>` recreates one in a single fenced run, from the user's terminal or another thread, never crew:

1. **Claim.** Takes the Captain's migration claim in `data.db`. A second run, at the same time or later, is refused while the first holds it. The claim raises the **write fence**: bb refuses turns to the old Captain, holds turns to its crew and to the new thread (re-asking each minute), and Captain refuses `drive write`, routine changes and `repo add`/`remove` for it. A claim whose run stopped fences nothing.
2. **Preconditions.** Refuses unless the old Captain and every live crew thread under it are idle.
3. **Fence.** Records which old routine automations are on, then turns them off, and records the routines' revisions. An automation changed outside Captain is left as it is, on or off, and its routine gets a new one after the move.
4. **Build.** Creates `<name> Captain` and spawns the new thread, recording both on the claim at once. bb's spawn always queues a first message; migrate deletes it and confirms bb no longer lists it, or rolls back.
5. **Drive.** Copies the old Drive (following a link at its root; a root that is there but unreadable refuses) into the new thread's empty storage, with async I/O, 16 files at a time, keeping each file's mtime. After a failed read every worker is awaited before anything is cleaned up.
6. **Routines.** Copies each fenced routine into the new project, disabled, from its current definition. A spent one-shot keeps its routine with no automation, and the run prints a note.
7. **Recheck.** Rolls back if the old Captain or a crew thread ran a turn (a user's Send-now skips the hold), then re-copies what the old Drive changed until a pass finds nothing.
8. **Commit.** Moves every row the Captain owns in `data.db` to the new thread in one transaction: repos, crew roles, asks, notes, task owners, crew rules, fallbacks, issue bindings, crew reports, adoptions, routines and its icon. The old row is archived with `migrated_to` set. It refuses if the routines' revisions changed.
9. **Hand-off**, each step checkpointed on the claim: `registry`; `drive`, which carries any old Drive write that landed after the last pass; `setup` (Drive files, folders, push level, GenUI mark, icon; a failed bb call stops here, a lasting condition is a warning); `crew` (restamp and re-parent); `first-message`; `routines-on`, once that message has left bb's queue, one routine at a time; `old-routines` (each old automation still exactly Captain's is deleted); `archive-old`.

A failure before the commit rolls back only what the run recorded making: its routine copies, its thread (by id), its Drive copy, and its project when no other thread lives in it (otherwise the project is kept and named `(abandoned migration)`). It then turns the old automations that were on back on and prints each step it undid. The claim is released only when all of that is confirmed; otherwise it stays `rollback-failed` with those ids, and a rerun finishes the cleanup before it starts again. A run that stopped with the plugin server is undone the same way by the next run.

After the commit a failed hand-off step is printed by name and kept on the claim; rerunning the command, by the old or the new Captain's id or name, resumes at that step, so a change made since (a routine paused) stays. The first message is the migrated prompt; a rerun after a lost answer takes Captain's own queued row with that text as sent, else sends again. The old conversation does not carry over; the first message tells the new Captain to read its Drive and `bb captain status`. `--dry-run` prints the project, the Drive's size, the rows per table, the routines with their state and the crew it would move, and changes nothing.

Not closed without bb core: a process outside bb's turns (an editor, a shell) writing the old Drive after the hand-off's `drive` step; and a thread created in the run's project between rollback's check and its project delete.

Crew that still name the old Captain, by bb parent or crew stamp, reach the new one: Captain follows `migrated_to` for their reports, asks and instructions.

## Sidebar icon

The thread is titled with the Captain's name alone; its sidebar icon marks it as a Captain. A Captain shows the declared `captain/captain` glyph until it gets its own icon: a name from bb's built-in icon set (Hugeicons-style names such as `Star`, `Target` or `Brain`), or a picture. Set a name with `bb captain icon` or in Captain settings (Captain icons); set a picture only in settings. `--clear`, or Use default, goes back to the glyph. It is stored in `data.db`, so it survives a reload and a restart; archiving a Captain deletes it.

- **Names:** bb gives plugins no list of its icons. Settings draws the typed name and refuses one bb has no icon for ("Unknown icon"). The CLI stores a name unchecked and says so; a name bb lacks draws the default glyph.
- **Pictures:** settings decodes the upload in the browser (PNG, JPEG, GIF, WebP or SVG), crops it to its centre square and re-encodes it as a PNG of at most 96x96 px and 16 KB, stepping down to 80, 64, 48 or 32 px when a detailed picture is too big. An SVG is first sized from its viewBox, so the whole drawing is kept. `setIcon` stores only such a PNG: it checks the signature, a header of at most 96x96 and the closing IEND chunk, and refuses anything else. The CLI sets names only and refuses a value that looks like a file.
- **Bad rows:** a stored icon that fails the contract reads as the default glyph, never a failed read.

gtd-sidebar reads it through the keyed `icons` RPC, one batched read over the rows the Captain plugin started. Every key gets an entry, null for a thread that is not a live Captain (an archived one), so that row keeps its globe. A row holds an empty lead while the read loads, and every row keeps its globe while Captain is disabled or the read fails.

Captains started before this were titled "<name> Captain". On plugin start each one still titled exactly that is renamed to its name, once; a title the user changed is left alone.

## Instructions

`configure` gives each thread its text from `instructions/`, which Agent Instructions → Plugin prompts can edit:

| Thread                                               | Gets                                                                                                                                              |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| A Captain, by its metadata                           | `captain.md`, its Drive's skills index and `CAPTAIN.md`; the `captain-brief`, `captain-review-loop`, `captain-routines` and `captain-ship` skills |
| A child of a Captain                                 | `crew.md`, its role's contract, the Drive's `CREW.md` and `repos/<KEY>.md`; Review also gets the `captain-review-lenses` skill                    |
| A Ship or Dream thread, by `pluginMetadata { role }` | `crew.md` and `CREW.md`                                                                                                                           |
| Anything else                                        | Nothing                                                                                                                                           |

The output stays within bb's 32,768-character limit. Only Drive text is ever cut, and the cut ends with a marker.

In a project with several repos, crew list them with `bb environment repos "$BB_ENVIRONMENT_ID" --json` and isolate work in any repo besides the main one as their global agent instructions say (a GitButler workspace or a linked worktree). Implement reports the branch, PR and head of each repo it changed, and Review checks every one. Dispatch and shipping are unchanged: Captain gives crew a worktree of the main repo and ships one GitHub repo per Tasks project.

## Requirements

- The Tasks plugin (`scott-tasks`) enabled. `new` and `repo add` refuse while it does not answer.
- Push notifications, optional: without it `new` warns and continues.
- bb's built-in Automations plugin, for routines. `routine add` refuses while it does not answer.
