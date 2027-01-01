# Source Control

One **Change** per branch: the checkout's state from the host that has it, and its GitHub pull request from a site with a signed-in `gh`, shown the same way on every bb surface.

- **Branches:** The thread follows the checked-out branch. Use a separate Git worktree for each concurrent task. Synthetic workspace heads are read-only.
- **Local facet:** read on the thread's own checkout host with plain git.
- **Shared checkouts:** a folder bb did not make for the thread shows on that thread only while its branch holds work from the thread's own event log: a file it edited that is still uncommitted, or a commit or new branch git printed while one of its commands ran. What a command asked for does not count, so a quiet commit or branch is missed until the thread edits a file or pushes the branch for the first time. A branch once matched stays the thread's; the default branch is the thread's only while its own edit or commit is there. Without a match, commits, pushes, Create PR and pull request writes from the thread are refused too. An uncommitted file changed only through the shell is missed too.
- **Forge facet:** read with `gh` on the bb server when it is signed in, otherwise on the checkout's host.
- **Freshness:** a thread's Change is read while its tab is visible, and at the end of each of its turns. Each facet keeps its last good value and is labelled with when it was read and what is wrong now. The Review list stays fresh in the background; see [Background refresh](#background-refresh).
- **Header icon:** the thread header button shows its git-branch icon on bb 0.51 and later; bb 0.50 draws its label only.

### Background refresh

One service (`src/server/keep-fresh.ts`) reads the Review list's sources for as long as the plugin runs, whether or not the page is open. The page draws the stored rows and reads nothing itself; opening it only shortens the waits below, counted from the opening. There is no setting.

| Source                               | No page open                           | Page open                        |
| ------------------------------------ | -------------------------------------- | -------------------------------- |
| Each account's pull requests         | every 2 min                            | every 1 min                      |
| Each checkout on a connected machine | every 5 min, and after each turn in it | every 1 min, and on file changes |
| Which accounts are signed in         | every 5 min, or 2 min with none        | same                             |

- **GitHub budget, per account and hour:** 30 list reads idle, 60 with the page open, at 3 of GitHub's 5,000 hourly GraphQL points each. GraphQL has no conditional requests, and a separate "anything new?" query would save about 1% of the allowance.
- **Read ahead** (`src/server/read-ahead.ts`)**:** when the list shows news on a pull request, its header, checks and review threads are read before anyone opens it: those waiting for your review first, then your own. At most 60 calls an hour per account, and one costs a point. Files, commits, the conversation and the guide still load on opening.
- **Backing off:** a refused account waits 5 minutes, doubling to 30, and at least until GitHub's own reset time. A failed call waits 2 minutes, doubling the same way. An open page waits at most 5 minutes, unless GitHub gave a time.
- **One reader each:** accounts are read one at a time, at least 5 seconds apart, and each machine's checkouts one at a time under the plugin's shared limit. A disconnected machine is never called, so a sleeping one is not woken.
- **After a reload or the machine's sleep:** waits count from the stored read, so a reload repeats nothing and an overdue source is read at once.

### Composer PR link

The PR links content script adds a CSS rule because the segment API cannot hide another segment's summary. It depends on bb's context row markup (d021dc15). The two plugin roots must be siblings, and the built-in PR anchor must sit directly inside the summary group. Source Control hides that anchor only when its own `data-sc-strip-pr` link in the same row has the exact same GitHub PR URL. If a branch is reused and the two reads disagree, both links stay visible. Merge and Mark ready stay with bb. If the markup changes, check the fixture in `composer-strip-layout.test.tsx` against the new bb version.

### Git agent behavior

- `source_control_worktree_base` reads the current checkout for agents starting work in a new worktree on the same machine. A requested ref wins. Dependent work uses the local branch under `refs/heads/`. Independent work keeps the BB default so warm worktrees stay eligible. The tool also returns the remote target for plain Git when known. Creating the thread or checkout remains a separate action.
- `source_control_share_change` accepts `owned: true` to recover PRs for the thread. Share ordered `targets` to establish merge order. Source Control uses completed command events with a PR URL from `gh pr create` or `gh pr edit`, and branch pushes when the destination and printed revision match a PR. It can miss quiet commands, renamed forks, old logs and heads that moved before the lookup. Use `takeOver: true` on a PR target when taking responsibility for that work. Reading a PR, reviewing it and watching CI do not establish ownership.
- The [Git evals](../../scripts/git-eval/README.md) cover checkout and push safety, CI waits, stack ownership and worktree bases.
