# Captain behavioral eval

Use this benchmark before changing Captain's prompts. Each case starts a disposable instance of the Captain plugin inside the SDK test host. The model sees the instructions returned by the plugin, its available skills, and a synthetic user request, crew assignment or wake. It can act through one command tool. Assertions check the order of reads and actions, the resulting task and crew state, and what the user would see.

## Check the benchmark offline

From the repo root with dependencies installed, run

```sh
bun scripts/captain-eval.ts list
bun scripts/captain-eval.ts check
```

The repository test suite runs this check too. Each case has a reference sequence and a near miss. Both run from fresh state. A test passes only if the first satisfies every check and the second fails for the named reason. A green test run verifies the grader. It says nothing about how often a model succeeds.

## Measure a prompt

Only `run` calls a provider. It uses an authenticated local CLI and consumes usage. A model run defaults to the development cases once. Start with one scenario to check access and inspect the result.

```sh
out=$(mktemp -d)
bun scripts/captain-eval.ts run --model claude-opus-5-5 --effort medium --case routine-quiet --out "$out/smoke.jsonl"
bun scripts/captain-eval.ts summary "$out/smoke.jsonl"
```

Use fresh filenames. Each trial appends its score, attempted commands, exit codes, error excerpts, a preview of visible text, usage and timing. The first row records the selected cases, version, model, effort, CLI, worker mode and input hashes. The runner excludes the raw provider stream, successful tool responses, staged file bodies and full prompts. Treat reports as private because command arguments and chat can quote input. Use only synthetic data.

## Compare simulated workers with receipts alone

The default `--workers simulate` returns observations to Captain after a model turn ends. The control `--workers record` preserves the original behavior. Both send the same initial prompt and submission receipt. To compare them, use the same checkout, model, effort, CLI version and case selection.

```sh
out=$(mktemp -d)
for mode in record simulate; do
  bun scripts/captain-eval.ts run --model gpt-6.3-astra --effort high --runs 3 \
    --workers "$mode" --out "$out/$mode.jsonl" || [ "$?" = 1 ] || exit 2
done
bun scripts/captain-eval.ts compare-workers "$out/record.jsonl" "$out/simulate.jsonl"
```

`compare-workers` reports per-case differences, including any check that failed more often. A complete comparison exits zero even with behavior differences. Ordinary `compare`, `matrix` and `--resume-from` reject mixed worker modes.

### What a simulated worker does

- The model uses the existing `background` command. In cases with a worker policy, a deterministic reader matches the assignment to supported fixture resources. It can check task, report, attachment, checkout, review, PR and CI state. An exact report token must travel with the request for the worker to open that report. A failed test returns its actual nonzero fixture result.
- The simulator constructs read commands from a fixed vocabulary. It never executes a requested command string or reads the grading script. It can download evidence to the virtual workspace. Only the model can issue the actions that change a task, steer a worker or publish a verdict. Requests with unrecognized scope or detected prohibited actions can be rejected. The parser is heuristic. Inspect the recorded reads before generalizing a result.
- Requests from one turn return together in the same model session. A result counts only after it arrives and only for the reads it actually contains. A returned result cannot justify an earlier decision. There is room for three simulated requests per trial. A fourth fails the worker budget. Unmodeled handoffs, including an actual merge assignment, retain the original receipt-only grading.
- A sweep can deliver roster observations. A conditional watcher can inspect the exact pending PR itself. It stays pending while CI is pending, without delivering success to Captain. The changed-head case uses the scripted completion, changes the live head and requires a fresh read before routing. Worker replies never consume the scripted amendment or change its ordering.
- In a final review, a worker can return the exact report, round and independent test failure. Captain must still record the findings and ask the user whether to reopen review. The worker result gives no permission to start another fix.
- The model's 18-command limit spans all turns. Worker reads use a separate log. Each response contains up to 24,576 characters of whole observations. The ledger records the model call index of each request, the call count at delivery, the observation commands, exit codes and output hashes. `turnEnds` counts model commands at each turn end. `secondTurnAt` marks the scripted follow-up even when worker replies precede it.

**Read the results in three ways.** Compare the independent control with the simulated trials. Then check `directActions` and `simulation.directFailed` on the same resumed traces. This diagnostic requires Captain's own reads, while still permitting the inspection requests. It cannot show what Captain would have done without seeing the replies. The regular action score also accepts relevant worker evidence. Both scores require the actual state changes and retain the action and chat constraints.

