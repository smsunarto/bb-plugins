# Captain

Run `switch-model` from your terminal when the Captain is idle and its queue is empty. All crew must be idle or archived with no queued work or pending reports. Enabled routines pause during the move. Missed runs are not replayed. Preview with `--dry-run`. The successor starts from the copied Drive and `bb captain status --all`. The previous conversation stays in the archived thread. If interrupted, repeat the same command to finish, or run `bb captain switch-model --captain <source-id> --abort` to restore the original Captain and archive the unfinished successor. Aborting preserves the original Drive. Any later edits in the successor stay with its archived thread. If abort itself is interrupted, repeat `--abort`.

A Captain is a long-lived bb thread that runs other threads for you. You hand it work in plain words; it briefs crew threads, checks what they report, and tells you only what needs you.

A thread can be a Captain, with its own rules, Drive and repos, and it runs crew on Linear issues, its tasks: dispatch, verdicts, tells, asks and status (build steps 2 to 4 of the Captain spec). A background check wakes a Captain once per crew thread that stays stalled for 15 minutes and retries undelivered answers.

Each role starts crew on a model ladder set in Captain settings (Crew models): ordered provider, model and reasoning rungs, Codex second by default. A rung bb no longer lists stays as saved, and its row says so, until you replace it. Dispatch takes the first rung that can start now. A Claude Code or Codex rung needs a ready Account Pooler account for that model family, read from the pool's `status.get`. Every rung is also checked against bb's server-wide provider catalog (`providers.catalog()`, even when the spawn machine is unknown) and the machine its thread spawns on (the role's machine, else the repo's connected default source): a rung is skipped when its provider is disabled in Settings → Providers (or its plugin is disabled), missing or unavailable in `providers.list`, lacks the role's permission mode (ACP agents take `full` and `accept-edits`, not `auto`), or reports `unauthenticated`, `expired`, `not_installed` or `unsupported_version` in `system.providerStates` on that machine (generic-dialect ACP agents such as `acp-antigravity` report `ready` whenever installed and do not expose sign-in state). A role's permission mode, environment, machine, base branch and extra instructions are the same on every rung; `bb captain role show` prints them and `bb captain role set` changes them. A known machine that is not connected, or a repo with no connected checkout, refuses the rung. Only candidate rungs are read: after the failed one in the fallback, and only the forced one under `--rung`. Each machine, project, catalog, provider list and candidate `(host, provider)` readiness probe is read once per dispatch or background pass, with bounded deadlines (10 seconds for a readiness probe during dispatch; during fallback passes, 3 seconds per probe and a 12-second total check budget so slow probes leave headroom inside the 20-second pass deadline). A machine Captain cannot tell skips only disabled providers. A readiness probe error, timeout or `unknown` status fails open so neither dispatch nor fallback stalls; an unread machine, project or provider list still starts under dispatch and waits for the next pass under fallback. A forced `--rung` skips the pool but not bb's check. `bb captain tell` checks the provider catalog too and refuses with a dispatch fix when a target thread's provider was disabled instead of hitting bb's bare HTTP 409. A crew thread that fails on a rate limit bb will not retry, before it reports, is restarted on the next eligible rung and archived, and the Captain gets one wake line. An ACP agent's error reaches bb as text with no classification, so its quota and rate-limit wording (`RESOURCE_EXHAUSTED`, `exhausted your quota`, `rate limit`, `429`) counts; an Antigravity (`agy`) turn that ends on agy's quota notice (`⚠ Individual quota reached.`) records no error and leaves the thread idle, so fallback reads that turn's last message and treats it as a rate limit too. After the last rung the wake says Blocked; an idle thread kept that way shows as `failed` until it runs again. The Needs you banner arrives in a later step.

```sh
bb captain new --name Plugins --repo bb-plugins [--repo rampage] [--prompt-file purpose.md]
bb captain switch-model --captain Plugins --provider codex --model gpt-6.3-astra --reasoning medium [--dry-run]
bb captain switch-model --captain Plugins --shared-project [--dry-run]   # out of a project of its own, same model
bb captain repo add rampage [--team RAMP | --unbound]
bb captain repo bind rampage --team RAMP
bb captain repo remove rampage
bb captain drive read CREW.md
bb captain drive write NOTES.md --file ./notes.md
bb captain drive purge [--delete]   # in the Captain thread only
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
bb captain tell PLUG-14 --continue [--message-file next.md]
bb captain ask "Pick the Unity account" --task PLUG-19 --option Studio --option Personal --detail-file why.md
bb captain ask --kind plan "Approve the plan for plan asks" --task PLUG-19 --plan-file plan.md
bb captain ask "Set up the Convex project and deploy key" --kind access --task PLUG-21 --detail-file why.md --steps-file steps.json
bb captain ask resolve a7 --answer Studio
bb captain ask resolve a8 --answer "Request changes" --feedback "Split the store change out"
bb captain ask show a7
bb captain status [--since <cursor>] [--all]
```

**When Linear or bb stumbles during a dispatch**, the thread is named and nothing has to be done by hand:

