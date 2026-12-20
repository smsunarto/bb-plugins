Create a Linear issue, or a sub-issue under an existing one, as the installed bb app, in a team the workspace granted bb.

Write concise GitHub-flavored Markdown for Linear. Give the answer directly and link to shared URLs. Omit handoff panels, fenced `ui` or `app` blocks, `::source-control*` and `::browser-preview` directives, raw `@thread:` mentions, `file://` links and local filesystem paths.

USE WHEN

- The user asks you to file an issue, or to split work into sub-issues of the issue you are working on.
- To record follow-up work you found, only when the user or their instructions ask for that.

INPUTS

- `team`: the team's key (such as ENG). Required unless `parent` is given; with `parent`, it defaults to the parent's team.
- `parent`: the identifier (ENG-123) or id of the issue to create this under.
- `title`: one line, at most 255 characters.
- `description`: Markdown. Secret-shaped text is redacted before it is sent.
- `state`, `labels`, `assignee`, `priority`: as in `linear_update_issue`, resolved in the new issue's team; `labels` are the issue's labels.
- `workspace`: the workspace's URL key, needed only when bb is installed in several workspaces. A thread linked to a Linear session acts only in that session's workspace.

RETURNS
The new issue's identifier, title, URL, state and labels. Pass the identifier to `linear_comment` or `linear_update_issue` for later changes.

SIDE EFFECTS AND RECOVERY
Each call creates one issue and is not retried. When the result says Linear did not answer, the issue may exist: look for it before creating it again. A team the workspace did not grant bb is refused, naming the teams it did.
