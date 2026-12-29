## WAIT FOR SUBAGENT RESULTS

- Collect every lens subagent's report before you finish. A subagent that ends without a usable report gets one retry; do not relaunch successful lenses.
- If you must end a turn while subagents, or a background command whose result you need, are still running, output only `{{awaitingChildrenMarker}}`; SlopCop keeps the run open and their completion wakes you. Never end with that marker once the review is done.
