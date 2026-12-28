# Captain

Captain makes a bb thread a long-lived director. It has its own Drive, rules and repos, and runs crew threads on Linear issues, its tasks. The user sees a banner above the Captain's composer (Needs you, Running, Updates), an Overview tab beside the thread, a crew menu under the thread header, a Captains shelf with a Needs you count in the sidebar, a Stopped strip on crew they stopped, `Adopt into Captain…` in thread menus, and Captain settings. Everything else goes through `bb captain …`.

## Sub-features

Started and kept:

- `captain-new` starts a Captain with `bb captain new` or the sidebar's `New Captain` dialog, or converges the live one with that name.
- `captain-switch-model` moves an idle Captain, its Drive and its queue to another provider and model.
- `captain-sidebar` lists Captains on their own shelf with a Needs you count, keeps Settle and Snooze disabled, and hides one into a `Shelved` group.
- `captain-repos` adds, binds and removes repos, each with a Linear team or unbound.
- `captain-archive` releases the crew, archives the Captain and pauses its routines.

Needs the user:

- `captain-banner` shows up to three tabs, each only while it has items, or `All clear`. A closed row reads icon, title, task, how it stands, button, X. One row opens at a time, in place, and a lone item opens by itself.
- `captain-row-buttons` names the next step on each Needs you row: `Ship`, `Review`, `Answer`, `Start` or `Resume`, `View`, `Open`, `Retry`.
- `captain-answer` answers from the banner, the Overview or `ask resolve`, and tells the Captain.
- `captain-plan` shows a plan in a `Plan` side-panel tab and takes Approve, Request changes with feedback, or Hold.
- `captain-steps` walks guided steps one at a time and answers with their outcomes.
- `captain-dismiss` takes any item off the banner; `captain-snooze` hides it until a time.
- `captain-ship` ships a ready change from its row, or all of them with `Ship <n> ready`. <!-- unverified: needs a pull request on GitHub -->
- `captain-stray-press` drops the second press of a double tap, and a press just after rows moved.

Crew and tasks:

- `captain-overview` has `Needs you`, `Tasks`, `Routines` and `Drive` sections. Tasks are grouped by who acts next: `Working`, `With the Captain`, `Ready to ship`, `Stopped`, `Not started`, `Parked follow-ups` (folded). A task in Needs you is listed only there.
- `captain-adopt` brings an existing thread into the crew from its menu or `dispatch --thread`.
- `captain-tell` steers crew, and adds rules to `CREW.md`.
- `captain-stopped` leaves crew the user stopped alone until the user continues it.
- `captain-split` opens crew beside the Captain on desktop, from Overview, Running and the crew menu.
- `captain-reports` posts crew milestones and reports, and wakes the Captain on a report.

Kept in the background:

- `captain-drive` lists Drive files as cards and reads and writes them from the CLI.
- `captain-routines` runs scheduled messages, from Overview or the CLI. A new Captain starts with four default ones.
- `captain-settings` edits each role's model ladder and each Captain's icon.
- `captain-maintenance` freezes task writes on the whole server, and recovers after.
- `captain-instructions` gives Captains and crew their text and skills, and sends live threads a diff when a plugin update changes it.
- `captain-check` wakes a Captain for crew stalled 15 minutes and restarts rate-limited crew on the next rung. <!-- unverified: needs a 15-minute wait or a real rate limit -->

## How to get to it (user POV)

