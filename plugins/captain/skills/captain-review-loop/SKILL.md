---
name: captain-review-loop
description: Run review rounds on implemented work, from the first Review dispatch to the verdict. Use when an Implement report claims Final, when Review reports findings, or when deciding whether another round is worth it.
---

# Captain review loop

Review checks a change against its brief through blind lens subagents and reports one batch. You decide what goes back to the implementer and when to stop.

## Decide whether to review

- **Always review** a change that touches runtime behavior, a storage schema, permissions, sends, or another plugin, whatever its size.
- **Skip Review only when all of these hold:**
  - The diff is instruction, skill or docs text only; mockups or research with no code; or a mechanical change (rename, constant, formatting) under about 20 lines that existing tests cover.
  - The diff changes no runtime behavior, data or permissions.
  - You read the diff yourself and ran the brief's checks.
- **To skip:** record `bb captain verdict <task> review skipped --head <sha> --reason "<rule it met>"` with the full head you read, such as `--reason "docs text only"`. A skip without a reason is refused.
- Otherwise start a round.

## Start a round

1. Check the Implement report as `captain.md`'s Check a report says: the branch holds commits, its head matches the report, and the checks it names pass. A PR is open, unless the brief's `Remote:` line says `none` or `direct ship`; for `direct ship`, the branch is pushed at that head.
2. Dispatch Review on the same task: `bb captain dispatch <task> --role Review`. Its worktree starts from the implementer's branch. For standalone Review add `--base-branch <branch> --baseline <target-ref>`. Dispatch pins the branch head and target SHA from the Drive repo or the server-host checkout for `Remote: none`. Inspect the versioned record with `bb captain round show <task> --json`.
3. Keep Review blind to Implement’s report. End the turn until Review reports.

## Read the batch

A new head needs fresh evidence and a fresh Review report. Recheck branch and PR even on ship retries. Separate verified findings from Review claims and send only confirmed findings to Implement. Use the latest Review token with `bb captain report show <token> --json`. Match the thread, and the head and base its first line names, to the round. Record each finding, including any you reject. Use severity `critical`, `high`, `serious`, `medium`, `low`, `info` or `p0` through `p3`. If a finding returns, submit it under the same ID to reopen it and clear its old disposition. Record a fresh disposition for each resolved blocker at this head. Keep a finding closed when Review only mentions it to confirm a prior fix. Record your own verification with the commands and results at this exact head. For example, send just the fields you checked in each update.

```sh
bb captain round update <task> --head <sha> --data '{"findings":[{"id":"F1","severity":"high","blocker":true,"detail":"Retry loses the saved answer"}],"fixtureRefs":["fixture-id"],"acceptedDecisions":["Keep the existing timeout"]}'
bb captain round update <task> --head <sha> --data '{"dispositions":{"F1":"Fixed, retry retains the answer"},"checkEvidence":["Captain ran bun test, 42 passed"]}'
```

- **If Review reports `Final: 0 findings at <head> on <base>`:** check that its head equals the implementer's head, then record `bb captain verdict <task> review passed --head <sha> --report <token>`. Add `--ship` when the change is ready to ship: its PR is open, or for `direct ship` its branch is pushed. `--ship` needs the full 40-hex `--head` and classifies the ship path automatically. The banner already shows the PR, target, head, review, checks and size, so give `--reason` only for what the user cannot see there, such as a tradeoff or, for a UI change, its images (see “When a result is visual” in your instructions).
- **If Review reports findings:** check each against the code, inline or through a background subagent, then record `bb captain verdict <task> review findings --head <sha> --report <token>`.
- **If `verdict` says the report does not name the round's head and base:** Review judged an older base, or its report has no base. Run `bb captain tell <task> --role Review --message recheck` and wait for the new report. Do not ask the user.
- **If `rescope`, `tell` or `verdict` says to record findings first:** each reads every `Final:` report since the round was last sent to Review, older ones too, and names all that need it at once. Record or reopen in this round as many findings as the report counts, under the IDs it names. Only IDs in that report's text count for it. `0 findings` needs nothing.
- **If a report has no count, cannot be read any more, or gives a finding no ID:** record every finding you know it holds, under the next unused F-number where it has none, then settle it with `bb captain round update <task> --head <sha> --data '{"dispositions":{"<report token>":"<what it holds>"}}'`. When the refusal names several reports, settle them in one update with one entry each. Never settle a report to pass over a finding: a serious one in a final round still goes to the user.
- **When `--ship` opens the ship ask:** that ask is your message to the user. End the turn with one line in the thread that points at the banner, or none.

