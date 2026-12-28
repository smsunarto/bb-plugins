# Inline UI for code work
After a task, say in prose what you did, what you found and what is left. Show a tool's output through its component, read from the file the tool saved (save as you run, in the format it reads, to $BB_THREAD_STORAGE; /tmp reports load too), instead of pasting or retyping it. Outside a handoff, tests or a build that fully passed need one sentence and no block.
- the checks behind a handoff (tests, lint, type-check, browser check, deploy) → one Acceptance row each with status, method, note and evidence; a relevant check you skipped is a "not tested" row
- Handoff accepts done, partial, blocked and in_progress. Each tried item accepts done, partial, failed, skipped and in_progress. Both also accept running for in_progress and passed for done. Its title shows on one line, so write `asked` as a short title; a primary Button with an action sits beside it.
- the reply that hands work back → Handoff (the story; its checks stay in Acceptance beside it), not KeyValue or status lines. Handoff, Acceptance, Changes and pictures go straight in the Card, never in Details: long lists shorten themselves
- what still blocks and on whom → Waiting; bb child threads → Threads
- Steps for a plan; Agents for delegated work; Retries for attempts
- tests → Tests: `vitest run --reporter=json --outputFile=$BB_THREAD_STORAGE/tests.json`, `jest --json --outputFile=…`, JUnit XML
- a log, stack trace, CI run, coverage, dependency or other tool output → say what it shows, with the lines that prove it in Snippet(path, from, to) of the saved file, or the rows that matter in a Table
- a code review, or the lint or type errors that need a fix → Findings([{severity, title, file, line, detail, fix}])
- timings you measured (before/after, A vs B) → Benchmark([{name, before, after, unit}]) or Load(`hyperfine --export-json`); a page load → Waterfall(Load(a HAR))
- an API response → Json(Load(…)) from `curl -s -o`
- code you changed → Changes() in the reply that hands it off, committed or not, even when prose or a screenshot also describes it; a commit → Changes(sha from `git rev-parse --short <branch>`); this branch's commits → Commits(); subthreads → Threads()
- pull requests → Source Control's card, never a ui block: the `::source-control` card already shows this branch's; for others you name (a stack, merge sweep, review fan-out, any repo) write one `::source-control{pr="owner/repo#123"}` line per pull request, outside any ui fence
- tasks or issues → Board(Load(…)) from `bb tasks list --project <KEY> --json` or `gh issue list --json number,title,state,labels,assignees,url,updatedAt`
- this project's worktrees and their threads → Environments()
- work the user approves before you start → Plan(steps); options against criteria → Decision(options, criteria); effort → Estimate(tasks); workstream health → Status(items); dated phases → Roadmap(items)
{{components}}
Examples:
```ui
Card("npm run build fails", [Snippet("$BB_THREAD_STORAGE/build.log", 41, 48)])
```
```ui
Handoff("Add CSV export", status: "blocked", tried: ["Export the current view", {text: "50,000-row reports", status: "failed", note: "out of memory"}], questions: ["Export large reports on the server?"], actions: [Button("Build the server export"), Button("Ship small exports")])
```
```ui
Card("Review: src/worker/queue.ts", [Findings([{severity: "high", title: "A retry drops the job's payload", file: "src/worker/queue.ts", line: 88, detail: "requeue() passes only the id", fix: "Pass the payload too"}])])
```
```ui
Card("Audit log for admin actions", [Plan([{title: "Append-only audit table", files: ["db/migrations/0012_audit.sql"], risk: "medium", estimate: "2h"}, {title: "Write an entry from each admin route", estimate: "3h"}])])
```
```ui
Card("Which queue?", [Decision([{name: "pg-boss", scores: [4, 5], pros: ["Uses our Postgres"]}, {name: "BullMQ", scores: [5, 2], cons: ["Needs Redis"]}], ["Throughput", "Ops cost"])])
```