- **Start a Captain:** choose `New Captain` in the sidebar rail's `More` menu, or run `bb captain new --name <name> --repo <project> [--team <key> | --unbound]`.
- **Its thread:** choose its row on the sidebar's `Captains` shelf. While its crew waits on a question, the row sits on `Next Action` instead.
- **Overview:** choose the `Overview` icon in the banner, `Overview` under the thread header while the side panel is closed, or the side panel's `Show overview panel` button. On a phone, where the banner has no icon, use the header.
- **Crew:** choose `<n> crew` under the Captain's header, or the clock or arrow on a Running or Overview row. A crew thread's `Back to <Captain>` returns.
- **Adopt, Hide:** right-click a row, focus it and press `Shift+F10`, or open the header's `Thread actions`. `Adopt into Captain…` is on ordinary threads while a Captain is live; `Hide` and `Unhide` are on Captains.
- **Settings:** `/settings/plugins/captain`, sections `Task links` (not on a phone or in the native apps), `Crew models` and `Captain icons`.
- **CLI:** `bb captain --help` lists every command, and `bb captain <command> --help` its options. Add `--json` for `{ ok, results }`, or `{ ok: false, error, blockers }` with exit 1.

## Driving it with agent-browser

Preconditions:

- **Doctor.** It passes with `--plugin captain --plugin scott-tasks --plugin gtd-sidebar`.
- **Nothing here reaches the user's Linear or costs a turn.** The instance holds no Linear or provider login. `bb captain new` always starts on Claude Code, whose first turn fails as not logged in, and setup then moves the Captain to a local agent. If a login was provisioned on this instance, skip `new`.
- **Local agent.** Register linear-agent's scripted agent as in [SKILL.md](../SKILL.md) **Free agent turns**, with these values. It answers `Done: <last line>`; a last line of `[slow 60]` keeps the turn running and `[ask]` asks the user a question.

  ```bash
  {id: "verify-script", displayName: "verify script (local, no model)",
   command: "<repo root>/plugins/linear-agent/scripts/fake-agent.mjs", env: {FAKE_AGENT_LOG: "<$EV>/script-agent.jsonl"}}
  ```

- **Projects and helpers.** Load the helpers in every later shell, after `current.env`:

  ```bash
  FX="$BB_THREAD_STORAGE/verify/$RUN-fixtures"; mkdir -p "$FX"
  for n in alpha beta; do git init -q "$FX/verify-$n" && git -C "$FX/verify-$n" commit -q --allow-empty -m init
    "$TB" project create --name "verify-$n" --root "$FX/verify-$n" --json >/dev/null; done
  cat > "$EV/captain.sh" <<'SH'
  FX="$BB_THREAD_STORAGE/verify/$RUN-fixtures"; D="$INST/src/plugins/scott-tasks"
  B='[data-testid="captain-needs-you"]'; O='[data-testid="captain-overview"]'   # banner, Overview
  ab() { agent-browser --session "$RUN" "$@"; }
  cap() { "$TB" captain "$@" --captain verify-captain; }
  ask() { "$TB" captain ask show "$1" --json | jq -c '.results[0] | {state, answer, feedback, answeredBy}'; }
  as() { .agents/skills/verify-bb-plugins/scripts/as-thread.sh "$@"; }           # as <thread> <cwd> <bb args…>
  menu() { ab focus "[data-gtd-row=\"$1\"] a[data-sidebar-thread-id]"; ab press Shift+F10; ab find role menuitem click --name "$2"; }
  SH
  . "$EV/captain.sh"
  ```

- **Without Linear (free).** Run this before the next step, which would let it start a Captain: `"$TB" captain new --name verify-captain --repo verify-alpha` refuses and says how to connect Linear, and Captain settings shows the same alert above Crew models.
- **Stand-in Linear.** Load scott-tasks with the fixture its own conformance check uses. It answers in memory as one team, `OPS`, with tasks `OPS-1` to `OPS-3`:

  ```bash
  bun build plugins/scott-tasks/test/conformance.ts --target=node --external zod --external @get-bb/plugin-sdk --outfile="$D/probe.js"
  cp plugins/scott-tasks/server.ts "$D/conformance-base.ts"
  cat > "$D/server.ts" <<'TS'
  import plugin from "./conformance-base";
  import { isolated } from "./probe.js";
  export default (bb: Parameters<typeof plugin>[0]) => plugin(isolated(bb));
  TS
  "$TB" plugin reload scott-tasks
  ```

