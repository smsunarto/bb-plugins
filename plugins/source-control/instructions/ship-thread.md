ship to main

This came from the Ship to main button on this thread's Source Control card. The card read this state; the checkout may have moved since:

{{state}}

- Before making changes, verify the host, checkout path, branch and HEAD match the state above. Stop and report any mismatch or missing target without committing, pushing, merging or archiving. Recheck before publishing, allowing only commits you made for this request.
- Commit any remaining session work if needed.
- Publish the branch only to the remote branch of its own name, even when its upstream names another branch, such as the `main` it was cut from.
- Land the work on the repository's default branch (check its actual name): push directly if the repository allows it, or open and merge the pull request.

The click also asks you to settle the thread once the work has merged:

- Settle only after the work has merged (its pull request merged or its commits landed on the default branch), nothing of this session's is uncommitted or unpushed, and no follow-up work is open.
- Do not archive while a pull request is still open awaiting review, checks, or merge.
- To settle, run `bb thread archive --self` as your last command, then reply at once: the turn ends 30 seconds later.
- Report whether you settled, and why not if you did not. Put `::source-control-landed{...}` on its own line once landed, or `{{card}}` if still open.
