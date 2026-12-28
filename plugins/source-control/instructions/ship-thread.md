ship to main

This came from the Ship to main button on this thread's Source Control card. The card read this state; the checkout may have moved since:

{{state}}

- Before making changes, verify the host, checkout path, branch and HEAD match the state above. Stop and report any mismatch or missing target without committing, pushing or merging. Recheck before publishing, allowing only commits you made for this request.
- Commit any remaining session work if needed.
- Publish the branch only to the remote branch of its own name, even when its upstream names another branch, such as the `main` it was cut from.
- Land the work on the repository's default branch (check its actual name): push directly if the repository allows it, or open and merge the pull request.
- Leave the thread open: do not archive or settle it, even if an earlier ship message or a saved memory says to. The human settles it from the Landed card after reading your reply.
- Report what landed and what is still open: unlanded work, checks you could not run, and questions for the human. Put `::source-control-landed{...}` on its own line once landed, or `{{card}}` if still open.