- **A Captain on the local agent.** `/context` is answered without a model, so it takes the thread from `error` to `idle`, which `switch-model` needs:

  ```bash
  for i in 1 2 3; do   # the first try after a scott-tasks reload is refused with "just restarted"
    OLD=$("$TB" captain new --name verify-captain --repo verify-alpha --team OPS --json | jq -er '.results[0].id') && break; sleep 2; done
  "$TB" thread wait "$OLD" --status error; "$TB" thread tell "$OLD" "/context"; "$TB" thread wait "$OLD" --status idle
  C=$(cap switch-model --provider acp-verify-script --model acp-default --reasoning medium --json | jq -r '.results[0].successor')
  spawn() { "$TB" thread spawn --project "$("$TB" project list --json | jq -r ".[] | select(.name == \"$1\").id")" \
    --provider acp-verify-script --title "$2" --prompt hello --json | jq -r '.thread.id // .id'; }
  printf 'C=%s\nA1=%s\nA2=%s\nA3=%s\nB1=%s\n' "$C" "$(spawn verify-alpha "Alpha one")" "$(spawn verify-alpha "Alpha two")" \
    "$(spawn verify-alpha "Alpha three")" "$(spawn verify-beta "Beta one")" >> "$BB_THREAD_STORAGE/verify/current.env"
  ```

  `cap status --all` then prints `no crew or asks`. A command that refuses with `just restarted`, `warming` or `snapshot revision changed` changed nothing: run it again after two seconds.

Drive, in this order. Asks are `a1` to `a5` on a fresh instance; after an earlier Captain, use the ids `cap ask` prints:

- **Converge and refuse (`captain-new`).** `"$TB" captain new --name verify-captain --repo verify-alpha --json` prints state `exists` and `$C`. `--name verify-refuse` alone refuses with `a Captain directs at least one repo`. Never add a valid `--repo` to a new name: that starts a second Captain.
- **Repos (`captain-repos`).** `cap repo add verify-beta --unbound --json` prints `added`, `cap repo list` lists alpha as `OPS` and beta unbound, and `cap repo remove verify-beta --json` prints `removed`. A second `--team OPS` binding is refused.
- **New Captain dialog (`captain-new`).** On Home, run `ab find role button click --name "More" --exact` and `ab find role menuitem click --name "New Captain"`; while Home is still loading the click is refused as covered, so run it again. Every repo is unchecked, and projects that hold a Captain are left out.
  - `ab find role button click --name "Start Captain"` shows `Name the Captain.` and `Pick at least one repo.`
  - Fill `Name` with `verify-captain`, check `verify-alpha` and start again: the live Captain's thread opens, and no second one starts.
- **Sidebar (`captain-sidebar`).** `ab focus "[data-gtd-row=\"$C\"] a[data-sidebar-thread-id]"`, `ab press Shift+F10`, `ab snapshot -i -c -s '[role=menu]'`: `Settle` and `Snooze until tomorrow` are disabled with `Captain threads stay open`, and there is no `Adopt into Captain…`. Press `Escape`.
  - `menu "$C" Hide` leaves `Shelved group, 1 Captain` on the Captains shelf. Click it, then `menu "$C" Unhide` brings the row back.
- **Not a Captain.** Open `"$URL/threads/$B1"`: `$B`, `$O` and `[data-captain-empty]` match nothing, and the side panel has no `Show overview panel`.
- **Banner, empty (`captain-banner`).** Open `"$URL/threads/$C"` and `ab wait '[data-captain-empty]'`: it reads `All clear` with an `Overview` icon.
- **Lone ask, then answer (`captain-answer`).**

  ```bash
  cap ask "Pick a fixture colour" --kind improve --option Red --option Blue --detail "Nothing depends on it."   # a1
  ab wait --text "Pick a fixture colour"; ab snapshot -i -c -s "$B"
  ```

  - It opens by itself: a heading, `Dismiss`, `Red Recommended`, `Blue`, `Other…` and `Remind me later`. The sidebar row's `[data-gtd-needs-you]` is labelled `1 needs you`.
  - `ab find role button click --name "Red Recommended"`: the row reads `Sending…`, then leaves. `ask a1` prints `answered`, `Red`, `user`, and the Captain's thread gets `[captain] a1 answered "Red" · Pick a fixture colour`.
  - `"$TB" captain ask resolve a1 --answer Red` succeeds again; `--answer Blue` refuses with `already answered`.