- `started` or `exists` with `pending` text: the thread runs, and Linear has not confirmed its link or the task's status. Captain finishes both, also after a reload.
- `starting`: bb has not said whether it started the thread. `bb captain status` lists it, and Captain takes it in when it runs. If bb refuses it, or 10 minutes pass, the Captain is woken once. Until then `switch-model` waits.
- `failed`: no thread was started. Only then is a rerun needed, though a rerun is safe in every case.
- `--json` has the same in `state`, `thread`, `pending` (`thread`, `link`, `status`) and `pendingReason`; the exit code is 0 while something is only pending.
- `bb captain report` prints `kept` when Linear does not take the comment. Captain posts it later and wakes the Captain then, once; in a long outage the thread can read as stalled before that. A report with attachments is refused instead, because the files go to Linear first.
- The background check leaves crew the user stopped alone, and a task the user has moved on keeps its status.

The Overview's Tasks list shows only the Captain's own open tasks: ones it created with `create` (in one of its repos), dispatched crew on once the thread started, or claimed with `claim`; `release` drops a mistaken claim. Crew the background check adopts as children count as dispatched. Linear does not say which Captain made an issue, so Captain keeps that record in its `task_owners` table. A task with no owner belongs to nobody until a Captain claims or dispatches it.

The list is grouped by who acts next: Working, With the Captain, Ready to ship, Stopped, Not started, and Parked follow-ups (low priority and not started, folded until opened). A task that Needs you names is listed only there. Each group folds, and stays that way per Captain in that browser. Hover a row for the first line of its task's latest report. A row says what its task waits for in the Running tab's words, unless its group's name already does. Anywhere on it opens its crew thread beside the Captain, as in the Running tab and the header's crew menu; a task with no crew thread opens in Linear instead.

## Files in the Drive

A Drive has one folder for working files, `tmp/`. The Captain puts briefs, findings, ship texts, images, scratch and logs in `tmp/<task>/`, or in `tmp/` itself when there is no task. The plugin empties `tmp/`, and `crew/`, where crew write, once a day by itself. It uses no agent and sends no message.

- **What goes:** a file or link that has not changed for 3 days, and a folder left empty, unless the folder is less than 3 days old. `tmp/` and `crew/` themselves stay.
- **What stays:** anything whose path holds the key of an open task (`BBP-261`, `bbp261`; `BBP-26` does not keep `BBP-261`), until the task is done or canceled. Open tasks are those of the Captain's Linear teams, and any task it owns that Linear does not say is closed. For an open task the Captain does not own, only its current key keeps files, so a rename in Linear ends that for the old key. Nothing else keeps a file: move out what must stay.
- **When a file changed** is the later of its content's date and the date of its entry on disk, so a file unpacked or copied into `tmp/` with an old date still has 3 days. A folder moved in as a whole keeps the dates of its files. A change of permissions counts as a change.
- **Outside the two folders nothing is ever deleted**, however old. Links are never followed: a link goes as a link, also when `tmp/` or `crew/` is one, and what it leads to stays. Another disk mounted into `tmp/` or `crew/` is left alone, but a folder of the same disk mounted there counts as part of it, and its files go by the same rule.
- **It deletes nothing** while the open tasks cannot be read, during maintenance, or while the Captain is moved or archived. The daily run tries again after an hour. A run that was cut off is finished by the next one.
- **The first daily purge** of a Drive comes 3 days after this version of Captain first sees it. If the server's clock was wrong then, it can come sooner.
- **A file or folder moved out while a purge runs** is left alone: each one is looked at again right before it is deleted. Only a file being deleted at that very moment can still go.

**If a Drive had a `tmp/` before this version,** it is treated the same. Move out what you want to keep within those 3 days, or put it in a folder named after an open task. Files in the older `briefs/`, `findings/` and `archive/` stay and can be read as before; the daily Drive sweep asks the Captain to look through them and delete there what nothing needs. It keeps a backup unless the Captain made it and what it backs up is safe, and reports a kept backup or anything over 100 MB once.

`bb captain drive purge` shows what would go now, by folder, and changes nothing. With `--delete` it deletes it at once. It also lists each top-level folder outside `tmp/` and `crew/`, and under `.` the loose files, with files, size and newest change. Only the Captain thread itself can run it, on its own Drive; from a crew thread, another thread or a terminal it is refused. A list longer than 20 folders ends in one row for the rest; `--json` has every folder outside the two.

## Crew the user stopped

A crew thread whose turn the user stopped reads **Stopped** in Overview, the banner, the crew menu and `bb captain status`, and only the user starts it again: with **Continue** above its message box or on its Overview row, by typing in it, or by asking the Captain, which then runs `bb captain tell <task> --continue`.

- **How it is known:** bb records why each turn was cut off. A thread is stopped while its newest turn event is an interruption by hand (`manual-stop`), so nothing is stored, a server restart changes nothing, and a crash or a restart mid-turn never reads as Stopped. bb does not record who pressed Stop, so `bb thread stop` from an agent counts too.
- **What is held:** the stall wake, `tell` (refused with the reason; `--all` lists what it skipped), rules and instruction changes (they wait for its next message), the rate-limit restart, `dispatch` on the same task and role, and the daily crew sweeps. Behind them, Captain's `message.dispatch` hook lets only a message a person typed start a turn. It refuses another agent's message with the reason, and makes a plugin's, a script's and bb's own wait.
- **A Continue bb has to queue**, while the stop settles or the machine is away, is known by the `[captain] continue ·` that opens Captain's own message, so it still goes through after a restart, lets nobody else in, and is not queued twice.
- **When a thread's events cannot be read**, nothing is started on it until they can: `tell` and `dispatch` wait up to 10 seconds and then say so, and so does `bb captain status`.
- **What goes around it:** bb asks no hook about **Send now** on a queued message or about an edited message.

## The banner

The banner on a Captain's thread is up to three lists, each a tab that exists only while it has something in it:

