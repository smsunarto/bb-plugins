Merge `CLAUDE.md` into `AGENTS.md` in {{path}}, so every agent reads the same instructions.

Claude Code reads only `CLAUDE.md`; other agents read only `AGENTS.md`. Today each misses what the other file says.

1. Read both files. Follow a symlink to its target; if one file links to the other, stop and say so.
2. Move every instruction that is only in `CLAUDE.md` into the matching section of `AGENTS.md`. Keep its wording. Where both files cover a point, keep one version. Where they contradict each other, keep the `AGENTS.md` version and list the conflict in your reply.
3. Replace `CLAUDE.md` with the single line `@AGENTS.md`, which makes Claude Code read that file. Below it, keep only instructions that name a Claude-only feature, such as hooks or slash commands.
4. Check that every instruction from the old `CLAUDE.md` is now in one of the two files.

Change only these two files. Do not commit.

Finish with what moved, what you dropped as a repeat, and any conflicts.