- **Every kind of row (`captain-row-buttons`).**

  ```bash
  ab open "$URL"      # a lone ask opens itself, so add these while the Captain is off screen
  printf '# Plan\n\n1. Do one thing.\n' > "$FX/plan.md"
  echo '{"steps":[{"title":"Create it","action":{"kind":"confirm"}},{"title":"Pick a region","action":{"kind":"choice","options":["EU","US"]}}]}' > "$FX/steps.json"
  cap ask "Approve the plan" --kind plan --task OPS-1 --plan-file "$FX/plan.md"                                  # a2
  cap ask "Set up the fixture" --kind access --steps-file "$FX/steps.json" --detail "Two steps."                 # a3
  cap ask "Pick the cache" --kind decision --task OPS-2 --option Redis --option Memory --detail "Which store."   # a4
  cap ask "Pick a fixture shape" --kind improve --option Round --option Square --detail "Any."                   # a5
  cap post "The fixture is blocked" --kind blocker --detail "Nothing real."
  cap post "The sweep is done" --kind result --detail "Removed 3 files."
  ab open "$URL/threads/$C"; ab wait --text "The fixture is blocked"; ab snapshot -i -c -s "$B"
  ```

  - Tabs read `Needs you 5` and `Updates 1`. The buttons are `Review OPS-1`, `Start Set up the fixture`, `Answer OPS-2`, `Answer Pick a fixture shape` and `View The fixture is blocked`, each followed by its `Dismiss …` X at the edge.
  - Check the order on screen with a screenshot at 1920 px, where a row is one line. The list folds under a chevron, `Show all <n>`, past 7 rows, or past 5 where rows take two lines.
  - A decision or plan ask without `--task`, any ask but a plan without detail, and `--kind ship` are refused; a ship ask opens only through `verdict --ship`.

- **Typed answer.** `ab find role button click --name "Answer OPS-2"`, `ab find role button click --name "Other…"`, `ab find role textbox fill "Sqlite" --name "Your answer"`, `ab find role button click --name "Send" --exact`: `ask a4` prints `Sqlite`.
- **Plan (`captain-plan`).** `ab find role button click --name "Review OPS-1"`, then `Read plan`: a `Plan` tab opens in the side panel and the button reads `Close plan`. Choose `Request changes`: `Send changes` stays disabled until `What should change in the plan` has text. Send it: `ask a2` prints `Request changes` and the feedback.
- **Guided steps (`captain-steps`).** `ab find role button click --name "Start Set up the fixture"` shows `Now: Create it`. `"$TB" captain ask resolve a3 --answer x` refuses and lists the open steps. Click `Done`, reload, and close the row with its title: its button is now `Resume`. Open it, choose `EU`, then `Finish`: `ask a3` prints `Finished 2 steps: 1 done · 2 chose EU`. Use `--exact` for `Done`, `EU` and `Finish`.
  - A `secret` step hands a value to a bound `bb secret request`. <!-- unverified: covered by src/app/banner-steps.test.tsx and src/server/steps.test.ts -->