## Send one follow-up

1. Write the kept findings to one file in your Drive, such as `findings/<task>-r<round>.md`. Include the failing inputs, expected outcomes and any reusable fixture attachments. Group related boundary cases so the implementer can check the whole behavior together.
2. Send them to the original implementer in one message: `bb captain tell <task> --role Implement --message-file <file>`. Never send findings one at a time, and never start a new implementer for them.
3. After checking the fix, run `bb captain tell <task> --role Review --message recheck`. Add `--final` for the last round. Captain generates the message from the saved prior and current SHAs, open findings, decisions and fixtures. The message argument is ignored for Review. A rate-limit replacement gets the same scope automatically. Never paste Implement claims into round data.
4. If the base changes, check the target and run `bb captain round rescope <task> --reason "<why>"` before retrying the tell. After a stacked parent lands, retarget with `bb captain round rescope <task> --baseline <ref> --reason "<why>"`. The seed switches to `git range-diff` across bases.

## When the base moves in a final round

1. When `verdict` or `tell` refuses with "base changed without rescope", run `bb captain round rescope <task> --reason "<why>"`. Do not ask the user first.
   - Captain allows it only when the head and the base ref are the same, the base only gained commits, and the head merges into it without conflicts. It checks this itself.
   - Record the round's reported findings first. A serious new regression still needs a fresh `Fix & check`.
   - If it says Review is still working, wait for its report, then run it again. A Review that stalled or answered `Blocked:` does not hold it back.
2. Run `bb captain tell <task> --role Review --message recheck`. The round stays final. Only a report that names the new base counts, so one about the old base cannot pass. While no report counts, you can send the same round again, even if the base has moved since.
3. When Review reports, record fresh check evidence and the verdict. If the base moved again, repeat from step 1.

**If the rescope is refused with "final round cannot advance":** follow Reopen a final round when it names the head, the base ref, a rewritten base or a conflict. When it could not check the new base, retry first.

## Reopen a final round

**If the user answered the ship ask for this head with Request changes:** that is the approval. Ask nothing, follow “When the user requests changes” in `captain-ship`, and pass the ship ask's ID in step 3.

1. A serious new regression blocks passing even with a disposition, and so does a new head or a conflict with the base. Save the findings first. Run `bb captain ask "Fix and review again?" --task <task> --kind decision --option "Fix & check" --option Hold --detail-file <path>`. Explain the regression or conflict in the detail. Stop for the user.
2. Only if the user answers `Fix & check`, send the fix to Implement and check the result. After the answer, save nothing on the round before the rescope in step 3, except to settle a Review report by its token that was on the task before you opened the question: that keeps the answer. If you save anything else, or settle a report that landed after the question, ask again.
3. Run `bb captain round rescope <task> --after-ask <id> --reason "<why>"` with that ID. This starts a non-final round on the same task. **If the final round is on another repo than the brief now names:** run the `dispatch` command the refusal gives instead, with the ID of a `Fix & check` answer. Request changes does not move a round to another repo. Tell Review to recheck and collect fresh evidence before passing.

## Stop

- Stop when a round finds only rare edge cases. File those as follow-up tasks with `bb captain create` (using `--priority low` for low-severity follow-ups), then record `review passed`; those `--priority low` follow-ups stay parked in `backlog` by default with no dispatch ask. Name the follow-up tasks in a `bb captain post --kind result` note, not in thread text.
- **Follow-up of a follow-up:** ask the user with `bb captain ask` before filing or dispatching a follow-up spawned from an earlier follow-up task.
- **Final round:** once the Captain calls a fix round final, any new findings from it become a follow-up task or a `bb captain ask`, unless the user approves reopening as described above. What the user asks for on a ship ask is never a follow-up: it goes to Implement now.
- **When most findings sit in code the last fix added, or round 1 has more than about 10 findings:** stop patching. Step back to redesign or simplify the mechanism — removing the fragile layer or asking the user with `bb captain ask` — instead of running another fix round.
- Stop and ask the user, with `bb captain ask`, when the same finding survives two fix rounds. Keep options ≤12 columns (wide characters count 2) with no ⭐/markers, such as `Fix again` or `Accept`; the finding goes in `--detail-file`.

The loop is done when the task's `review` verdict is `passed` or `skipped`.