- **Needs you:** questions, blockers, paused crew and Captain problems. A row opens in place, one at a time, with its text and every way to answer. A lone item opens by itself, but not on a phone. A lone change does only when a reason not to ship it is known as its row is first drawn: a review that comes later leaves the row closed, so that its Ship stays where it is.
- **Running:** the Captain's active tasks, with what each waits for (the table below) beside four bars for Plan, Build, Review and Merge. Anywhere on a row opens its crew thread beside the Captain, and Ctrl- or middle-click opens it as any thread link in bb does; its pull request link opens the pull request. A row with no crew thread is text, or opens its change once it is ready. A task whose ship question is open shows there instead. Tasks whose thread the user stopped come last, marked Stopped and left out of the count.
- **Updates:** answers and results that ask for nothing. Opening one marks it seen.

**On a phone** (a window narrower than 48rem) a list shows its first two rows.

- **All rows:** with more than two, **More** at the end of the line of tabs shows them all, in as much of the screen as the banner may take, and scrolls there. **Less** goes back to two, and closes an open row that is not one of them.
- **What stays:** a Captain keeps all rows or two while you visit other threads and while rows come and go. bb opened again starts with two rows, none of them open.
- **Opening a row:** a tap opens it in place of its row, and the other stays. No question opens by itself, not even a lone one. An open row stays on show, as the second, when others come before it.
- **Room:** where the line is short, Running and Updates give up their counts and then their last letters, and Needs you its count.

Every row reads in one order: its icon and title, its task, how it stands, its button, and in Needs you, last at the edge, an X that dismisses it. From 42rem of banner it is one line; narrower, the task and how it stands go under the title.

In Needs you the button is white and names the next step:

| Button      | On                                                                      | What it does        |
| ----------- | ----------------------------------------------------------------------- | ------------------- |
| **Ship**    | a change                                                                | ships it            |
| **Approve** | a plan                                                                  | approves it         |
| **Review**  | a change with a new commit, or whose pull request is merged or closed   | opens the row       |
| **Answer**  | a question or a suggestion                                              | opens the row       |
| **Start**   | an access request or guided steps; **Resume** once a step is behind you | opens the row       |
| **View**    | a blocker, or a problem with nothing to retry                           | opens the row       |
| **Open**    | paused crew, or a problem in a thread                                   | goes to that thread |
| **Retry**   | a problem that can be tried again                                       | tries it again      |

An opened item has one white button too: the answer the Captain recommends, or on an access request its link.

**While it loads** the banner draws nothing it has not read, and no shimmer.

- **The lists** come up as soon as the questions, the crew and the updates are read. Tasks that come later leave the list on show where it is. While the Linear Agent plugin still loads some, for up to a minute after bb starts, Running shows those it has, and the banner reads the rest again by itself.
- **A change** has its button from the first draw: Ship, or Review where the question itself knows that Ship can lead nowhere. Opened, it also shows its size, its path and its review; the checks and View diff come with the live review, or with the reason it could not be read. The Overview shimmers in their places. None of these moves Ship.

In Running the lit bar and the word say what the task waits for:

| Word              | Bar                                | It waits for                                                                        |
| ----------------- | ---------------------------------- | ----------------------------------------------------------------------------------- |
| **Build**         | Build                              | crew, which is building                                                             |
| **Needs Captain** | the crew's: Build, Review or Merge | the Captain, to check what crew built or what a review reported                     |
| **Review**        | Review                             | the review that is running                                                          |
| **Findings**      | Review                             | the Captain or crew, after a review found something, until a crew reports           |
| **Ready**         | Merge                              | your Ship                                                                           |
| **Merge**         | Merge                              | the Captain, which merges it after your Ship                                        |
| **Updating**      | Merge                              | crew, put on the change again after its review passed, as when its branch conflicts |
| **Needs you**     | the crew's                         | your answer to its crew                                                             |
| **Stopped**       | the crew's                         | you, to continue the crew you stopped                                               |
| **Errored**       | the crew's                         | someone to look at its crew thread, which failed                                    |
| **Idle**          | the crew's                         | crew that went quiet without a report                                               |

A change that crew worked on after its review passed is no longer ready, even with your Ship: it reads **Updating**, then **Needs Captain**, until the Captain records a review of it. Crew whose turn ended counts as at work while its background commands still run, for the half hour `bb captain status` allows them.

With no crew thread it reads **In progress** or **In review**, as its status does.

With several crew threads on a task, the row is about the one that waits for you, else one at work, one you stopped, or the last one told or to report.

An answered row has no button: it waits for nothing. An answer the server refuses comes back, with the reason under the list.

**Approve** and **Ship** answer from the row, as they do in the opened item. Press the row anywhere else to read it first.

