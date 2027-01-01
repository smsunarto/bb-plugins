---
name: react-doctor
description: Scans React code for security, performance, accessibility and correctness issues. Use when asked to run React Doctor, to triage its findings or its PR comment, or to explain, tune or turn off one of its rules.
---

# React Doctor

`bun run doctor --` runs the version pinned in the root `package.json`. Pass `--no-score` on every scan: it keeps the results on this machine, with no score lookup or share link.

- **To check a change:** list only the issues it adds.

  ```bash
  bun run doctor -- --verbose --scope changed --base origin/main --no-score
  ```

- **To triage the whole repository:** drop the scope. Work through errors first, then warnings.

  ```bash
  bun run doctor -- --verbose --no-score
  ```

- **To audit UI design only:** run `bun run doctor -- design --verbose --no-score`. It covers composition, typography, interaction, accessibility and motion.
- **To explain, tune or turn off a rule:** read [explain.md](references/explain.md).
- **For a slow interaction:** use [bb-plugin-performance](../bb-plugin-performance/SKILL.md), which measures it in bb.

Check each finding against the source before changing code. Fix the real ones in the working tree, and report the ones you leave with the reason.

Done when a repeat scan lists only the findings you chose to leave.