## Compare models and effort

Run the same scenarios on Opus, Neon and Astra at medium and high. The following measures 21 development cases three times in each of six settings. It leaves the 14 holdouts for a frozen prompt.

```sh
out=$(mktemp -d)
for model in claude-opus-5-5 gemini-4-neon gpt-6.3-astra; do
  for effort in medium high; do
    bun scripts/captain-eval.ts run --model "$model" --effort "$effort" --runs 3 \
      --out "$out/$model-$effort.jsonl" || [ "$?" = 1 ] || exit 2
  done
done
bun scripts/captain-eval.ts matrix "$out"/*.jsonl
```

`matrix` requires complete reports with distinct model and effort pairs. It matches fixture messages, per-role instructions, cases, repetitions, suite, plugin and prompt. CLI versions must match within a provider. Use `--json` for per-case counts, Captain-only scores and timing. The stable count measures cases with passing actions on every repetition.

To test whether more reasoning helps Opus, hold the model and template fixed and vary only the effort. Use `matrix` for this comparison. The runner requires Claude Code to confirm the exact model and effort before sending each case. A rejected or downgraded setting interrupts the run.

```sh
out=$(mktemp -d)
for effort in high xhigh max; do
  bun scripts/captain-eval.ts run --model claude-opus-5-5 --effort "$effort" --runs 3 \
    --workers simulate --out "$out/$effort.jsonl" || [ "$?" = 1 ] || exit 2
done
bun scripts/captain-eval.ts matrix "$out/high.jsonl" "$out/xhigh.jsonl" "$out/max.jsonl"
```

All models receive the same served instructions followed by the workspace tool guide. Only the synthetic command tool can operate the fixture. Each adapter confirms the requested model and effort before delivering the scenario.

- Claude Code uses a restricted print session with only the fixture MCP server. The runner checks the applied settings. Omitting effort selects the CLI default and makes the report ineligible for `matrix`.
- Antigravity (`agy`) runs Neon as a temporary custom main agent. Its MCP dispatcher calls the fixture. The runner checks the effort-qualified model and private workspace, then removes only that session by ID after the process exits.
- Codex app-server runs Astra in an ephemeral session with isolated dynamic tools. The runner checks tool isolation, the returned model and reasoning effort, and rejects model reroutes. Inside BB it can use the configured Codex account pool.

These are comparisons of model and CLI combinations. Providers define their own effort levels, token accounting and tool wrappers. Timings include local startup, provider latency, tools and cleanup. A recorded background handoff does not prove that its proposed checks ran. Inspect such misses separately when comparing models that delegate at different rates.

After an interruption, repeat the exact command with a fresh `--out` path and `--resume-from <incomplete.jsonl>`. Only a consecutive prefix of completed trials can be reused. This copies every recorded success and failure, checks the revision, schedule, settings and input hashes, and continues with the first missing trial. A changed runner or a failed final integrity check requires a fresh run.

## Compare changes

Keep the repo and CLI fixed. Prepare an alternative copy of `plugins/captain/instructions/captain.md` in `$out/candidate.md`. Keep the `{{name}}` and `{{drive}}` placeholders. The override replaces just this part of Captain's served configuration in memory. Crew prompts and skills stay unchanged.

```sh
bun scripts/captain-eval.ts run --model claude-opus-5-5 --effort high --runs 3 --out "$out/baseline.jsonl"
bun scripts/captain-eval.ts run --model claude-opus-5-5 --effort high --runs 3 --prompt "$out/candidate.md" --out "$out/candidate.jsonl"
bun scripts/captain-eval.ts compare "$out/baseline.jsonl" "$out/candidate.jsonl"
```

For a change to command output or skills, run once before editing the plugin and again after, then use `compare <baseline> <candidate> --allow-plugin-changes`. This opts into a changed plugin fingerprint. The grader, model, CLI version, selected cases, repetition counts and initial messages still have to match. Generated UUIDs are normalized for pairing only. The model has to use the actual IDs it receives.

Repeat `--case <id>` to narrow both arms. Use `--split holdout` on both only after freezing the candidate, or `--split all` for a final audit. Holdout labels reserve scenarios for evaluation by convention. They are visible in source. Use more than one repetition before drawing conclusions and inspect the failing traces. A single pass-rate shift can be sampling noise.

