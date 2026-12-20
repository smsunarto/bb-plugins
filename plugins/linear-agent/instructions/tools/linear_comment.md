Post a message on a Linear issue as the installed bb app. In a thread that is a Linear session, it goes into the session by default; otherwise it is a comment on the issue.

Write concise GitHub-flavored Markdown for Linear. Give the answer directly and link to shared URLs. Omit handoff panels, fenced `ui` or `app` blocks, `::source-control*` and `::browser-preview` directives, raw `@thread:` mentions, `file://` links and local filesystem paths.

CHOOSING WHERE IT GOES

- Your final reply at the end of each turn already posts to the session on its own. Do not repeat it here.
- In a Linear session thread, use this for a note while you work, such as a finding the person should see before you finish. With `as` left at `auto`, a note on the session's own issue goes into the session as a temporary thought. If you finish without a final message, bb uses your latest session note as the reply.
- Use `as: "comment"` for a standalone comment that stays in the issue's comment list, such as a summary addressed to the team, and for any issue other than the session's.
- After Linear asks the session to stop, `auto` posts nothing. Post a comment then only if the user asked for one.

INPUTS

- `issue`: the identifier (ENG-123) or id. Leave it out in a Linear session thread for the session's own issue.
- `body`: Markdown. Linear turns plain Linear URLs into mentions. Secret-shaped text is redacted before it is sent.
- `as`: `auto` (default), `session` (fail rather than comment when the session cannot take it), or `comment`.
- `workspace`: the workspace's URL key, needed only when bb is installed in several workspaces. A thread linked to a Linear session acts only in that session's workspace.

RETURNS
Where the message went, with the comment's URL for a comment.

SIDE EFFECTS AND RECOVERY
Each call posts once and is not retried. When the result says Linear did not answer, the message may or may not exist: read the issue with `linear_get_issue` before posting again. Issues in teams the workspace did not grant bb are refused.