- **Every Ship asks the server** (`shipReady`), from the row, the opened question and the Overview. It reads the change again from GitHub and records Ship when the change passes. Otherwise the question stays open with the reason.
- **Ship again ships past a reason you have read.** A press takes along the reason that showed for at least half a second and is in view (`seen`). The server ships if that is still exactly what speaks against the change, be it its checks, its review or a blocker. Any other reason comes back, and is brought into view for you to read. A change with a new commit, or a pull request merged or closed, never ships.
- **While the server looks,** a change known to pass reads **Sending…** at once, as after any answer. On any other, Ship says **Checking…** in the same place and size and takes no second press, and the other answers still count: Request changes sent with its words, Dismiss or Remind me later wins over it. A Ship that is refused leaves an open Request changes box and its words alone, and does not scroll away from it.
- **Whenever Ship did not ship, the question says why:** the server’s answer, or a review read after it. A press that did not reach the server says so until the next one. An answer that was recorded but did not reach the Captain says so too, also when it was the last question.
- **A change is ready** when its live review is in, its review passed, its checks passed on the reviewed commit, and nothing blocks its task. A draft pull request counts; so does a direct ship with no CI. With two or more changes ready, **Ship N ready** ships them all.
- **Any other change** says why to look first ("2 checks failed", "Checks running", "Blocker").
- **Where Ship can lead nowhere** the button is **Review** instead, as soon as the question, its review or a press on Ship says so: Ship covers the reviewed commit alone, so not a change with a new one, nor a pull request already merged or closed. On a row it opens the question, and in the question the change.

**Read plan** opens a plan question's whole text in the side panel, in a Plan tab beside the thread.

## Asks

An ask's options are button labels, ≤12 columns each (wide characters count 2), with no ⭐/markers; the reasoning goes in `--detail-file`. **Remind me later**, **Other…** and **Dismiss** are always there, so an option that repeats one (Later, Not now, Snooze, …) is refused.

Asking again under the title of an open ask opens nothing twice. A rerun that says the same prints `exists`. One with other options, another order, explanation, detail, plan, steps or link closes the open ask and opens a new one with its own id: `a7 open, replaces a1`. A click, Dismiss or Remind me later still sent for the old one is refused, so nobody agrees to words they have not seen. The new one stays put off if the old one was, and keeps the progress of steps that did not change. Nothing is asked if the user answered or dismissed the old one while the command ran. A ship ask is one per head and keeps its text.

### Images in the text

The detail of `ask`, `post` and `verdict --ship --reason` shows Markdown images where they are written. Nothing else adds images or files to an item.

```md
The empty state now names the next step:

![Empty review page](/home/me/shots/empty.png)

Before and after on a phone:

![Before](report:<token>/<id>) ![After](report:<token>/<id>)
```

- **Sources:** an absolute path on the calling machine (`<…>` around one with spaces), or a report's image. `bb captain report show <token>` prints the exact text for each report image. A web address, a missing file, a file that is not an image, one over 10 MiB, or an image inside a sentence, list, quote, table or inline code is refused by name before anything is posted. To show image syntax as text, put it in a fenced code block. At most 12 images fit in one item.
- **Layout:** an image goes on a line of its own and shows up to the width of the text. Images on one line, or on lines in a row, sit side by side where they fit. An image is at most 20rem high, 7rem on a phone and 28rem in the Plan tab, and scrolls with the text where it does not fit. A closed plan ends before its first image and says how many there are. The alt text is the caption and tooltip, and a click opens bb's viewer.
- **Other text** goes to bb's Markdown as written, other images included. A list that an image splits is drawn as two lists.
- **Storage:** Captain keeps its own copy under the plugin's storage, so deleting the original changes nothing. Copies no open item shows are removed after 30 days, or sooner past 256 MB.

A plan ask (`--kind plan`) asks the user to approve a plan before work starts. Its plan is Markdown read from `--plan-file` (at most 64 KB, not empty), in place of `--detail`; it takes no `--option`, since its answers are always **Approve**, **Request changes** and **Hold**. The banner shows the start of the plan, Read plan, and the three buttons (Enter never approves). Request changes opens a box for what should change: Ctrl- or ⌘-Enter sends, Escape cancels, and empty feedback is refused. The answer and its feedback are stored together and sent to the Captain as:

```
[captain] a8 answered "Request changes" · PLUG-19 Approve the plan for plan asks

Feedback:
Split the store change out
```

Approve and Hold arrive as the ordinary one-line answer. An older decision ask whose text starts `Approve the plan` or `Review the plan` still shows its detail as a plan, with its own options, and its row has Approve when that is the first of them.

An opened ship question has **Ship** and **Request changes**, which opens the same box and arrives the same way, also on questions opened before it had the button. It is stored as the answer `Request changes` with its feedback, never counts as Ship, and is refused without feedback. The Captain sends the words to Implement, has the new head reviewed and opens a new ship question. To put the question away without an answer, use Dismiss or Remind me later. Cancel keeps what was typed for the next time the box opens. Ship asks are still stored with the options Ship and Hold, so `ask show` lists those, and Hold is still taken from a terminal: it keeps the change open.

When a crew thread waits in bb's plan mode, its row shows that plan inline (from the interaction's `subject.plan`) with **Review in thread**, which opens the thread's own plan form. The user answers there; Captain never answers it.

### Guided steps

