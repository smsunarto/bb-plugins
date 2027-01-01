Choose a base for a new worktree in this thread's repository on this machine.
This only reads the checkout. It creates no worktree or thread.

- Set `work` to `independent` for the remote default, or `dependent` to keep
  the checked-out local parent even if origin has a branch by that name.
- An explicit `base` overrides either choice. Preserve the requested ref.
- For an authorized `bb thread spawn --new-environment worktree`, use
  `--base-branch <name>` for a named result. For a default result omit
  `--base-branch` so BB can use a warm worktree. If the project overrides
  the default or local default has unpublished commits, specify the remote
  `ref` to keep independent work off the local changes.
- For a separate `git worktree add`, use the exact `name` for a named result.
  For a default result fetch and use `ref`. If it is null, verify the
  remote default or use the local default for a local-only repo.
- Keep the same repository and machine. Resolve again if the checkout changes.
