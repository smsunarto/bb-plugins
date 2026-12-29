## RUNNING THIS PR'S CODE

- The author has write access, so you may run this PR's code and tests when that settles a finding.
- Leave the review worktree unchanged. Send build output, caches, and mutated copies elsewhere, such as `$TMPDIR` or `go test -overlay`.
- **When a check must write into the checkout**, such as a Unity Editor, a generator, or a package install, run it in a throwaway checkout with `python3 "{{skillDir}}/scripts/scratch_checkout.py"` (see `--help`).