A manual task of two or more steps goes in as `--steps-file` on an access ask. The banner lists every step. The one under way is open, with its Markdown body and its one control. Done and a choice open the next step; an opened link or a sent secret waits for Next, since there may be more to do there. A done step opens again on a click, and no step can be skipped. Progress is saved on the server, so a reload or another device resumes at the same step. Finish shows once every step is done, and answers the ask with one line, such as `Finished 4 steps: 1 done · 2 done · 3 chose EU · 4 CONVEX_DEPLOY_KEY sent`. Every outcome is in the answer whole: the step caps keep the longest one under the answer limit, one-line surfaces preview it, and `bb captain ask show` prints it in full and lists each step's outcome. Nothing else answers an open steps ask: `bb captain ask resolve` and the answer box refuse it and list the steps not done.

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
- `link`: an `https:` URL (nothing else, loopback included, and no spaces), an optional `label` and `bbBrowser`. The steps file and the button check it the same way. The step is done once the page observably opened; when `window.open` returns nothing (a blocked pop-up) or the page opens through bb's own route (`bbBrowser`), which cannot confirm it, the step says so, offers the page as a plain link and waits for Done. Already done also marks it.
- `confirm`: a Done button, with an optional `label`.
- `choice`: 2 to 4 options, each one line of ≤32 characters with no `"`; the pick is recorded.
- `secret`: a variable `name` and the dotenv file `env` it goes to. The step fills the one `bb secret request <name> --write-env <env>` bound to it.
  - Binding: run the request in the background from the checkout root of the Captain or the task's crew thread, then `bb captain ask bind aN --step N` from that thread (the Captain binds a crew's with `--thread <crew>`). The server checks the request is pending (or already submitted through bb's own form, which binds it as `sent`; pass `--interaction <id>`, which a plain bind names when it finds no pending request), in the Captain's or the task's crew thread, for that one variable alone, and writes the file `env` resolves to in that checkout; no step of any ask, now or before, may hold it. The binding is stored on the ask with the request's host and absolute dotenv path, and never changes; the box shows that destination ("CONVEX_DEPLOY_KEY goes to Dev PC · /home/…/.env.local") and bind prints it. Nothing binds on its own: an unbound step says it is waiting for the request.
  - Status: the crew read reads each bound request by its id, within its deadline. Pending shows the masked box; not read yet shows the same box disabled, "Checking the secret request…" and Retry, and rechecks after 2, 5, 15 and 30 s; submitted (through the box or bb's own form) records `sent`; cancelled or gone records the binding cancelled, and a new bind replaces it.
  - Hand-off: the box hands the value straight to the bound request through bb's `threads.interactions.respond`, and keeps the box disabled until the server reads it submitted; focus then moves to Next or Finish. The box is keyed by the bound request, so a new binding starts empty. The secrets plugin writes the file after: whoever ran the request checks that command's exit status and summary before using the variable.
  - The value never reaches Captain's RPCs, database, answers or task comments. The bound request's banner row is folded into the step while the ask shows, and comes back when the ask is snoozed.
- A steps ask takes no `--option`, `--url` or `--browser-session`; its steps carry the buttons.
- Prose in a plain ask's detail is never turned into steps.

Long text goes through a file on the calling machine (`--message-file`, `--detail-file`). The stdin flags (`--message-stdin`, `--detail-stdin`) take one line only, as every bb plugin CLI stdin flag does.

Run `bb captain --help` for every option. Every command takes `--json`.

## A final review round

A final round starts no new fix round without the user: a new head, another base ref, a rewritten base or a conflict needs a decision they answered `Fix & check`, passed as `bb captain round rescope <task> --after-ask <id> --reason "<why>"`. **Request changes** on the task's ship question is such a decision too, for the head it asked about, so the user is not asked a second time. Either answer opens one round. It lasts until something else is saved on the round. Settling a Review report by its token keeps it, when that report was on the task before the question was opened. A finding, a disposition of a finding, a changed reason, check evidence, another Review or a new round needs a fresh answer, and so does settling a report that landed after the question: the user was not asked about it.

- **When only the base moved:** `bb captain round rescope <task> --reason "<why>"` is enough. Captain checks that the head and base ref are the same, that the base only gained commits, and that the head merges into it without conflicts. It refuses when it cannot find out, when Review found a serious regression in the round, and while Review is in the middle of the round. A Review that has reported, stalled or answered `Blocked:` does not hold it back.
- **How it checks:** with `git merge-tree` (Git 2.38 or later), in a temporary repository that fetches commits and trees, and file contents only where the merge needs them, signed in through `gh`. For a `Remote: none` task it borrows the objects of the checkout on the server host. The machine's git config, merge drivers and `GIT_*` variables are left out, so none of them can hide a conflict. A timeout ends git and deletes the repository, and the next check deletes what a killed server left. GitHub's own `mergeable` is not used, because it can describe an older base.
- **What stays:** the round is still final and its check evidence is cleared. Then `bb captain tell <task> --role Review --message recheck` sends it to Review. While no report counts for it, `tell` sends the same round again, even if the base has moved since; `verdict` still checks the live base. If the base moves again after a report, repeat both commands.

In every round, final or not:

- **A Review report names what it judged** on its first line, `Final: N findings at <head> on <base>`, and `verdict` compares both full SHAs with the round. A report about another base, or from before this format, needs a recheck with `tell`, not the user.
- **No finding is passed over.** `rescope`, `tell` and `verdict` read every `Final:` report since the round was last sent to Review, also from a Review that was replaced, and refuse once, naming them all, while a report counts more findings than this round has recorded or reopened under the IDs in its text, or names an ID the round does not know. A finding recorded for one report does not count for another that does not name it. `0 findings` needs nothing. For a report that has no count, that cannot be read any more (its comment is gone or changed), or that gives a recorded finding no ID, the Captain adds the report's token to `dispositions` with what it holds. That always settles the report, and one update can settle several. Whether something serious blocks a final round depends only on the recorded findings.

## Dismiss

Every item in the banner has a **Dismiss** button, quieter than its main answer:

- **Open:** the last button of the row that answers the item or puts it off, after Remind me later. It looks as the buttons beside it do, and stays in view with them while a long text scrolls. Where the row has no room for the word, as beside Ship and Request changes on a phone, it is an X as wide as the clock beside it. An item with nothing else to press has it alone. While you type an answer the box has its own buttons, and Dismiss comes back when it closes.
- **A plan's tab:** beside the title, where the tab covers the banner, as on a phone.
- **A closed row in Needs you:** an X at the edge, always there and clear of the row's button. A row in a banner narrower than 32rem, as on a phone, has none: open it first.
- **A closed row in Updates:** the word, at the end of the row. An update also leaves on its own.

Nothing on a row appears or moves for Dismiss when the pointer comes, so a click or tap anywhere else on a closed row opens it. On a closed row, Space dismisses, approves and ships, and Enter does none of these, so nothing happens to a row just reached by keyboard. An item whose answer is being sent has no Dismiss.

In Needs you, a click meant for something else is dropped on every button that answers or dismisses:

- **The second click of a double click**, on a closed row's button, on Dismiss and on Ship N ready.
- **One made within half a second of the button coming to where it is on the screen**, whatever moved it: another row, a line under the list, the message box, a row that opened, closed or grew, or the list itself coming up. The banner looks at where these buttons stand ten times a second and once more at each click, so this holds for causes nobody listed. Your own scroll of the list holds nothing back, except in the half second after you open a row or press a guided step, when the banner may scroll by itself. What the banner is first drawn with, or shows as you come back to it, takes a click at once, as do the answers of a row you just opened, and one step after another.
- **One made within half a second of a change** in what the row says of the item, or of a refused answer. Ship needs none of this: the server knows what you had read.
- **One on Ship N ready within half a second of its number changing**, by key too: it sends what the button said.

On an opened ship question in the Overview, a change of the lines beside the answers also holds back Dismiss, which is under them. There, nothing in an open question takes a click for half a second after its answer box closes. The answers in a plan's tab wait as long after its box opens or closes. Any other key press counts, and so does any click on an update's Dismiss.

Where a plan's tab stays open after a Dismiss, it reads "Dismissed". A plan closed from another device reads "No longer waiting", since the tab cannot tell how.

What it does depends on the item:

- **An ask** (decision, ship, access, improve, plan or guided steps) closes as dismissed: "not now", never an answer. It is stored as the `Dismissed` answer by `user` with its own `dismissedAt`, so a typed answer of the same word stays an ordinary answer. `ask show` reports it as `dismissed`. A dismissed ship ask is never Ship approval, and no later answer is taken on it.
- **A crew row** (a crew thread's pending approval, question, form, secret or sudo request) is only hidden. Captain never answers, denies or cancels the interaction; the crew thread's own form still works. The dismissal is keyed to the interaction's id: it holds while that interaction stays pending, however its request changes, and a new interaction shows as usual.
- **A health row** is hidden by its key, which already names its condition. An answer that never reached the Captain can be dismissed only while its row shows, after the last retry failed.
- **A note** is taken off the banner.

Dismiss hides the item and sends the request immediately. If the server refuses, the view shows the reason and refreshes the queue so any unresolved item returns.

Sent, a dismissed ask is recorded and its Captain gets one wake line at once:

```
[captain] a7 dismissed · BBP-12 Pick the cache backend
```

A failed send keeps the Dismiss; the background check retries the wake as it does any answer. A send still in flight keeps its claim however long it takes, so the wake never goes out twice. A dismissed ship ask stays dismissed through a later verdict or the task's close. When the Captain opens the same ask again, the output notes that the user dismissed it.

Only the user can dismiss, and only on a running Captain. The server refuses a Dismiss for an ask already answered, a row not on the calling Captain's banner, or a crew row whose interaction is no longer pending; a refused Dismiss writes nothing. The banner then shows the item again (or leaves it gone if it was answered) and names each refused item with its reason, one line per reason.

## Who may act for a Captain

- A call from the user's terminal, with no thread, names its Captain with `--captain`.
- A thread-bound call acts only for its own Captain. A Captain thread acts for itself, and `--captain` may name only that same Captain.
- A crew thread is the child of a Captain in bb. Crew may run `drive read`, `drive write` and `ask show`, and nothing else that acts for a Captain. `drive purge` runs only in the Captain thread, not from a terminal either.
- Other threads, neither a Captain nor its crew, are refused by every command that acts for a Captain, `drive read` and `drive write` included. They may still run `ask show` and `bb captain new`. Crew may not run `new`, nor may any thread ever dispatched as crew.
- `ask resolve` takes the user's terminal, the banner, or the ask's own Captain thread. The Captain may answer its own decision, access or improve asks, and may rerun any answer to retry its send. Only the user gives a ship or plan ask its first answer.
- Each ask records who answered it, `user` or `captain`, and each ship ask records its full 40-hex `head`, review `verdict`, and classified `shipPath` (`pr` or `direct`); `ask show` prints them. A superseded ship ask reads `captain`; asks answered before this was kept read `unknown`. `captain-ship` ships only on a Ship (or legacy pre-rename approval) whose record says `user` and whose `head` is the full 40-hex reviewed head.
- A review verdict supersedes the task's open ship asks from every Captain, not only the one recording it. Another Captain whose ask closes is sent its `Superseded` answer, as a resolved ask is.
- Crew read the whole Drive and write only under `crew/`. `CAPTAIN.md`, `CREW.md`, `NOTES.md`, `skills/` and every other path are the Captain's. The check uses the real path, so a symlink cannot point a crew write elsewhere.

### Limits

These checks stop cooperative clients' mistakes, not a hostile caller. bb gives a plugin no authenticated caller:

- The calling thread is request metadata the CLI reports. A call that drops `BB_THREAD_ID` reads as the user's terminal.
- An RPC handler sees only `client` or `plugin`, and the bb app, the `bb` CLI and every agent shell are all `client`. These RPC methods act for any client: `resolveAsk`, `shipReady`, `continueCrew`, `dismiss`, `setLadder`, `defer`, `adopt`, `newCaptain`, `routineAction` and `saveRoutine`. Any agent can reach them with `bb plugin rpc call captain <method>`.
- So an ask's `answeredBy` of `user` means the answer did not come from the CLI in a thread: the banner, the user's terminal, or any client that calls `resolveAsk` or `shipReady`. It does not prove the user clicked.
- `ask bind` trusts the same thread context: the request it binds is the calling thread's, or the `--thread` the Captain names. A call that claims another thread could bind that thread's request; the secret step shows the bound request's host and full dotenv path beside the box, so the user sees a wrong destination before typing.
- The `crew/` limit binds only `drive write`. Since bb 0.51.0 (#7994), bb's sandbox lets a workspace-write agent session write only its workspace and its own thread storage, so sandboxed crew cannot write the Drive by path. A process bb does not sandbox, such as a full-access session or the user's terminal, still can.

## Routines

A routine is a message a Captain gets on a schedule, like a Grok Bot routine: the Captain does its instruction under its usual rules and reports in its own thread. Each one is a script automation in bb's built-in Automations plugin, in the Captain's home project, named `Captain <name> · <routine>`; Captain keeps no timer of its own.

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
- A run sends the Captain `[captain] routine <id> "<name>" · scheduled` (or `· test`) and the text of `instructions/routine.md`, with `queue-if-active`: it waits behind a running turn instead of steering into it. While that message is still queued, or the queue cannot be read, the next run is skipped. A scheduled Stuck crew cleanup or Rebase crew work whose text is unedited is also skipped when `src/server/sweeps.ts` finds nothing for the Captain to judge; if it cannot read the crew, the run goes ahead. Each run is recorded as `sent`, `queued`, `skipped` or `failed`, 20 per routine.
- Only a Captain's own thread, for its own routines, or the user's terminal with `--captain` manages routines; crew and other threads are refused. This guards against mistakes by cooperative clients, not a hostile one: the calling thread is request metadata the CLI reports, not an authenticated identity. The Captain sets one only when the user asks in its thread, following the `captain-routines` skill.
- Archiving a Captain pauses its routines; deleting it removes them. A `routines` maintenance service, apart from the crew check, schedules again a routine whose automation is gone, deletes a Captain automation no routine owns (only one running exactly Captain's script), and retries any Automations call that failed.
- The Captain's Overview tab gains a Routines section in a later step.

## What `new` sets up

- A Claude Code thread on the bb server's machine, pinned, carrying `pluginMetadata { captain: { name } }`, in the one bb project every Captain shares, **Captains**. Captain finds that project by its folder, `~/Captains`, so you may rename it, and makes it when it is missing. The folder is each Captain's working folder.
- No project folders: every Captain in the project would get them. A Captain reads and writes its Drive, and reaches its repos, by path. `repo add` and `repo remove` only record the repo.
- Empty `CAPTAIN.md`, `CREW.md` and `NOTES.md` in its thread storage, the Drive. They are created only when missing, so a rerun never overwrites them. Beside them an empty `tmp/`.
- Each repo's Linear team: the one `--team` names, else the one the Linear plugin maps to that bb project. A repo with neither, or with `--unbound`, has no tasks until `bb captain repo bind`.
- Its push level set to `input-only` through Push notifications.
- `audience: "person"` in Generative UI's metadata (`genui`), so the Captain gets GenUI's instructions and `check_ui`. It is written before the first message is sent: the thread spawns with that message held, then it is sent. Crew threads are never marked.

Rerunning `new` with a live Captain's name converges that Captain instead of starting a second one, and keeps its project.

Crew still start in each repo's own bb project, with its worktrees, scripts and agent instructions; the Captains project holds no crew. Claude Code keys its memory by working folder, so Captains share `~/.claude/projects/-…-Captains/`; what one Captain has to remember goes in its Drive.

## Captains with a project of their own

`new` gave each Captain its own project, `<name> Captain` at `~/Captains/<slug>`, from BBP-292 until BBP-205. Such a Captain keeps working there: its Drive and each repo's checkout are that project's extra folders, and `repo add`, `repo remove` and a rerun of `new` keep those in step.

`bb captain switch-model --captain <name> --shared-project` moves it. bb cannot move a thread between projects, so this starts a new thread in the shared project, on the same model unless you name another, under the rules of any `switch-model`.

- **Comes along:** the Drive, crew, asks, notes, review rounds, pin, section, hidden state, repos and routines with their schedule and paused state.
- **Stays behind:** the chat, in the archived thread; the bb Automations run history of its routines; and the files in its old working folder, which the new thread is told about. Scripts and automations of its own that name the old thread need the new id.
- **Routines** get new automations in the shared project, and the old ones are deleted. The move does not start while a routine runs, or while an enabled one is due within two minutes. A run that still comes due during the move is not fired; the result names it.
- **If it fails or Captain reloads midway,** the move stays pending and the Captain's commands wait: run the same command to finish it, or `--abort` to go back. Nothing finishes it by itself. An abort that cannot restore the routines stays pending too; repeat it.
- **If bb's answer to starting the new thread is lost,** a thread named after the Captain may be left in the Captains project. Archive it there.
- **The old project** is left alone. The command says whether you can delete it: not while it holds a live thread or an automation that is not Captain's. Deleting it deletes its archived chats too.

## Instructions

`configure` gives each thread its text from `instructions/`, which Agent Instructions → Plugins can edit:

| Thread                                               | Gets                                                                                                                                              |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| A Captain, by its metadata                           | `captain.md`, its Drive's skills index and `CAPTAIN.md`; the `captain-brief`, `captain-review-loop`, `captain-routines` and `captain-ship` skills |
| A child of a Captain                                 | `crew.md`, its role's contract, the Drive's `CREW.md` and its project's `repos/` file; Review also gets the `captain-review-lenses` skill         |
| A Ship or Dream thread, by `pluginMetadata { role }` | `crew.md` and `CREW.md`                                                                                                                           |
| Anything else                                        | Nothing                                                                                                                                           |

The output stays within bb's 32,768-character limit. Only Drive text is ever cut, and the cut ends with a marker.

In a project with several repos, crew list them with `bb environment repos "$BB_ENVIRONMENT_ID" --json` and isolate work in any repo besides the main one in a separate Git worktree. Implement reports the branch, PR and head of each repo it changed, and Review checks every one.

To review and ship tasks of several repos in one bb project:

1. In `repos/<bbProjectId>.md`, list each repo on its own `Repo: <owner>/<repo>` line, with nothing around it. The file's other rules hold for all of them.
2. In each task's brief, write the same kind of line for the one repo it is in. Captain never guesses: without that line, dispatch, verdict and ship refuse and say what to write.

- **Another repo later:** the first review round fixes the repo. When the brief then names another one, Captain refuses and gives the command for a new round there, which starts from nothing but keeps counting. After a final round it also needs `--after-ask <id>`, a decision the user answered `Fix & check`; or make a new task.
- **`Remote: none`:** only for a project with one repo.
- **A deleted bb project:** dispatch gives the command that starts its task in the project that holds the repo now. A Captain without the task's team gets the `bb captain repo add <deleted project> --team <KEY>` that binds it.

## Requirements

- **Linear, where Captain keeps its tasks:** connect it with `bb linear install` and allow at least one team. The Linear Agent plugin (`linear-agent`) serves them; nothing else is needed. Without it Captain still starts; `new` and every task command refuse, and Captain settings says what is missing. While Linear or that plugin is only out of reach for a moment, both say so and when to retry. `repo add` refuses while Linear cannot be read, and adds a repo with no team as unbound. A bb whose Captains still keep their tasks in local Tasks is left untouched: every command says how to go on.
- Push notifications, optional: without it `new` warns and continues.
- bb's built-in Automations plugin, for routines. `routine add` refuses while it does not answer.

## Server-wide maintenance

Drain crew and wait for running ship operations to finish first. Captain cannot revoke a merge or push already submitted outside the plugin.

```sh
bb captain maintenance on --reason "Moving the server"
bb captain maintenance status --json
bb captain maintenance off --reason "Moved"
bb captain maintenance recover
```

Check that `enabled` is true before going on. If a write is in flight, wait for it to settle and retry. Status includes the calling thread (or server account for a terminal call), the change time in Unix milliseconds and the reason. The setting survives reloads and restarts.

Reads, Drive edits (but no purge), presentation settings, ask binding and answer recording remain available. Retry refused reports and milestones after maintenance. Captain resumes pending report wakes, answers and held comments automatically. Scheduled firings are logged as skipped so stale prompts cannot pile up. The next scheduled firing runs normally. After turning maintenance off, `recover` reminds idle crew that still owe a report and runs each routine once whose schedule was skipped. Crew the user stopped is left alone and listed. It is safe to run again: each reminder and run is sent once.

Archive waits for outstanding answer wakes and held task comments. After six failed attempts to replay a comment, Captain stops retrying it automatically. Run `bb captain status` to find the ask, restore access to the task, then run `bb captain ask resolve <ask-id>` to retry. Captain checks for the original comment before posting and leaves an already delivered wake alone.

If the task is permanently gone, its Captain or a terminal operator can run `bb captain maintenance drop-comment <ask-id>` after six failed attempts. This acknowledges only the failed comment. It preserves the answer and leaves any pending wake blocking archive until delivered.

When an archived Captain's schedules need pausing, each failed pause retries separately after 1, 2, 4, 8, then 15 minutes. The delay stays at 15 minutes until recovery. Successful pauses leave the retry queue.

## How the code is laid out

`src/layering.test.ts` checks these rules.

- `src/core`: rules with no I/O, such as roles, queue order, brief and ship rules. It imports only zod.
- `src/contract`: the RPC contract the app and other plugins read.
- `src/server`: everything that reads or writes. It runs on Effect; only `runtime.ts` binds Effect to the plugin SDK.
- `src/app`: the banner and header row, which bb starts with, and the tabs, settings and Adopt dialog, which load after startup.

**Reloads:** bb starts the next instance before it stops the previous one. State that must hold across both, such as the lock on a Captain's writes and the routine messages being sent, is plain data on `globalThis` (`src/server/locks.ts`, `src/server/routines/state.ts`).

**Database:** a Captain has an id of its own (`cap_…`), apart from the thread it runs in, so `switch-model` changes one row of `captains`. Only `src/server/store` sees that id. To change the schema, append a step to `STEPS` in `src/server/store/schema.ts`; each runs once, in one transaction, and the statements in `migrations.ts` never change. An older build cannot read a database a newer one has upgraded.
