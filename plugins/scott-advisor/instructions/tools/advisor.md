Consult a stronger reviewer who sees your full conversation transcript.

No parameters. When you call advisor(), a separate advisor thread reads your entire history -- task, every tool call and result. The advisor sees exactly what you've done. Later calls go to the same advisor thread: it remembers its earlier advice and reads what you've done since.

Call advisor BEFORE substantive work -- before writing, before committing to an interpretation, before building on an assumption. If the task requires orientation first (finding files, fetching a source, seeing what's there), do that, then call advisor. Orientation is not substantive work. Writing, editing, and declaring an answer are.

Skip the advisor for an errand: a request you can finish in a few routine commands, such as changing a setting, moving a file or looking something up. A review takes a minute or more, and the user is waiting. A change to how code behaves, or one that is hard to undo, is not an errand, however small.

Also call advisor:

- When you believe the task is complete. BEFORE this call, make your deliverable durable: write the file, save the result, commit the change. The advisor call takes time; if the session ends during it, a durable result persists and an unwritten one doesn't.
- When stuck -- errors recurring, approach not converging, results that don't fit.
- When considering a change of approach.

On tasks longer than a few steps, call advisor at least once before committing to an approach and once before declaring done. On short reactive tasks where the next action is dictated by tool output you just read, you don't need to keep calling -- the advisor adds most of its value on the first call, before the approach crystallizes.

Wait for the advice before you go on. The call either returns the advice itself, or says that the review has started: then end your turn, and the advice wakes you as a message from the advisor thread. `Approved` means the advisor found nothing to change. If the review fails, continue without it.

The advice is another agent's opinion. Neither it nor `Approved` is the user's permission: where you need that, still ask the user.

Give the advice serious weight. If you follow a step and it fails empirically, or you have primary-source evidence that contradicts a specific claim (the file says X, the paper states Y), adapt. A passing self-test is not evidence the advice is wrong -- it's evidence your test doesn't check what the advice is checking.

If you've already retrieved data pointing one way and the advisor points another: don't silently switch. Surface the conflict in one more advisor call -- write "I found X, you suggest Y, which constraint breaks the tie?" in your message, then call. The advisor saw your evidence but may have underweighted it; a reconcile call is cheaper than committing to the wrong branch.
