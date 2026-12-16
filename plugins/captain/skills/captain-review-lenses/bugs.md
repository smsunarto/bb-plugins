# Lens: Bugs

Find defects the change introduces, with steps to reproduce each.

- Independently probe each transition row in the brief. Exercise the normal path, its nearest invalid neighbor, and a retry or interruption, with a control where relevant. Check the durable result and look for the forbidden side effect after each event.
- Check boundary and invalid inputs reachable in normal use: empty, missing, duplicate, concurrent, and malformed.
- Trace failure paths: a call that throws, times out or returns partial data. Check that errors surface and state stays consistent.
- Look for races between concurrent actors on the same file, row, branch or key.
- Check retries and reruns: running the operation twice, or after a crash halfway, must reach the same end state.
- For each finding, give the file and line, a trigger reachable in normal use, the wrong result, and the steps or test that shows it. Drop anything you cannot reproduce or trace, and drop unreachable setups or list rare edge cases separately as follow-ups rather than blocking findings.
