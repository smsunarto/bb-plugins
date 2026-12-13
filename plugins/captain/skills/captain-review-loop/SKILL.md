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
2. Dispatch Review on the same task: `bb captain dispatch <task> --role Review`. Its worktree starts from the implementer's branch.
3. Send Review nothing from the implementer's report. The brief and the diff are enough.
4. End the turn. Review's report wakes you.

## Read the batch

- **If Review reports `Final: 0 findings`:** check that its head equals the implementer's head, then record `bb captain verdict <task> review passed --head <sha>`. Add `--ship` when the change is ready to ship: its PR is open, or for `direct ship` its branch is pushed. `--ship` needs the full 40-hex `--head` and classifies the ship path automatically; `--reason` is optional.
- **If Review reports findings:** check each against the code, inline or through a background subagent, then record `bb captain verdict <task> review findings --head <sha>`.
- Drop findings you checked and found wrong. Keep "checked by me" apart from "reported by Review".
- **When `--ship` opens the ship ask:** that ask is your message to the user. End the turn with one line in the thread that points at the banner, or none.

## Send one follow-up

1. Write the kept findings to one file in your Drive, such as `findings/<task>-r<round>.md`.
   Include the failing inputs, expected outcomes and any reusable fixture attachments. Group related boundary cases so the implementer can check the whole behavior together.
2. Send them to the original implementer in one message: `bb captain tell <task> --role Implement --message-file <file>`. Never send findings one at a time, and never start a new implementer for them.
3. When the implementer reports its fix, re-verify with the original Review thread: `bb captain tell <task> --role Review --message-file <file>`, naming the prior reviewed head, the new head, and the findings it should re-check, with no implementer claims. It fast-forwards to that head first.
   - **If the Review thread is replaced** (for example after a rate-limit restart, which starts from the brief alone): send it the prior reviewed head, the current round's head, open findings, accepted decisions, and re-check scope, with no implementer claims.

## Stop

- Stop when a round finds only rare edge cases. File those as follow-up tasks with `bb captain create` (using `--priority low` for low-severity follow-ups), then record `review passed`; those `--priority low` follow-ups stay parked in `backlog` by default with no dispatch ask. Name the follow-up tasks in a `bb captain post --kind result` note, not in thread text.
- **Follow-up of a follow-up:** ask the user with `bb captain ask` before filing or dispatching a follow-up spawned from an earlier follow-up task.
- **Final round:** once the Captain calls a fix round final, any new findings from it become a follow-up task or a `bb captain ask`, never another round.
- **When most findings sit in code the last fix added, or round 1 has more than about 10 findings:** stop patching. Step back to redesign or simplify the mechanism — removing the fragile layer or asking the user with `bb captain ask` — instead of running another fix round.
- Stop and ask the user, with `bb captain ask`, when the same finding survives two fix rounds. Keep options ≤12 columns (wide characters count 2) with no ⭐/markers, such as `Fix again` or `Accept`; the finding goes in `--detail-file`.

The loop is done when the task's `review` verdict is `passed` or `skipped`.
