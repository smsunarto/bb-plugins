<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg" />
  <img src="assets/logo.svg" width="72" height="72" alt="" />
</picture>

# GTD Sidebar

**A thread list organized by who can act next.**

![bb 0.47+](https://img.shields.io/badge/bb-0.47%2B-88C0D0?style=flat-square)
![any platform](https://img.shields.io/badge/platform-any-3FA266?style=flat-square)
![experimental slot](https://img.shields.io/badge/uses-experimental%20SDK%20slot-F1B467?style=flat-square)

</div>

<div align="center">
<picture><img src="docs/media/hero.png" alt="The GTD Sidebar inbox beside its shelf model: Pinned, Next Action, Waiting, and Snoozed" width="100%" /></picture>
</div>

GTD Sidebar replaces the scrolling thread list in bb's left sidebar with an inbox.

Active threads split into **Next Action** when the user can act and **Waiting** while
the agent works. Every section shows the most recently updated thread first.

You clear the list with two email verbs: **snooze** a thread until a wake time, or
**settle** it when you are done. Settle archives the thread in bb, and bb's Undo toast
brings it back. The Snoozed and Settled shelves collapse to one header each, named without a count.

## Install

**From the marketplace** — add this repository once, then install by name:

```sh
bb marketplace add git:github.com/smsunarto/bb-plugins
bb plugin install gtd-sidebar
```

bb resolves the newest `gtd-sidebar/vX.Y.Z` tag and builds the plugin from it against
your bb, so the bundle always matches the host it runs on. `bb plugin update
gtd-sidebar` follows the same release line. If another marketplace you have added
publishes a `gtd-sidebar`, spell it `gtd-sidebar@smsunarto`.

**From source** — clone the repo and install the plugin as a local path
source. This is also how you install a change that is not released yet:

```sh
git clone https://github.com/smsunarto/bb-plugins.git
cd bb-plugins
bun install
bun run --filter '@smsunarto/bb-plugin-gtd-sidebar' build
bb plugin install ./plugins/gtd-sidebar
```

The source path needs Bun and the `bb` CLI. It installs the plugin as a **local
path source**, so bb reads the files in place: edit, rebuild, reload, with no
reinstall.

## Requirements

- bb 0.47.0+
- Sidebar organization needs nothing else.

## Usage

Installing makes GTD Sidebar your sidebar. bb's **Automatic** choice picks an
installed thread list over its own. If you pinned a list under **Settings →
Appearance → Sidebar thread list**, choose **GTD Sidebar (Inbox)** there.

<picture><img src="docs/media/enable.png" alt="bb's Appearance settings with GTD Sidebar (Inbox) chosen for Sidebar thread list" width="100%" /></picture>

bb's own Thread list comes back the moment you pick it there or disable the
plugin.

### Active and parked sections

- **Pinned** — the user's explicit priority, kept in its own shelf above active work.
- **Blocked** — the agent said it can't go on until something outside the thread changes. The section shows only while a thread is in it. See [Blocked threads](#blocked-threads).
- **Next Action** — the agent turn is done, an interaction needs input, or the thread is otherwise quiet.
- **Waiting** — foreground or background agent work is live, in the thread, any of its subthreads, or the hidden Review, Arena and Advisor workers it launched, or its next turn is held in line. See [Threads held in line](#threads-held-in-line). A family moves back to Next Action only when one of its threads asks you something.
- **Automation** — Game Studio Canvas workers appear here automatically, alongside threads you move here with `bb gtd-sidebar shelve <thread-id> --shelf automation`. They stay here while running or idle. If a worker or its subthread asks for input, the family moves to **Next Action**.
- **Snoozed** — hidden until the wake time you chose. A snoozed thread comes back early if it starts working or asks you something.

Pinned follows bb's own pinned order — the same order the built-in sidebar
drags by — so a pin moved there lands in the same place here. Every other
section orders threads by when they arrived on it, newest first, and a
thread keeps its spot while it stays put: a turn starting, a read, a rename, or
child activity never reshuffles it. Only a shelf change moves it, to the top of
the new shelf. Snoozed sorts by the moment you snoozed, Blocked by the end of the
turn that asked for it, and Settled by the newest settle in each family; expand Snoozed to see that order.

An empty section disappears, except Archived. A pending interaction stays in **Next Action** even if
background work is also live, because the user can act now.

### Threads held in line

bb's concurrency limit holds a new turn until a running thread goes idle. There is nothing for
you to do on such a thread, so it stands in **Waiting** like a running one, with a still clock in
its status slot. The row's tooltip and screen readers give bb's reason, such as "Waiting for a
free slot: 16 of 16 running on host Dev PC".

- A thread whose hidden reviewer or advisor is held shows the clock too, and stays in Waiting
  until the finished work reaches it.
- A held thread that asks you something is in Next Action.
- The clock takes the place of an unread dot, a failed turn and a blocked mark. They come back if
  you delete the held message, a second or two later.
- Pinned threads, Captains, SlopCop and Automation threads keep their section and show the clock there.
- Messages that wait for another reason, such as a scheduled time or an offline machine, don't count.

### Blocked threads

An agent that can't go on until something outside its thread changes, such as a review, a
deploy, access or another thread's work, calls this plugin's `mark_blocked` tool with one
line saying what. Once its turn ends, the thread moves to **Blocked**, above Next Action.
Every agent bb runs has the tool, and a thread can mark only itself.
Hidden threads, which the sidebar never lists, start without it; one that was open when the
plugin loaded still has it.

The row's status slot shows a blocked mark. The reason is in the row's tooltip, in the
thread's details and in the row's menu, where a phone shows it too. Screen readers hear it with the row.

A thread leaves Blocked:

- when a new turn starts, whoever started it. If it is still blocked, the agent marks it again;
- when you choose **Not blocked** in its menu, or the agent takes the mark back;
- when it asks you something, until you answer;
- when you snooze, settle, archive or delete it. Waking or unarchiving it doesn't bring the mark back.

A pinned thread and a Captain keep their place and show the mark there. A subthread shows it
on its own row, and a family moves only when its top thread marks itself. A thread
group stands in Blocked once every thread in it is blocked. Auto-settle
never settles a blocked thread.

`bb gtd-sidebar blocked` lists the blocked threads with their reasons.

### Project groups

Once threads from two or more projects are in view, every shelf but Captains,
Settled and Archived splits into project groups: a header naming the project, then that project's threads. Use **Settings → Plugins → GTD Sidebar → Group threads by project**
to hide or restore project groups. The choice persists across reloads. The
header folds the group; a folded header shows `needs-you / total` while
something inside asks for you, and the total alone otherwise. The header's
**+** opens the project's new-thread screen. It appears on hover or keyboard
focus on desktop and stays visible on mobile and touch screens. Shelf and
group headers stay pinned while their rows scroll.

Groups follow bb's project order on every shelf that has them, with your personal project
last. Drag a group header onto another group to drop its project in that
slot — or right-click it, or focus it and press Shift+F10, for **Move up**
and **Move down**, the keyboard path. Both reorder the project in bb itself,
so every shelf agrees and bb's own project lists follow along. The personal
project's group never drags and nothing lands after it.

The same menu starts with the project's folder. **Open in Finder** (**Open
folder** off a Mac) shows it on the machine named by **Local machine**, and
**Copy path** copies it. A project with no folder on that machine gets only
**Copy path**, for its folder elsewhere, because bb has no folder view to open.
So does one whose **Local machine** runs Windows. A phone's or tablet's menu
never offers opening. If the machine is offline or
the folder is gone, a message says so.

The shelf still comes first: the same project appears under Next Action and
under Waiting when it has work in both, and folding it in one shelf leaves it
open in the other. A subthread stays under its parent even when it belongs to another
project. With a single project in view there are no headers at all.

A thread's title never shares its line with a project name. Remote threads
lead with a globe in their machine's colour instead.

### Rows

One line: the title in bold when unread, activity counts, and a status slot. The status slot shows what the thread needs — failed, waiting on you,
working, held in line, blocked, or finished while you were away — and its age (`now`, `7m`, `3d`) when it
needs nothing. Hovering swaps that slot for the park buttons.

Other plugins' row badges, such as GitHub PR Status's pull request number, sit
under the title as chips. They show while bb's Thread row metadata experiment is
on.

### A working thread can never be snoozed

An active turn, workflow, background agent, or plan blocks snoozing and wakes a
snoozed thread. When only a background command such as a preview server is
still running, the thread returns to **Next Action**. You can snooze it while
the command runs. Auto-settle keeps the thread open until the command exits.

### Snoozing

The hover button snoozes until **09:00 tomorrow**. Snoozing a parent also
snoozes its children and deeper descendants until the same time. They stay
nested under the parent on the Snoozed shelf. Waking the parent wakes the
family together. A family with live work or a pending interaction cannot be
snoozed.

### Settling

The check button, the card menu, and the **GTD Sidebar: settle thread** row in bb's
quick palette all archive the thread in bb. bb's Undo toast brings it back. Settling
the open thread moves you to the next row in its section.

The **Settled** shelf is one flat list of your own threads archived in the last 24 hours,
whether settled here or archived from bb's own sidebar. It has no project groups, even
while **Group threads by project** is on. The hover button un-settles a thread, which
unarchives it in bb. After a day a thread moves on to **Archived**.

A subthread sits under its settled parent. When that parent is not on the shelf, it sits
under the nearest settled thread above it, or on a row of its own when there is none. A
family sorts by its newest settle.

The shelf leaves out Captains and their crews, families started by SlopCop, Game Studio
or a bb automation, and families you put on the Automation shelf.
Threads another plugin started when you asked, such as Source
Control's Create PR, stay. So does a thread whose parents bb can't read. Everything left
out is still in bb's archive.

**Archived** is always the last shelf. It holds your older archived threads, newest first,
by the same rules as Settled, and no thread is on both. It starts folded and reads bb's
archive only while it is open; **Show more** brings older ones. Opening a row opens the
thread, and its hover button or menu unarchives it with the subthreads archived along with it.

A thread otherwise leaves the list only once you have abandoned it. **Auto-settle idle
threads (days)** settles a thread you have read and left for that many days, 7 by
default, together with the threads under it. It keeps the whole family when any thread
in it:

- is pinned, snoozed, blocked, working, held in line, failed (its queued message included), waiting on you, or set to **Auto-settle → Never**;
- has a reply you haven't read, or was active more recently;
- ends its last reply with something for you: a question, a **Your turn** section, or a
  GenUI button, input, decision or item waiting on you;
- links a pull request in its last reply, even one that has landed;
- shows a Source Control card in its last reply, unless its title carries 🚀 and it shows
  Landed cards only;
- watches a pull request, or has one open on its branch;
- has anything of this that can't be read now, such as a checkout on a sleeping
  machine, one bb has removed, or one with other branches in its stack. A folder that was
  never a repository has nothing to read. Pull requests come from Source Control, so
  without that plugin running nothing settles by itself.

A merged pull request or a 🚀 title never settles a thread. Un-settling a thread opts it
out until you choose **Auto-settle → Default** in its menu.

### Child threads

A child sits under its parent with a disclosure chevron. Families start collapsed,
including existing families the first time this default is applied;
expanding or collapsing one saves that choice across reloads. The opened families
live in this plugin's `expandedThreads` store, so a fold survives a reload and shows in every open window at
once. Folds no longer follow bb's built-in Thread list. Folded project groups stay
session state.

Drag a row onto another row to nest it there, or onto a project group header
to lift it back to the top level. The move is bb's own parent change, so bb's
sidebar follows it. A row never drops onto itself, its current parent, anything
inside its own family, or a thread in another project; a row that cannot take
the drop shows no highlight. With the keyboard, Space picks the focused row up,
the arrows move it between targets, Space drops, and Escape cancels.

The same drag is still bb's drag-to-split gesture: a drag that stays in the
sidebar nests, a drag out to the main area splits. Nothing needs a modifier.
Desktop only.

### Thread names

With **Let agents name threads** enabled, the agent of each root thread you
start names the thread itself, whether you start it from bb's New thread page or
from T3 Composer's New thread popup, with one model or several. Subthreads and
threads that a plugin starts, such as side chats, Captains, SlopCop reviews and
automation runs, keep the title they were given. The agent's instructions tell it
to run `bb gtd-sidebar rename --title "<title>"` once it understands the first request,
and again only when the work clearly changes direction, never for follow-ups,
fixes, tests, or shipping on the same task. The instructions carry the title
rules and your project naming rules, so a rename is one command with no lookups.
The command prints the old and new titles. A session that started before the
project rules loaded gets them in the command's output and follows them in its
next rename. A thread renaming itself with no turn
running, or a second time for one request, keeps its title: the command exits
0 with a short note, so a background agent in the same provider process, such
as Codex memory consolidation, cannot retitle it. Sessions already
running pick up the instructions when bb next starts them. GTD makes no model
call of its own to name a thread.

bb also titles a new thread through **Settings → AI services → Thread titles**,
and that title names a new worktree's branch. The thread's agent then replaces
it with one that follows your project rules. Setting bb's thread
titles to Off saves that first request, but new branches are then named after
the start of the prompt.

Run the **configure-gtd-naming** skill to create or update
`.agents/GTD_NAMING.md` in your project. The skill inspects the project, chooses
compact naming rules, and writes the file. Scopes are configured there instead
of inferred automatically for every title. You can also edit the file directly:

```md
Use [GTD] for sidebar work and [Vimium] for keyboard navigation.
For work spanning both, use [GTD + Vimium]. Otherwise use a plain title.
Keep prefixes out of the task text.
```

The plugin reads the file from the active workspace on every naming request and
injects up to 500 characters of whole lines. The setup skill keeps the entire file
within that budget. An empty or non-UTF-8 file uses default instructions.

To set a title by hand, run `bb gtd-sidebar rename <threadId> --title "<title>"`
from a terminal, or rename the row in the sidebar. Run from inside a thread, the
command defaults to that thread and follows the same once-per-request rule as the
agent's renames.

### The rest

- Right-click a row for Settle and Snooze first, followed by every action in bb's own
  thread menu: split, copy link, pin, read/unread, section moves, rename, delete, and
  the actions other plugins add, such as per-thread notifications. Settle replaces
  Archive. Settling a thread with subthreads waits for bb's confirmation before moving on.
- Rename a thread in place: choose Rename from its right-click menu (or Shift+F10).
  Clicking a row, even twice, only opens it. Enter saves,
  Escape cancels, and a failed save keeps your text for another try.
  Moving to a section also unpins the thread, as in bb's normal sidebar.
- On a phone, swipe a thread row **rightward** to reveal **Archive**, **Pin / Unpin**, and
  **Read / Unread** (full rightward swipe runs the primary action: Archive, or Pin / Unpin on
  long-lived Captains). Leftward swipes on closed rows are never claimed so bb's sidebar drawer
  can be swiped closed from any row.
- Returning bb's mobile app to the foreground refreshes GTD Sidebar's own queries
  (snooze/lifecycle state, thread folds, Captain roster/attention counts, and hidden worker
  activity). bb's `experimental_useSidebarThreads` hook exposes no client refetch API, so bb's
  core thread roster syncs over bb's own realtime connection. The list has no pull-to-refresh:
  a downward drag at its top only overscrolls.
- On a phone, hold a row for a moment (iOS's Fast Haptic Touch timing) for the full action
  menu, drawn as an iOS-style frosted sheet beside the lifted row: below a row in the
  top half of the screen, above one in the bottom half. Hold a project group header on a coarse
  touch screen for its bottom sheet (**New thread**, **Copy path**, **Move up**, **Move down**); right-click
  and `Shift+F10` keep the desktop context menu on fine pointers, including narrow desktop
  windows. A choice list, such as notification levels, opens in place with Back. In bb's mobile
  app (iOS and Android), long-pressing a row plays a light impact haptic, and swipe threshold
  crossings and menu-item taps play a selection haptic when enabled in
  settings. Haptics run only inside bb's mobile app (no iOS Safari switch overlay or Android
  browser `navigator.vibrate` fallback). On a tablet the same hold opens the desktop menu.
- Select several threads on a desktop with bb's own keys. Shift-click takes the range from
  the thread selected last, or the open one. Cmd/Ctrl-Shift-click adds or removes one.
  A project's or group's header stands for all its threads, folded or not. Escape, a plain
  click or a press elsewhere clears.
  - Right-click a selected row or header (or press Shift+F10 on it) to settle, snooze, wake,
    un-settle, pin, mark read or unread, or delete them all. An action shows only when every
    selected thread has it, and the menu counts the subthreads it takes along and the threads
    in folded groups. Settle archives, so bb asks once and offers one Undo.
  - Threads an action failed for are named in a toast and stay selected.
  - Rename, Copy link, Open in split, section moves and other plugins' actions act on one
    thread: open that thread's own menu. Dragging a selected row still moves that row alone.
- Drag a card to a split pane, or Cmd/Ctrl-click to open one.
- Drag a card onto another to nest it, or onto a project header to un-nest it.
- Drag a project group header onto another group to reorder the project in bb.
- Cmd-drag a pinned icon in the rail (Ctrl-drag off macOS), or press Option/Alt+Up or Down on it, to move it. The order is bb's own navigation order.
- bb's search, its thread shortcuts, and modifier-click split-open all keep working.

## Configuration

Choose preferences in **Settings → Plugins → GTD Sidebar**. Project grouping
defaults **on**. Optional enhancements default **off**. The SDK stores
these preferences on the server and updates open clients when they change.

### Feature catalog

Core means available while GTD Sidebar is your sidebar. Core actions run
only when you use them, apart from reads and clocks needed to keep the inbox
accurate. GTD Sidebar never invokes an AI model or polls external services;
before an idle thread settles, it has Source Control read that thread's pull
requests.

| Core sidebar feature | What it does                                                                                                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Action shelves       | Pinned, Blocked, Next Action, Waiting, Snoozed, your own threads settled in the last 24 hours, and Archived for older ones. Running work and pending interactions stay visible.                |
| Repository groups    | Group shelves by BB repository, toggle groups from plugin settings, fold groups, create a thread from a group, and reorder groups.                                                             |
| Thread families      | Fold using BB's shared preference. Desktop drag or keyboard drag nests/un-nests threads using BB's parent relation.                                                                            |
| Thread actions       | Pin, snooze until tomorrow at 09:00, settle/archive with native Undo, restore, delete, and insert a thread reference into the composer.                                                        |
| Navigation           | Row click, search, Cmd/Ctrl-click split-open, and drag-to-split. Preserve BB/Vimium thread shortcut anchors.                                                                                   |
| Status and details   | Unread titles, activity indicators/counts, time, PR badges, the model maker's logo on bb harness threads, machine globe/color and host identity. These make thread state and location visible. |
| Row layout           | Every thread takes one line. On mobile, long-press opens the action sheet without requiring haptics.                                                                                           |
| Blocked mark         | The `mark_blocked` agent tool, **Not blocked** in a row's menu, and `bb gtd-sidebar blocked`, which lists the blocked threads and their reasons.                                               |
| Rename command       | `bb gtd-sidebar rename [<threadId>] --title "<title>"` sets the title you pass, with automatic naming on or off.                                                                               |

| Optional setting (key)                               | Default | Effect when enabled                                                                                                                                                                                        |
| ---------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Group threads by project (`groupThreadsByProject`)   | On      | Organize shelves into project groups. Settled and Archived stay flat lists.                                                                                                                                |
| Auto-settle idle threads (`autoSettleIdleDays`)      | 7 days  | Settle a thread you have read and left this long with nothing open, as [Settling](#settling) lists. `0` turns it off.                                                                                      |
| Enable mobile haptics (`mobileHaptics`)              | Off     | Play a native selection haptic on long-press sheet item taps in bb's mobile app (iOS and Android).                                                                                                         |
| Let agents name threads (`automaticallyNameThreads`) | Off     | Give the agent of each root thread you start instructions to title it on the first request and rename it when the work changes direction, with your project naming rules inlined. Off leaves titles to bb. |

| Supporting preference              | Default                   | Purpose                                                                                                                                        |
| ---------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Local machine (`localMachineId`)   | bb's primary host         | The machine you sit at: its threads omit the globe, and project folders open there. This does not move threads or change their execution host. |
| Rail visibility (`railVisibility`) | Source Control and Search | Which navigation items the rail shows, and whether you moved its icons. Set it with the pins in the rail's **More** menu, not by hand.         |

### Opt-in and migration behavior

- Existing **explicit saved values** keep their meaning, including saved `true`
  for automatic naming. We retain the original keys and use SDK effective
  values. We do not infer consent from a token or existing data.
- Previously implicit defaults for automatic naming become **off**.
  Mobile haptics also require an explicit opt-in.
  No migration writes `true` on an existing or new installation.
- Thread rows are always one line with no hover tooltip card. The former
  `compactThreads`, `showProviderIcon`, and `gitButlerBranches` settings are
  gone, and saved values for them are ignored. So is `autoSettleOnPrMerge`: a
  merge no longer settles a thread, whichever value was saved.
- Cursor Projects coordination has been removed. Existing native threads appear
  in the ordinary inbox. Legacy project data is retained but unused, and project
  subscription polling and delivery no longer run.
- Settings take effect without a plugin reload. The selected sidebar itself stays
  BB's explicit Appearance preference.

## Troubleshooting

**My sidebar looks the same after installing.** An earlier choice in Settings →
Appearance → Sidebar thread list outranks Automatic. Choose GTD Sidebar (Inbox) or Automatic
there. Another installed thread list can also win Automatic; pick one explicitly.

**A snoozed thread came back early.** That is the design: a snoozed thread wakes when
it starts working or asks you a question.

**Uninstalling left data behind.** Snoozes live in the plugin's own database,
which bb removes with the plugin. Each browser also keeps a copy of the
sidebar's last answers (snoozes, groups, open families, settings) in
`localStorage` under `gtd-sidebar:*`, to open on while bb answers. bb doesn't
clear those; clear the site's data to remove them.

**The sidebar says it couldn't load something.** The list is drawn without it,
so a thread may sit in the wrong section. Press **Retry**. "Send and go to the
next thread" stays on the current thread until the list has loaded.

## Credits

Forked from bb's own example, and released as `t3sidebar` until 0.3.0. bb keys a
plugin by its id, so the renamed plugin installs as a separate one: install
`gtd-sidebar`, then uninstall `t3sidebar`. Snoozes do not carry over — they live in
the old plugin's database and go with it.

|          |                                                                                                                                                                                                                                                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Upstream | [`get-bb/bb` → `examples/plugins/t3sidebar`](https://github.com/get-bb/bb/tree/f13c2d35f96540012b305f3b555839b30e1b6163/examples/plugins/t3sidebar)                                                                                                                                                                            |
| Commit   | `f13c2d35f96540012b305f3b555839b30e1b6163` (2026-08-07)                                                                                                                                                                                                                                                                        |
| Status   | Upstream removed the example in `9d0b8a9d5` (2026-08-20, #2143). Its last four commits are already reflected here: `96ffc38a7`, `5db62c817` and `4e07269cc` raised the engines floor and renamed the SDK package; `564090dfb` (#1708) added `experimental_Original` to the list props, which this plugin's test fixtures pass. |

Thread naming adapts the lifecycle design from
[`suiramdev/bb-plugin-thread-namer`](https://github.com/suiramdev/bb-plugin-thread-namer)
at commit `023d1229db020330a940e4bff060e23bd4b278d8`, still its latest commit on
2026-12-29.

The in-place rename editor, and the compact-viewport hooks it reads, are ported
from bb's forkable built-in Thread list (`plugins/thread-list`) and its component
registry at `desktop-v0.44.0` (`0baa605b32a00619c1d7e3f32be6553ebcf8244a`). GTD
Sidebar is not a fork of that plugin: its t3sidebar lineage has no upstream to merge
from, so features are ported one at a time.

Rename sync, each upstream change from `desktop-v0.44.0` to `main`:

- **Synced to** `main` at `c037f344bd337225497b08148dec2e0e00b0f008` (2026-12-29), after `desktop-v0.52.1`.
- **Ported:** `b91c67ff5` (#7793), the IME guard on Enter and Escape.
- **Already had:**
  - `1fbc83a2b` (#6546): the rename session is an external store, so typing redraws only the editor.
  - `b02281f0f` (#5042) and `b6743a36b` (#6364): no double-click rename on touch. GTD has no double-click rename at all.
- **Skipped:**
  - `b02281f0f` (#5042), `c7a10f237` (#6119) and `6794581f6` (#6763): rename in a dialog on a compact viewport or coarse pointer. GTD has no rename dialog. On a phone, the long-press sheet has no Rename. On a wide touch screen, the long-press opens the desktop menu, and its Rename focuses the inline editor only after the menu closes, so iOS may not raise the keyboard. That gap is open.
  - `2f004d573` (#5275): the move into `packages/shared-ui` (`inline-rename`, `inline-rename-editor`), structure only.
  - The editor's `fitContent` option (the thread header's), the pending-save shimmer (GTD dims the input), and the section, machine, clear and length-limit paths (GTD renames threads only).
  - `b007ffd18` (#8910): deletes upstream rename tests, with no source change.
  - `ec9b087ef` (#9223): moves the pending-save shimmer to bb's `ActivityMotion`; GTD dims the input instead.
  - `3d75511af` (#8962): adds `useCompactPointerCoarse` beside the compact-viewport hooks, for bb's own queue drawer.
- **Not shipped any more:** the Codex transport, removed from this plugin in `449a43891`. Its nine upstream commits since `desktop-v0.44.0` are skipped for that reason: `3f28c07f2`, `f59402885`, `3ffe70dbc`, `f526a8b9b`, `dbb247c60`, `0113f78e9`, `ac2829b9a`, `343b5e832`, `d9bcc98ca`.

## Develop from source

Install from source as shown under [Install](#install), then check a change
with:

```sh
bun run --filter '@smsunarto/bb-plugin-gtd-sidebar' typecheck
bun run --filter '@smsunarto/bb-plugin-gtd-sidebar' test
```

The test script needs Node 22.6+.
