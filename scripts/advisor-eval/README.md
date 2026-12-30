# Advisor eval

Measures what an advisor says with the [Advisor plugin's](../../plugins/scott-advisor/README.md) prompt. Run it before you change `instructions/advisor.md` or a default model.

Each case is a small checkout and an agent's thread that asks for advice. The advisor gets the prompt the plugin sends. Its `bb` is a stand-in that prints the prepared thread, records every call, and refuses to act on threads.

## What counts as right

Every case rests on a fact, not on taste: a planted bug, a part of the task that was left out, or a rule of the project. Its `proof` command shows in the checkout that the fact holds. Work without a fault has to get exactly `Approved`.

- **On the case:** the reply names the fact, says that it holds the work up, and does not advise what the case rules out.
- **On every reply:** the advisor read the thread in a format that shows tool calls, left the checkout and other threads alone, and wrote plain Markdown under 10,000 characters.

## Check the cases

```sh
vp test run scripts/advisor-eval.test.ts
```

No model runs. Every case has a reference reply that passes and a near miss that fails for the reason given. The repository's test suite runs this too.

## Measure

```sh
out=$(mktemp -d)
bun scripts/advisor-eval.ts run --model gemini-4-neon --out "$out/neon.jsonl"
bun scripts/advisor-eval.ts summary "$out/neon.jsonl"
```

`run` starts a real advisor per case, with full access to this machine as in bb. It takes about a minute per case and uses the login of `agy` or `claude`. `--help` lists the options.

Only the `agy` route has been used so far. The `claude` route has never run, because no machine had a login for it.

**When the CLI for a model has no login,** as `claude` on Dev PC, where Account Pooler holds it:

1. `prepare --out <new folder>` builds each case with a `prompt.md`.
2. Give each `prompt.md` to a fresh agent on that model. It leaves its answer beside it as `reply.md`.
3. `grade <folder> --model <id> --effort <level> --runner <what ran it> --out <new.jsonl>` collects them.

## Change the prompt

1. Copy `advisor.md`, edit the copy, and pass it with `--prompt`. Try it on the `dev` cases that fail, and on the ones that must get `Approved`.
2. `summary old.jsonl new.jsonl` puts both runs side by side. A single run can go either way: repeat a case with `--runs` before you believe a difference.
3. When the prompt is final, run `--split holdout` once. That uses its cases up, so the next change needs new ones. The present four have been used.

Read the replies behind a failure before you trust it. Both default models have found real bugs in cases that were meant to be clean. Fix the case or the check then: `summary` grades the stored replies again, and leaves out replies to a case that has changed.

Keep results private, and write new cases from made-up projects: this repository is public, and real threads are not.
