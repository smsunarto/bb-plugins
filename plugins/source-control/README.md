# Source Control

One **Change** per branch: the checkout's state from the host that has it, and its GitHub pull request from a site with a signed-in `gh`, shown the same way on every bb surface.

- **Branches:** The thread follows the checked-out branch. Use a separate Git worktree for each concurrent task. Synthetic workspace heads are read-only.
- **Local facet:** read on the thread's own checkout host with plain git.
- **Forge facet:** read with `gh` on the bb server when it is signed in, otherwise on the checkout's host.
- **Freshness:** the server reads a thread only while its tab is visible, keeps each facet's last good value, and labels it with when it was read and what is wrong now.
- **Header icon:** the thread header button shows its git-branch icon on bb 0.51 and later; bb 0.50 draws its label only.
