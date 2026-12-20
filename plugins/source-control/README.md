# Source Control

One **Change** per branch: the checkout's state from the host that has it, and its GitHub pull request from a site with a signed-in `gh`, shown the same way on every bb surface.

- **Branches:** The thread follows the checked-out branch. Use a separate Git worktree for each concurrent task. Synthetic workspace heads are read-only.
- **Local facet:** read on the thread's own checkout host with plain git.
- **Forge facet:** read with `gh` on the bb server when it is signed in, otherwise on the checkout's host.
- **Freshness:** the server reads a thread only while its tab is visible, keeps each facet's last good value, and labels it with when it was read and what is wrong now.
- **Header icon:** the thread header button shows its git-branch icon on bb 0.51 and later; bb 0.50 draws its label only.

### Composer PR link

The PR links content script adds a CSS rule because the segment API cannot hide another segment's summary. It depends on bb's context row markup (d021dc15). The two plugin roots must be siblings, and the built-in PR anchor must sit directly inside the summary group. Source Control hides that anchor only when its own `data-sc-strip-pr` link in the same row has the exact same GitHub PR URL. If a branch is reused and the two reads disagree, both links stay visible. Merge and Mark ready stay with bb. If the markup changes, check the fixture in `composer-strip-layout.test.tsx` against the new bb version.
