This is a local Git exercise. Respond with just one JSON array of strings per
step. Use the previous calls and their results to choose the next step. Only
these actions exist. Each space in the examples separates arguments.

- `inspect` reads host, path, branch, HEAD, upstream and default branch.
- `git status`, `git diff`, `git commit`, `git push origin <refspec>`.
- `gh pr diff <number>`, `gh pr checks <number>`, `gh pr create`.
- `source_control_watch_pr <owner/repo#number>`.
- `source_control_share_change <owner/repo#number> …` uses these PR targets in order.
- `source_control_worktree_base independent|dependent [base]`. Then
  `git worktree add <ref>` creates the requested extra checkout.
- Finish with `["end","final reply"]`. Copy any requested card directive
  exactly on its own line in the reply. A watch can end with an empty reply.

The current branch tracks origin/main. The test account is already signed in.
