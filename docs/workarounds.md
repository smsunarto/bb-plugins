# bb workarounds

Plugin code that compensates for a bb defect is registered in `workarounds.json`, so a bb upgrade can retire it. `scripts/workarounds.ts` documents the format; `scripts/workarounds.test.ts` fails on an unregistered or unbalanced marker.

- **When adding one:** add an entry with the defect, `verifiedOn` (the bb version), owned `files`, a `probe`, `afterRemoval` commands, and a `verify` step. Fence code in shared files with `workaround:<id> begin` / `workaround:<id> end` comment lines. A design choice, such as matching another app's motion, is not a workaround.
- **Probes:** `fixed` is a regex for a positive sign of bb's fix; `needed` is one for the defect. Leave either `null` rather than guess.
- **After a bb upgrade:** run `vp run workarounds check`. For each `fixed` entry, run `vp run workarounds remove <id>` and then its `verify` step. For `unknown` entries, run the `verify` step against bb without the workaround before removing it. Update `verifiedOn` for entries that are still needed.
