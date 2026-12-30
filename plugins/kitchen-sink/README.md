<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg" />
  <img src="assets/logo.svg" width="72" height="72" alt="" />
</picture>

# Kitchen Sink

**Personal BB thread tools: project scripts, task lists, navigation, and completion feedback.**

![bb 0.47+](https://img.shields.io/badge/bb-0.47%2B-88C0D0?style=flat-square)

</div>

## What it does

Kitchen Sink adds machine and checkout details, terminal access, and saved project scripts to BB's thread context card. Scripts can be added, edited, and run from the card. The card needs BB 0.48.1 or later with the `threadContextCard` experiment on; without it, these rows do not show.

It also keeps bb's MCP connections section of that card closed until you open it.

Its composer skills are `/project-scripts`, `/subthread`, and `/test-remotely`.

## Thread motion

Kitchen Sink fades thread switches. A "Jump to latest event" palette command
(Mod+Shift+J) scrolls the current thread to its live tail. See
[thread switching](src/app/timeline-motion/README.md) for behavior and limitations.

## Prompt navigator

On BB 0.51 or later, an up arrow sits above BB's thread outline at the right of
the conversation and a down arrow below it. "Previous prompt" and "Next prompt" jump to your own
prompt just above or below the top of the view, loading older history as
needed; messages other threads sent are skipped. They show with the outline
(three or more user messages, wide panes only) and have no keyboard shortcut.

## Antigravity account

A cloud button in BB's sidebar footer opens **Antigravity**. Pick what
Antigravity (`agy`) uses from each thread's next message on:

- **A Google account** (one row per saved account): that account's Google AI
  plan quota.
- **Google Cloud:** gcloud Application Default Credentials, billed to the ADC
  quota project (`quota_project_id` in the BB server host's
  `application_default_credentials.json`, shown under the option).

**Add Google account** runs `agy login --no-browser` on the bb server's
machine. Open **Sign in with Google**, sign in, and paste the code Google shows.
The new account is saved and selected. Closing the menu ends the sign-in.

- **How switching works:** agy keeps its sign-in in the keyring item
  `gemini`/`antigravity-unified` (and reads only that item once
  `~/.gemini/antigravity-unified-session` exists). Switching writes the chosen
  account's saved sign-in there and reads it back. Saved sign-ins are 0600
  files in the plugin's own directory (`<dataDir>/plugins/kitchen-sink/files/antigravity-sign-ins/`),
  not the keyring: on Dev PC's gnome-keyring, items written with `secret-tool`
  lost their secrets when other items were written. The outgoing account is
  saved before every switch, and agy's items are never deleted. Google refresh
  tokens don't rotate, so saved copies stay valid.
- **Open threads:** a running turn keeps its account. The plugin gives `agy` an
  environment variable, `BB_ANTIGRAVITY_ACCOUNT`, that holds a short hash of the
  account. When it differs at the start of a turn, bb restarts that thread's
  `agy` and resumes the conversation, so the turn uses the new account. bb may
  note that the session was rebuilt.
- **Refreshed tokens:** a session that started under another account writes its
  refreshed token back to agy's item about hourly. The plugin saves that token
  under its own account and puts the selected account back: at the start of every
  Antigravity turn, when the menu opens, each minute while automatic switching
  follows a running turn, and every 10 minutes otherwise. An `agy` started outside
  bb before that can still sign in as the old account.
- **Outside bb:** an `agy login` for a new account is adopted at the same moments
  and counts as picked by hand. An `agy login` for an already saved, unselected
  account is undone; switch in the menu instead.
- **Where:** only on the bb server's machine, and only on Linux with a Secret
  Service keyring. Elsewhere the menu shows the plan as agy is signed in, with
  no account rows.

Picking Google Cloud sets the `AGY_ADC_AUTH` machine environment variable (the
same as `bb machine env set AGY_ADC_AUTH`); picking an account removes it. BB
passes machine variables to agents on every machine, so each host that runs
Antigravity threads needs ADC (`gcloud auth application-default login`) before
you pick Google Cloud. Other plugins can't turn it on or off, or remove an
account. bb doesn't tell an agent's `bb plugin rpc call` from the menu's click, so
agents are only told not to turn it on.

### Switching when an account runs out

With two or more saved accounts, **Switch automatically** is on. Antigravity uses
the account you picked by hand while it has quota, else the first in the list
that has quota and whose sign-in works. The arrow beside a row moves that account
up. Nothing else decides, and a turn never waits for a check.

- **Runs out:** the next account takes over, within a minute.
- **Limit resets:** the earlier account takes over again for each thread's next
  turn. Its stored reset time alone decides. If the account is still out, that
  turn stops on agy's notice and goes on with the next account.
- **Picked by hand:** a pick holds until that account runs out. Then the order
  applies. Picking an account that is out, or whose sign-in was refused, tries it
  again.
- **All are out:** the current account stays, and the menu says when the first is
  back.
- **Sign-in refused, or its saved file damaged:** that account is skipped and
  marked in the menu until you pick it or sign in to it again. The file is kept.
  A turn that fails on a refused sign-in is tried again with the next account.
- **Google Cloud:** never turned on or off by this. While you have it on,
  automatic switching pauses: no switch, no message to a stopped thread, and no
  reading kept. bb is asked about it before each change, and again right before a
  stopped thread is sent on.

**What counts as out.** `agy usage --json` reports two model groups, Gemini, and
Claude and GPT, each with a 5-hour and a weekly limit. A group is out when either
limit has 1% or less left, until that limit's reset time, or when a turn ends on
agy's "Individual quota reached" notice, until its countdown ends. Either way it
is out for at least 10 minutes and at most 8 days. Only the groups of the running
Antigravity turns count, or the latest turn's group when none runs. A turn counts
from the moment it gets its account. A thread's model decides its group. A reading
that fails changes nothing.

**When it checks.** Once a minute while an Antigravity turn runs, one `agy` at a
time. With no such turn, one saved account, or switching off, it starts no `agy`:
only one look at the keyring every 10 minutes, for a sign-in made outside bb. With
one account or switching off, the end of a turn records nothing either.

**Stopped threads.** A thread that ended on the quota notice gets one message to
go on with the next account ([its text](instructions/antigravity-continue.md)),
at most once per stopped turn, and none when every account is out or the thread's
next turn has already begun. Threads of the Captain and Advisor plugins are left
to those plugins. If Antigravity can't restore a conversation under the new
account, it starts without its history, and the message asks the agent to say so.

To set the order from a shell, list every saved account once:

```sh
echo '{"emails":["<first account>","<second account>"]}' > /tmp/order.json
bb plugin rpc call kitchen-sink setAntigravityAccountOrder --input-file /tmp/order.json
```

### Google Cloud spend

Below the switch, the menu shows the ADC quota project's Google Cloud spend:
today, this month (with its top four models), and the total after credits, in
US dollars. It reads the
[Cloud Billing export to BigQuery](https://cloud.google.com/billing/docs/how-to/export-data-bigquery).
Set the export table once:

```sh
bb plugin config kitchen-sink set googleCloudBillingTable <project>.<dataset>.<table>
```

- **Lag:** the export prices usage hours later. The menu shows the last billed
  hour and the Vertex AI tokens used since then (from Cloud Monitoring), without
  guessing their price.
- **Scope:** it is the whole project's spend, including other Vertex AI use.
- **Access:** the BB server signs in as the ADC user (`authorized_user` only),
  who needs BigQuery job and table read access on the export and Monitoring read
  access on the project. Results are cached for five minutes; the refresh
  button skips the cache.
- **Currency:** a billing account in another currency is converted back with
  each export row's `currency_conversion_rate`, the rate Google billed at.
- **Days and months:** Pacific time, matching Cloud Billing's invoices.

## RPIV task list

Kitchen Sink includes the [RPIV Todo renderer](https://github.com/ZhenHuangLab/bb-rpiv-todo-renderer)
by ZhenHuangLab, adapted under its [MIT license](src/app/rpiv-todo/LICENSE) and
compared with its `main` at `65684fd9d2` on 2026-12-29.
It shows a collapsible task list above thread, queued-message, and side-chat
composers, with completion counts and the current task first. The agent needs
`@juicesharp/rpiv-todo` installed in Pi; Kitchen Sink only renders its `todo` calls.

The list replays successful, completed tool calls from server-stored events. It
refreshes while running and on reconnect, keeps saved tasks visible when offline,
and reads long histories in bounded batches. It never contacts the checkout host.
Turn off **Expand RPIV tasks** in Kitchen Sink settings
to start collapsed. Transcript tool cards retain BB's standard rendering.

## Turn completion sound

Kitchen Sink plays a sound in your browser when a top-level thread becomes idle, so you
hear it on the machine you are using, wherever the BB server runs. It also plays
while the thread is focused or the tab is in the background. Subthread completion
stays silent.

- **Sound:** Cursor's completion sound, the asset the retired Notify plugin used.
  The server reads it from any connected machine with Cursor at
  `/Applications/Cursor.app`, keeps it in memory, and serves it at
  `/api/v1/plugins/kitchen-sink/http/completion-sound`. Kitchen Sink does not
  ship the file. When no machine has Cursor, the browser synthesizes a short
  chime instead.
- **Paused threads stay silent:** a thread that waits for its hidden advisor, from
  the Advisor plugin, has not finished. The sound plays once it has acted on the advice.
- **One tab plays:** with several BB tabs open, one tab per browser plays. A tab
  takes part only after you have clicked or typed in it, because browsers block
  sound in a tab you never touched.
- **Blocked audio stays silent:** if the browser refuses playback, nothing is
  shown and the agent is not interrupted. Safari allows sound only from audio
  that a click or key press started, so the tab unlocks its audio on your first
  click or key press, and again after any refusal.

## Clicky desktop companion

The optional [native macOS companion](companion/) answers voice questions through BB with a compact notch indicator, spoken replies, and optional click-through screen graphics. Settings are available from its menu-bar icon and open only when chosen. There is no chat window or conversation picker. Installing or reloading Kitchen Sink does not launch it.

Build with `companion/build-app.sh`. The app reuses saved BB connection preferences and the existing ElevenLabs key. Settings let you change the connection, execution machine, screen-context preference, voice, and key. Preferences are stored in `~/Library/Application Support/ClickyBB/interactions.json`; legacy `sessions.json` supplies settings on first migration. The key stays in macOS Keychain. Requires macOS 14 and Swift 6.2 or later; locally ad-hoc signed builds are not notarized. Remote BB connections use their authenticated local proxy URL, which may change after a host-daemon restart.

Hold **⌃⌥Space** to ask, then release to submit. **⌘⇧Space** stops the latest request and speech and clears graphics. A compact cyan marker stays beneath the notch while idle; status wings expand during voice, work, or attention states. Displays without a notch show the status pill only while active. The indicator is passive and passes clicks through. Holds automatically finalize at 30 seconds. Each question creates a fresh BB personal thread with current Accessibility context, a screenshot of the active window's entire display, and the previous five question/reply interactions requested within ten minutes. Older screenshots and graphics coordinates are not reused. The saved `includeInitialContext` preference can disable screen context. Missing desktop permissions are requested once after capturing the first voice question’s context, never at launch. BB retains the injected prompt and image; ElevenLabs receives microphone audio and spoken reply text.

Earlier running or unconfirmed requests never block a new question. Only the latest request may speak or show graphics; starting another recording silences earlier speech. Requests needing approval have individual menu entries that open BB’s own approval flow; the passive notch reports that attention is needed. Unknown writes are never retried: automatic recovery stops after two minutes, and long-running tracking stops after thirty minutes. Exact BB thread IDs remain available while records are retained. New local interaction history is timestamped; legacy settings are retained without importing undated conversations.

This is an independent HeyClicky-inspired implementation. Drawings appear only when helpful output includes them; transparent teaching marks pass clicks through, and the floating Clear button or ⌘⇧Space dismisses them. Interacting with a solid 3D part reveals detail, Play/Pause, Spread, and Reset controls. These small floating panels do not take keyboard focus. Animation starts with Play and respects Reduce Motion. Native capture is macOS-only; the BB server or execution machine may be remote. This app does not provide automatic desktop control; tasks use BB's tools and approval flow.

Run the companion's tests with `swift test --package-path companion`. Its native prompt is kept in `instructions/companion.md` and copied into the app bundle by the build script.
