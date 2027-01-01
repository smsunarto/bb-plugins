# Advisor

Gives agents an `advisor` tool, modelled on the one built into Claude Code. A second model reads the agent's thread and answers with advice or `Approved`.

For substantive work, the agent saves the result locally and asks for a closing review before handoff and, when feasible, before publication. It asks early when the scope is unclear, a design choice has lasting consequences, constraints are tight or an action is hard to undo. It also asks when stuck or when new evidence changes the decision.

Reviews carry across messages and restarts. The agent verifies routine corrections and successful releases directly.

- **The advisor is a bb thread:** a hidden child of the agent's thread, started in its checkout and with its permission mode. It reads the transcript with `bb thread log`, and may read code and run checks.
- **It is told not to edit.** That is an instruction, not a lock: with full access it could.
- **Each thread keeps one advisor.** Later calls go to the same advisor thread, which reads what was added since. When the agent moves to another checkout, the advisor is told where, and works there too.
- **A new advisor thread starts** when you pick a model from another provider, or when the agent moved to another machine or away from a checkout that has since been deleted.
- **It stays out of the sidebar.** A banner above the thread's message box opens it in the side panel, where you can also write to it.

## While the advisor works

| The agent's thread                                                                | What the call does                                                                                     |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| **You drive it:** a top-level thread started in bb or in T3 Composer              | Returns at once, and the agent ends its turn. bb wakes it with the advice.                             |
| **Something waits for it:** a subthread, or a thread another plugin runs a job in | Stays open and returns the advice. An idle thread would look finished to its parent or to that plugin. |

- **A paused thread is not reported as done:** no unread mark or push, no sound from Kitchen Sink, and GTD Sidebar lists it under Waiting. When you write to it meanwhile, its answer is announced as usual.
- **An open call lasts four minutes at most,** because bb's machines may drop a call that is silent for five. A longer review takes several calls, and the agent is told to call again.
- **When a review fails or you stop it,** the agent goes on without it. The banner says so, and never shows it as approved.
- **When Antigravity returns a quota notice,** the banner shows a failed review. If the notice includes a reset time, further calls to the same advisor on that model return immediately until then. The provider does not identify the account, so other threads and models can still ask for advice.
- **When the advisor needs an approval,** the banner asks you for it.
- **Writing to the advisor of a paused thread** also wakes the agent with the answer, as with any bb subthread.

## The banner

It appears with a thread's first review and then stays. It shows that the advisor is reviewing, or how the last review ended and when: a summary of the advice in one line, `Approved`, or why there was none.

GPT-6 Luna writes the summary through Account Pooler's route for plugins. When the pool has no Codex account, the banner shows the first line of the advice.

## Settings

Settings → Advisor lists every agent with its advisor's model and a switch. Claude Code starts with Fable 5.2 and Codex with Gemini Neon. Other agents start without one.

- **A new model** applies from the next review.
- **Turning an advisor on or off** applies when the agent's session next starts.
- **Claude Code's own advisor** is off while it has one here (`CLAUDE_CODE_DISABLE_ADVISOR_TOOL`).

## Prompts

`instructions/` holds all text that agents read, and Agent Instructions → Plugin prompts edits it. The tool's description, its thread instructions and the advisor's instructions are adapted from Claude Code's advisor. What differs:

- **For the agent:** a separate thread reads its transcript, instead of the transcript being sent along. The call may end the turn, so it is told to wait for the advice. A question for the advisor goes in a message before the call, since the advisor sees nothing the transcript leaves out. The advice reaches it as a message, so it is told that neither advice nor `Approved` is your permission for anything. It skips opening reviews for straightforward work and skips reviews entirely for routine errands.
- **For the advisor:** how to read the transcript and find what its log leaves out, that it may run checks but must not edit, that the project's rules come before its own caution, that its earlier advice is in its own thread, and to reply `Approved` when nothing needs to change.

Before you change the advisor's instructions, [run its benchmark](../../scripts/advisor-eval/README.md).

The guidance on when to call is in both `tools/advisor.md` and `tools/advisor.instructions.md`, as in Claude Code. Change both: a test compares them.

## Limits

- Hidden threads and advisors do not get the tool.
- bb nests threads four deep, so a thread at the fourth level has no advisor. The call says so.
- The advisor's process is stopped after each review to free its memory. An agent that cannot restore a session then forgets its earlier advice, but finds it in the transcript.