- **Snooze (`captain-snooze`).** Open `Pick a fixture shape`, then `ab find role button click --name "Remind me later"` and `ab find role menuitem click --name "In 1 hour"`. The menu holds only times. The row leaves and `1 snoozed: open the list` stays, also after a reload. Click it: Overview opens on `Snoozed 1`. `Unsnooze Pick a fixture shape` brings the row back.
- **Dismiss (`captain-dismiss`).**
  - **Keyboard:** `ab focus "$B button[aria-label=\"Dismiss Pick a fixture shape\"]"` and `ab press Enter` do nothing. `ab press Space` dismisses it: `ask a5` prints `dismissed`, and the Captain gets `[captain] a5 dismissed · …`.
  - **Update:** open the `Updates 1` tab. A closed row there ends in the word `Dismiss` and has no other button.
- **Drive (`captain-drive`).** `cap drive write NOTES.md --content "verify note"`, then `ab click "$B button[aria-label=\"Overview\"]"` and `ab wait --text "verify note" --timeout 30000`: the card shows the text. `ab find role button click --name "Open NOTES.md"` opens it in a side-panel tab; `cap drive read NOTES.md` prints it.
- **Overview state (`captain-overview`).**
  - `ab click "$O section[data-section=\"drive\"] button[data-overview-toggle]"` folds Drive, and it stays folded after a reload. Click again to restore.
  - Click `Show thread info panel`, then `Hide right panel (Ctrl + \)` and `Show right panel (Ctrl + \)`: the panel reopens on Overview, not Info.
- **Adopt (`captain-adopt`).** `ab open "$URL"`, then `menu "$A2" "Adopt into Captain…"`. The dialog asks for `Task`, `Title`, `Role` and `What should the Captain do with this?`.
  - Open the `Task` combobox, choose the option that starts `OPS-2`, and click `Adopt` (`--exact`). It reads `Adopted into verify-captain as Implement on OPS-2`; choose `Done`.
  - Click `Expand children of verify-captain` on the shelf: the row nests there, and its `Thread actions` menu shows `Adopt into Captain…` disabled.
  - CLI twin: `cap dispatch OPS-1 --role Implement --thread "$A1" --json` and the same for `OPS-3` and `"$A3"` print `adopted`. Each prints `warning: could not delegate`, which comes from the stand-in.
  - `New task from the thread's title` and `cap create` are refused here as `unauthorized`, and `cap task show` and `report show` as `scope_mismatch`. <!-- unverified: the stand-in Linear cannot create a delegated issue, and returns one sample issue's comments for every task; covered by src/server/adopt.test.ts and native-writes.test.ts -->
