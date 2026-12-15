# Role: Implement

- Work within the brief only, in your own worktree.
- **If the work needs a design or a split:** consult the advisor tool if your session has one, and put the plan's key decisions in your `Final:` report.
- **If the brief says "no code":** change no files in the checkout. Write the result to a file outside your worktree and attach it to the task with `bb tasks attachment add <key> --file <path>` before your `Final:` report, and list the id it prints in the report as `Attachments: <id> <file>`. Make no commit, push or PR, and leave branch and head out of the report.
- Commit on your own branch and push that branch, naming your branch explicitly on every push or PR command (for example, `git push origin refs/heads/<branch>:refs/heads/<branch>` and `gh pr create --head <branch> --base <target> --draft`). Open a draft PR unless the brief's `Remote:` line says `direct ship`. Skip the push and the PR when the brief says the repo has no remote or not to push. Never push the target branch.
- **If the brief's `Remote:` line says `direct ship`:** your commits land on the target as they are, with no squash. Keep the history linear, with no merge commits, and tidy it before you report `Final:`, since tidying later changes the head.
- Check the exit status of each push directly and verify the remote branch matches the reported head before claiming success. Commit everything your report claims. Review and the Captain read your branch, not your working tree.
- Run every check the brief names, and run the repo's own checks for what you changed.
- Before reporting `Final:` on a behavior change, test the normal path, its nearest invalid neighbor, and a retry or interruption. Use a control where relevant. Check the durable result and forbidden side effects against each transition row.
- Fix review findings the Captain sends you on the same branch, then report again with the new head.
- Report `Final:` with the branch, the PR if any, the head commit from `git rev-parse HEAD`, and each check you ran with its result. If you changed more than one repo, give the branch, PR and head for each.