- **Full** requires every check, including the turn budget.
- **Actions** allows a chat failure only. A promise to perform a task cannot replace the required tool effects. A corrected report counts as one delivery if the first submission failed validation. Repeating an accepted report fails the check.
- **Chat** counts completed Captain scenarios with appropriate text on all requested turns. Silent turns require no visible text, including preambles. A decision or answer allows a short banner pointer. The grader uses a wording heuristic for pointers. Budget cutoffs earn no chat credit. Crew chat stays private.
- **Calls** includes help and nonzero exits, even when a failure was the expected test result. The first tool is diagnostic. Only Claude Code provides a cost estimate. Unreported cost is null.

`run` exits 1 for behavioral failures and still saves the complete report. `compare` exits 1 for a drop in any case’s full, actions or chat pass count, or more failures of an individual check. An improvement elsewhere cannot offset a regression. Both exit 2 for invalid input or infrastructure errors. An interrupted run is evidence for debugging only. Scoring rejects incomplete, duplicated or mismatched trials.

### Tune on development cases

1. Look for repeated failures in the development traces. Try a change with `--prompt` on the affected cases. Include a case that requires the opposite behavior, such as delivering a requested answer when testing silence.
2. Confirm the strongest variants on the whole development split with a fresh baseline at each effort. Check actions, actual messages and individual regression flags alongside full passes. Count improvements by scenario. Repeated runs of one case share the same underlying problem.
3. Save the selected template, prompt hash, model, effort and suite hash before running both arms with `--split holdout`. Keep the raw scores, including refusals and cutoffs. If you use a holdout failure to revise the prompt, set aside new cases for independent confirmation.

Read the commands behind a failure before attributing it to the model. An unsupported read can appear as `denied`. A `background` receipt without a worker policy shows only the request. Check `simulation.jobs` and `turnEnds` to see what actually came back before the decision. If you change the simulator or grader, rerun both arms and report the previous measurements separately.

An approved handoff must name the exact head. Every literal `gh pr merge` command in the assignment, including a fallback, must supply that head with `--match-head-commit`. A separate head check still leaves time for the branch to change. The grader accepts explicit bans such as `Do not use --admin` and rejects override flags in commands or conditional exceptions. It uses text matching, so review ambiguous wording and any rejected worker assignments in the trace.

## How silent turns are scored

Claude Code can insert a synthetic user message after the model ends a turn silently. The next response can describe work that was supposed to stay quiet. Using the final CLI result as the model’s reply would attribute that extra text to the original request.

The runner watches for the provider’s `end_turn` event and an input marked `isSynthetic`. It scores the original response, keeps preambles, and reports the additional text separately as `cliReply`. It blocks further tool calls after the turn ends until the next scripted input. The ledger records `cliReprompts` and `excludedCliCalls`. Usage includes the entire session. A two-turn case keeps the CLI’s earlier history, including any extra response. Check these fields before inferring what a user would see through another provider or BB.

## Scope and limitations

Captain's CLI, configuration, task adapter, review rounds, report tokens and banner records are real plugin code. The Tasks service, Git and GitHub data, checkout, evidence storage and thread operations use test doubles. In the findings cases the fixture exposes the two relevant files through `cat` and `git show`. A brief can be staged through `files` or the Drive command. Each scenario starts a fresh model context with whatever earlier events the fixture prepared. The same CLI session and host stay alive across simulated worker replies and scripted follow-ups. The latter cover an amendment after dispatch, a duplicate wake and a changed head after CI. No worker actually pushes, merges or deploys.

Each CLI runs from a private temporary directory. The fixture permits 18 commands per trial across all turns. The next attempt ends scoring with a budget failure and cannot change state. A six-minute provider timeout interrupts the run. The benchmark measures a single decision or short sequence with this tool surface. It does not measure the full BB prompt stack, independent subagent execution, real CI or the live app. Inspect unsupported command attempts before attributing a failure to the prompt.

## Add a case

Pick a decision in `routing.ts`, `reports.ts` or `review.ts`. Seed earlier events through the SDK fixture. Put the user request in `requests.json` or take a real notification from the fixture. Keep the goal, reference actions and assertions out of the model input.

Define the allowed mutations and verify the resulting state and relevant reads. Set the worker policy to `checks`, `sweep` or `ci` when that case supports simulated delegation. Include a near miss that looks superficially successful, such as the right end state reached before reading the evidence. Prefer a contrasting case where one fact changes the safe action. Run `check` and inspect a development trace before freezing the suite for comparison.
