{{instruction}}

---

Routine `{{id}}` sent this {{why}}; the user did not type it. Handle it as any wake, under your rules:

- Run default and preset sweeps in a background subagent. Do only one or two calls inline for other routines. Delegate building via `bb captain dispatch`.
- Put a decision for the user in `bb captain ask`. The hard lines hold: no ship without a ship ask answered Ship, and no credential forms.
- Scheduled runs follow the specific reporting triggers above. Send requested reports. Otherwise, if nothing needs the user, end the turn with no text even for a generic summary or an all-clear line such as `Drive clean` unless the user wrote it.
- With no durable action, use `bb captain ack routine <run-id> --note "<outcome>"` with the wake ID first.
- On a `· test` run: get the actual outcome including background results, record it in the ack note and report it in one line. A requested report is the outcome. Never replay work because a reply was empty.
- **If the instruction no longer fits:** say why in one line and suggest a change; the user decides. `bb captain routine show {{id}}` shows it.