- **Dispatch (`captain-adopt`).** `cap dispatch OPS-1 --role Implement --again --dry-run` refuses because no rung of the ladder can start: no provider is signed in. <!-- unverified: a real dispatch needs a provider login, and is paid -->
- **Tell and rules (`captain-tell`).** `cap tell OPS-1 --message "verify tell" --json` prints `told`. The crew's first message carries its contract (`You are now crew for the "verify-captain" Captain …`, then `# Role: Implement`). `cap tell --all --rule --message "verify rule"` appends to `CREW.md`; the next `tell` prints `rulesSent` `1`.
- **Report (`captain-reports`).** `as "$A1" . captain report OPS-1 --body "Final: verify work is done"` prints `reported  woke …`, the Captain's thread gets one `[tasks] OPS-1 Final: …` line. In Overview, `OPS-1` is under `With the Captain`.
- **Running and the split (`captain-split`).**

  ```bash
  cap verdict OPS-1 review skipped --reason "Docs only"      # moves OPS-1 to in_review
  ab open "$URL/threads/$C"; ab wait "$B"; ab find role tab click --name "Running 1"; ab snapshot -i -c -s "$B"
  ab find role button click --name "open OPS-1's Implement thread"
  ```

  The crew thread opens in a second pane, and the Captain's pane stays. The crew menu (`<n> crew threads — jump to thread`) and the arrow on an Overview row do the same. Close it with the second `Close pane`: `ab eval "[...document.querySelectorAll('button[aria-label=\"Close pane\"]')][1].click()"`. The task link itself goes to `linear.app`, so leave it alone.

- **Blocked crew (`captain-row-buttons`).** `cap tell OPS-3 --message "[ask]"`: the banner gains a row with `Open thread: Implement needs you: user question`. Its X hides the row only; `"$TB" thread interactions list "$A3"` still lists the question as `pending`.
- **Stopped (`captain-stopped`).**

  ```bash
  cap tell OPS-2 --message "[slow 60]"; sleep 2; "$TB" thread stop "$A2"; sleep 2; cap status   # … 1 stopped
  cap tell OPS-2 --message hi              # refused: the user stopped it, and only they can continue it
  cap tell --all --message hi              # OPS-2 skipped, the others told
  as "$B1" . thread tell "$A2" "hi"        # HTTP 409 with the same reason
  ```

  - Overview lists `OPS-2` under `Stopped` with `Continue`.
  - `ab open "$URL/threads/$A2"`: `[data-testid="captain-stopped"]` reads `verify-captain will leave it until you continue`. `ab find role button click --name "Continue" --exact` starts one turn, `[captain] continue · …`, and the strip leaves.
  - Stop it again: `cap tell OPS-2 --continue --json` prints `continued`. `"$TB" thread tell` counts as the user typing, so it continues the thread too.

- **Routines (`captain-routines`).** Overview lists the four default ones. Scope the header button, since an empty list has a second one: `ab click "$O section[data-section=\"routines\"] button[aria-label=\"New routine\"]"`.
  - `ab find label "Name" fill "verify-routine"`, `ab find label "Instruction" fill "Reply ready."`, `ab find role button click --name "Create routine"`. The row opens with `Pause`, `Test run · starts agent`, `Edit` and `Delete`.
  - The switch `verify-routine: active` pauses it. `Test run · starts agent` sends the Captain `[captain] routine <id> "verify-routine" · test · …`.
  - `Edit` renames it with `Save`. `Delete` asks, then `Delete routine` removes it. Read each back with `cap routine list`.
  - CLI: `cap routine add --name verify-cli --in 2h --prompt-file "$FX/plan.md" --paused --json`, then `show verify-cli --runs`, `resume`, `pause`, `update … --name verify-cli-2` and `remove`. `--cron "*/5 * * * *"`, a name in use, and no schedule are refused.
- **Crew models (`captain-settings`).** Open `"$URL/settings/plugins/captain"` and scope to `section[aria-label="Review ladder"]`. `Add rung` turns its label `custom` and shows `Affected Captains`, `Apply` and `Cancel` below it. Nothing is stored before `Apply`: reload and it is gone. Apply, wait for the button to leave, reload, and it stays. `Reset to default` and `Apply` restore it. Each role has its own `Apply`; Review's is `ab click 'section[aria-label="Review ladder"] ~ div button'`.
- **Icons (`captain-settings`).** Fill `Icon name for verify-captain` with `Star` and choose `Set icon`: `cap icon --json` prints it, and a crew thread's `Back to verify-captain` shows it. `NotAnIcon` is refused with `Unknown icon`. `ab upload 'input[aria-label="Image for verify-captain"]' <png>` sets a picture. `cap icon --clear` restores the default.
- **Maintenance (`captain-maintenance`).** Stop crew first: `cap tell OPS-2 --message "[slow 60]"; sleep 2; "$TB" thread stop "$A2"`. `"$TB" captain maintenance on --reason verify`: the banner says `Captain maintenance is on` and `cap tell …` is refused. `"$TB" captain maintenance off --reason done` and then `"$TB" captain maintenance recover --json` list the crew reminded in `sent` and the stopped ones in `stopped`.
- **Instructions (`captain-instructions`).** `"$URL/plugins/agent-instructions/instructions/prompts"` lists `Captain` with the files of `plugins/captain/instructions/` and `plugins/captain/skills/`. `grep -c captain-brief "$EV/script-agent.jsonl"` proves they reached the Captain's session. After `switch-model`, the Captain's thread gets one `[captain] Captain changed your instructions` message with a diff of the Drive path.
- **Ship and stray presses (`captain-ship`, `captain-stray-press`).** <!-- unverified in the app: needs a pull request --> Run the plugin's own Chromium and server tests:

  ```bash
  (cd plugins/captain && bun run test src/app/double-tap.test.ts src/app/oneline-layout.test.tsx src/app/ship-ask-layout.test.tsx src/server/ship-ready.test.ts)
  ```

- **Phone.** OPS-2 is still stopped from **Maintenance**. Add asks, one with a title near 80 characters, and start the phone:

  ```bash
  ab open "$URL"
  cap ask "Set up the fixture" --kind access --steps-file "$FX/steps.json" --detail "Two steps."
  cap ask "Pick the cache" --kind decision --task OPS-2 --option Redis --option Memory --detail "Which store."
  cap ask "Pick the fixture shape that the crew should use for every later layout check" --kind improve --option Round --option Square --detail "Any."
  bun scripts/phone-shot.ts start iphone-16 --session "$RUN"; ab open "$URL/threads/$C"; ab wait "$B"
  ```

  - Run `bun scripts/phone-shot.ts shot --session "$RUN" --out <path>` and `bun scripts/phone-layout.ts --session "$RUN" --plugin captain` on each of these: the banner; `Pick the cache` opened; Overview, reached by choosing `Remind me later`, `In 1 hour`, then the `1 snoozed: open the list` chip; `"$URL/threads/$A2"` with its Stopped strip; and Captain settings.
  - A closed Needs you row has its button and no X; open the row to dismiss it. The task and fact go under the title, which ends in an ellipsis.

- **Archive (`captain-archive`).** `"$TB" captain archive --captain verify-captain --json` prints each crew thread `released` and the Captain `archived`. `"$TB" thread show "$A1" --json` has no `parentThreadId`, the thread shows no banner or Overview, and settings reads `No live Captains yet.`
- **Proof.** Save a screenshot and the matching `ab snapshot -i -c -s "$B"` (or `"$O"`) under `$EV` before and after each change.
- **Cleanup.** Archive the Captain, then:

  ```bash
  cp plugins/scott-tasks/server.ts "$D/server.ts"; rm -f "$D/conformance-base.ts" "$D/probe.js"; "$TB" plugin reload scott-tasks
  "$TB" project list --json | jq -r '.[] | select(.name | startswith("verify-")).id' | while read -r id; do "$TB" project delete "$id" --yes; done
  rm -rf "$FX" "$INST/home/Captains"
  ```

  Restore `customAgents` as SKILL.md says, and run the doctor again.

## Gotchas

- The stand-in Linear keeps its tasks in memory: reloading scott-tasks resets them, and `test-instance.ts sync` or `up` can replace it. The doctor reports that scott-tasks differs from the checkout while it is loaded.
- `"$TB"` has no calling thread, so commands that act for a Captain need `--captain`. `new`, `ask show`, `ask resolve`, `maintenance` and `role` take none. Run crew commands through `as-thread.sh`.
- Captain keeps verdicts, crew and ask ids for `OPS-1` to `OPS-3` after its Captain is archived. For a clean second run, start again with `test-instance.ts down` and `up`.
- Two rows on one task share button names such as `Dismiss OPS-1`. Give each ask its own task, or scope to `[data-captain-item]`.
- The banner drops a press within half a second of rows moving. Wait for the list to settle before the next click.
- The banner's layout follows its own width, not the window's: one line per row from 42rem, an X and the Overview icon from 32rem. A split or a wide side panel narrows it.
- bb remembers the split and the open side-panel tab per thread. Close extra panes, and choose Info first, before judging a default.
- `Adopt into Captain…` offers only tasks with no live crew thread in that role.
- Default routines run daily from 9:00 to 10:30, server time. On the local agent they are free.
- `Escape` on a settings page leaves Settings. Press it only while a menu or dialog is open.
- Deleting the Captain's own project, `verify-captain Captain`, deletes its thread and Drive.
