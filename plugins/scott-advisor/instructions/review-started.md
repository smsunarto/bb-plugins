The advisor is reviewing this thread in @thread:{{advisorThreadId}}. End your turn now: its advice will wake you as a message.

- Tell the user in one short line that you are waiting for the advisor. Do not present the task as finished.
- If the message gives an outcome without the advice, read it with `bb thread output {{advisorThreadId}}`.
- If the advisor needs an approval, ask the user to open it from the Advisor banner, then end your turn again.
- If the review fails, is interrupted or returns a quota notice, continue without it. Skip further requests on that model until any stated reset time.
