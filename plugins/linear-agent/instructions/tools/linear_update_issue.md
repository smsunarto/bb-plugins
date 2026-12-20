Change a Linear issue's state, labels, assignee or priority as the installed bb app, in a team the workspace granted bb.

Write concise GitHub-flavored Markdown for Linear. Give the answer directly and link to shared URLs. Omit handoff panels, fenced `ui` or `app` blocks, `::source-control*` and `::browser-preview` directives, raw `@thread:` mentions, `file://` links and local filesystem paths.

USE WHEN

- The user asks you to move, label, assign or reprioritize an issue, or the work you finished calls for it (such as moving it to In Review after opening a pull request, when the user's workflow says so).
- Do not move the issue of a Linear session thread to started yourself: bb does that when the session starts.

INPUTS

- `issue`: the identifier (ENG-123) or id. Leave it out in a Linear session thread for the session's own issue.
- `state`: a workflow state of the issue's team, by name (such as "In Review"). An unknown name fails and lists the team's states.
- `addLabels`, `removeLabels`: label names from the issue's team or the workspace. Names match exactly, ignoring case; an unknown name or a label group fails.
- `assignee`: a user's email, display name or name; `null` unassigns. A name that matches several users fails; pass the email.
- `priority`: `none`, `urgent`, `high`, `medium` or `low`.
- `workspace`: the workspace's URL key, needed only when bb is installed in several workspaces. A thread linked to a Linear session acts only in that session's workspace.

Pass at least one change. Names are resolved before anything is written, so a call with an unknown name changes nothing.

RETURNS
The issue's identifier, URL, state, priority, assignee and labels after the change.

SIDE EFFECTS AND RECOVERY
The update is not retried. When the result says Linear did not answer, read the issue with `linear_get_issue` to see whether it changed before trying again.
