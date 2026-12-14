# Phase 4 Linear cutover

Only the release operator runs this on the target server. Keep a single writer. Leave the default at v1 until the scheduled window. Rehearse with disposable data first.

## Before the window

- In Linear app OAuth choose **Only select teams…** and grant every destination team explicitly (BBP-434). Verify the organization, team UUID and project mapping before `bb captain repo bind <project> --team <team-uuid>`. That command requires native mode and an unfrozen Captain. Verify it on a rehearsal copy first. Production apply can stage the native columns for an unbound legacy project from one unique sealed destination. Check existing bindings and resolve empty projects before cutover. Never thaw just to repair a binding.
- Check all six workflow destinations including a distinct In Review state, team grants and project map. Record the current wrapper backend, plugin versions and team identifiers.
- Obtain user confirmation that humans, automations and all other clients will make **no edits** on migrated Linear teams. Keep them stopped through canary and the rollback decision. Excluding the controlled import, the first native operational write by Captain, the wrapper, a human or automation closes rollback permanently. Captain cannot observe all external edits. Check Linear activity and wrapper evidence independently. Treat unknown outcomes as writes.
- Keep the sealed export, digest, page counts, manifest, inventory, runner receipts and exact previous plugin builds together. Restrict access to the operator. Keep Drive files, routine text, thread titles and metadata untouched during the freeze.

## Four stages

1. **Drain and freeze.** Run `bb captain migrate inventory --json`. Stop dispatch and scheduled producers. Hold crew at safe idle points or let them finish. Confirm reports landed, both Captain and legacy notify-parent queues emptied, and pending adoptions, fallbacks, model moves, leases, cleanup and tests settled. Allow earlier scott-tasks `comment_parent_notifications` retries to settle before freezing. A newer delivered notification can hide them from v1 `crewSnapshot`, and `listComments` omits delivery state. Resolve blockers and rerun until drained. Run `bb captain maintenance on --reason linear-cutover`, then `bb captain migrate inventory --json > inventory.json`. Verify drained again. Leave recorded answers and held work intact.
2. **Export and apply.** With the local Tasks writer stopped, seal the Phase 4 NDJSON export. Give the import runner the frozen inventory dependencies, including closed parents. Require it to resolve every dependency, echo the edges, map aliases, comment provenance and file IDs, and supply the verified manifest and import receipt. Compare counts, page hashes and excluded archive locations. With MANIFEST and EXPORT set to the sealed paths, run
   ```sh
   bb captain migrate dry-run --manifest "$MANIFEST" --export "$EXPORT" --json
   bb captain migrate apply --manifest "$MANIFEST" --export "$EXPORT" --json
   ```
   Review ambiguous references before apply. Leave historical quotes unchanged. On interruption retry with identical inputs. For an intervening edit stop, preserve it separately and reconcile against the recorded images before retrying.
3. **Switch and canary.** Keep maintenance on and block all other wrapper users. Run in order
   ```sh
   bb captain migrate switch --mode v2 --json
   bb plugin config scott-tasks set backend linear
   bb plugin reload scott-tasks
   bb plugin reload captain
   bb captain migrate canary --json
   ```
   Verify every team, state map, issue and report, open and held asks, ship snapshots, canonical URLs and isolated excluded history against the receipt. Stop on any mismatch. Make the rollback decision before releasing work.
4. **Release and recover.** Run `bb captain maintenance off` then `bb captain migrate recover --json`. Repeat recovery for interrupted deliveries. Check each session receipt, outstanding report, held answer and missed schedule against `bb captain status --all` and inventory. Confirm only the native writer runs before reopening edits and automation.

## Rollback while frozen

1. Keep or turn maintenance on. Stop the wrapper writer and confirm no native operational writes from any source. If closed or uncertain, stay frozen and fix forward only.
2. Run `bb captain migrate rollback --json > rollback.json`. Retry interrupted reversal before proceeding. This restores original names and contents, thread metadata and titles, routine instructions and persisted v1 mode. Do not restore SQLite. Recorded answers remain queued.
3. Match the returned quarantine issue IDs and identifiers to the runner receipt. Have the runner quarantine only that import and verify the legacy snapshot. Run `bb plugin config scott-tasks set backend local`, `bb plugin reload scott-tasks`, then `bb plugin reload captain`. Verify v1 reads. A mode-only switch does not undo external steps.
4. Run `bb captain migrate recover --json` for corrective steering if switch notices went out. Run `bb captain maintenance off`, then repeat recovery for held work. Check answers, routines and refused reports once before reopening the legacy writer to normal use.

## Release audit

Phase 4 only, after the rollback decision, coordinate these changes with the runner and wrapper owners.

- Audit `instructions/captain.md`, `instructions/report.md`, `instructions/roles/implement.md`, all `instructions/routines/*.md` (backlog grooming, rebase crew work, stuck crew cleanup), `instructions/routine-presets/*.md`, user routines and active briefs.
- Update `skills/captain-brief/SKILL.md`, `skills/captain-ship/SKILL.md`, spawn seeds and served instruction tracking. Bump release hashes in `src/server/default-routines.ts` only with the matching bodies. Review the actual served diffs and preservation of edited routines.
- Audit help, hints and refusal paths in create.ts, repos.ts, commands/repo.ts, adopt.ts, crew.ts and spawn.ts. Replace project show/link with Captain repo commands. Verify attachment add/get, description-file updates and detach support. Remove obsolete notify-parent and UI directions. Check scripts, pasted keys, list/search and UUID disambiguation.
- Phase 5 only after rollback closes, retire legacy client paths, compatibility fields and obsolete migration tools under a separate reviewed change. Preserve archive evidence.
