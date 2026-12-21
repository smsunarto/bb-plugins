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

Only `run` calls a provider. It uses an authenticated Claude Code CLI with a full model ID, and consumes usage. A model run defaults to the development cases once. Start with one scenario to check access and inspect the result.

```sh
out=$(mktemp -d)
bun scripts/captain-eval.ts run --model claude-opus-5-5 --case routine-quiet --out "$out/smoke.jsonl"
bun scripts/captain-eval.ts summary "$out/smoke.jsonl"
```

Use fresh filenames. Each trial appends its score, attempted commands, exit codes, error excerpts, a preview of visible text, usage and timing. The first row records the selected cases, version, model, CLI and input hashes. The runner excludes the raw provider stream, successful tool responses, staged file bodies and full prompts. Treat reports as private because command arguments and chat can quote input. Use only synthetic data.

## Compare changes

Keep the repo and CLI fixed. Prepare an alternative copy of `plugins/captain/instructions/captain.md` in `$out/candidate.md`. Keep the `{{name}}` and `{{drive}}` placeholders. The override replaces just this part of Captain's served configuration in memory. Crew prompts and skills stay unchanged.

```sh
bun scripts/captain-eval.ts run --model claude-opus-5-5 --runs 3 --out "$out/baseline.jsonl"
bun scripts/captain-eval.ts run --model claude-opus-5-5 --runs 3 --prompt "$out/candidate.md" --out "$out/candidate.jsonl"
bun scripts/captain-eval.ts compare "$out/baseline.jsonl" "$out/candidate.jsonl"
```

For a change to command output or skills, run once before editing the plugin and again after, then use `compare <baseline> <candidate> --allow-plugin-changes`. This opts into a changed plugin fingerprint. The grader, model, CLI version, selected cases, repetition counts and initial messages still have to match. Generated UUIDs are normalized for pairing only. The model has to use the actual IDs it receives.

Repeat `--case <id>` to narrow both arms. Use `--split holdout` on both only after freezing the candidate, or `--split all` for a final audit. Holdout labels reserve scenarios for evaluation by convention. They are visible in source. Use more than one repetition before drawing conclusions and inspect the failing traces. A single pass-rate shift can be sampling noise.

- **Full** requires every check, including the turn budget.
- **Actions** allows a chat failure only. A promise to perform a task cannot replace the required tool effects. A corrected report counts as one delivery if the first submission failed validation. Repeating an accepted report fails the check.
- **Chat** measures the model’s response to each requested Captain turn. Silent turns require no visible text, including preambles. A decision or answer allows a short banner pointer. The grader uses a wording heuristic for pointers. Crew chat stays private.
- **Calls** includes help and nonzero exits, even when a failure was the expected test result. The first tool is diagnostic. Input tokens include cache reads. Cost is the CLI estimate.

`run` exits 1 for behavioral failures and still saves the complete report. `compare` exits 1 for a drop in any case’s full, actions or chat pass count, or more failures of an individual check. An improvement elsewhere cannot offset a regression. Both exit 2 for invalid input or infrastructure errors. An interrupted run is evidence for debugging only. Scoring rejects incomplete, duplicated or mismatched trials.

## How silent turns are scored

Claude Code can insert a synthetic user message after the model ends a turn silently. The next response can describe work that was supposed to stay quiet. Using the final CLI result as the model’s reply would attribute that extra text to the original request.

The runner watches for the provider’s `end_turn` event and an input marked `isSynthetic`. It scores the original response, keeps preambles, and reports the additional text separately as `cliReply`. It blocks further tool calls after the turn ends until the next scripted input. The ledger records `cliReprompts` and `excludedCliCalls`. Usage includes the entire session. A two-turn case keeps the CLI’s earlier history, including any extra response. Check these fields before inferring what a user would see through another provider or BB.

## Scope and limitations

Captain's CLI, configuration, task adapter, review rounds, report tokens and banner records are real plugin code. The Tasks service, Git and GitHub data, checkout, evidence storage and thread operations use test doubles. In the findings cases the fixture exposes the two relevant files through `cat` and `git show`. A brief can be staged through `files` or the Drive command. Background handoffs are recorded and never executed. Each scenario starts a new model context with whatever earlier events the fixture prepared. In the three two-turn cases, the driver keeps the same CLI session and host alive. It sends the second input only after the first result. This tests an amendment after dispatch, a duplicate wake and a changed head after CI. No worker actually pushes, merges or deploys.

The CLI runs from a private temporary directory with only the loopback fixture tool. It has a limit of 18 commands, 18 CLI turns per input and three minutes per trial. The benchmark measures a single decision or short sequence with this tool surface. It does not measure the full BB prompt stack, independent subagent execution, real CI or the live app. Inspect unsupported command attempts before attributing a failure to the prompt.

## Add a case

Pick a decision in `routing.ts`, `reports.ts` or `review.ts`. Seed earlier events through the SDK fixture. Put the user request in `requests.json` or take a real notification from the fixture. Keep the goal, reference actions and assertions out of the model input.

Define the allowed mutations and verify the resulting state and relevant reads. Include a near miss that looks superficially successful, such as the right end state reached before reading the evidence. Prefer a contrasting case where one fact changes the safe action. Run `check` and inspect a development trace before freezing the suite for comparison.
