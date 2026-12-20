<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg" />
  <img src="assets/logo.svg" width="72" height="72" alt="" />
</picture>

# Agentation

**Point at the problem instead of describing it.**

![bb 0.47+](https://img.shields.io/badge/bb-0.47%2B-88C0D0?style=flat-square)
![any platform](https://img.shields.io/badge/platform-any-3FA266?style=flat-square)
![no setup](https://img.shields.io/badge/setup-none-F1B467?style=flat-square)

</div>

<picture><img src="docs/media/hero.png" alt="Agentation: annotating elements in bb, then sending the batch to a thread" width="100%" /></picture>

Agentation puts a visual feedback toolbar over the whole bb interface — the app
shell and any surface another plugin drew. Click an element, write what should
change, and the annotation records the DOM selector, the React component path,
the bb route, the plugin that owns the element, and its public SDK UI
registration. An agent reads that, fixes the code, and resolves the annotation.
The marker disappears from every open bb window.

It is built on [Agentation](https://www.agentation.com) and its
[AFS 1.1](https://www.agentation.com/schema) annotation format. Agent tools are
registered natively, so there is no MCP server to run and nothing to configure
per agent. The toolbar talks to bb's own origin, so annotating through
`bb connect` works the same as annotating in the desktop app.

## What you get

With Vimium enabled, press **Escape**, then **A** within 1.5 seconds to open
feedback mode. Press **Escape** alone to exit. You can also assign a shortcut to **Annotate bb UI
(Agentation)** in bb's Keyboard settings or run it from the command palette. The
toolbar's built-in Cmd/Ctrl+Shift+F shortcut also remains available.

| Surface                    | What it does                                                      |
| -------------------------- | ----------------------------------------------------------------- |
| Toolbar                    | Mounts over the whole bb app, on every route.                     |
| Composer action button     | Shows the staged batch in every open thread and assigns it there. |
| `Agentation` nav panel     | The backlog: triage, reply, resolve, dismiss, and re-stage.       |
| `agentation_*` agent tools | Nine tools for the read → fix → resolve loop.                     |
| `bb agentation`            | The same operations from a shell.                                 |
| `agentation` skill         | Teaches agents the loop.                                          |

## Install

**From the marketplace** — add this repository once, then install by name:

```sh
bb marketplace add git:github.com/smsunarto/bb-plugins
bb plugin install agentation
```

bb resolves the newest `agentation/vX.Y.Z` tag and builds the plugin from it against
your bb, so the bundle always matches the host it runs on. `bb plugin update
agentation` follows the same release line. If another marketplace you have added
publishes a `agentation`, spell it `agentation@smsunarto`.

**From source** — clone the repo and install the plugin as a local path
source. This is also how you install a change that is not released yet:

```sh
git clone https://github.com/smsunarto/bb-plugins.git
cd bb-plugins
bun install
bun run --filter '@smsunarto/bb-plugin-agentation' build
bb plugin install ./plugins/agentation
```

The source path needs Bun and the `bb` CLI. It installs the plugin as a **local
path source**, so bb reads the files in place: edit, rebuild, reload, with no
reinstall.

The toolbar appears in the bottom-right corner of bb. There is nothing else to
set up.

## Usage

**1. Point at it** — click Agentation in bb's sidebar footer, then click
any element, including a plugin's own surface. Select several to annotate them
together, write what should change, and press **Add**.

To send each new batch automatically, run
`bb plugin config agentation set defaultThread <threadId>`. This uses the same
delivery mode as manual sends. Existing staged feedback stays put. If the thread
is missing or archived, check `bb agentation staged` for the error and send the
batch elsewhere. Run `bb plugin config agentation unset defaultThread` to stop
automatic sends.

**2. Send it to a thread (manual default)** — the annotation lands in a shared staging area, and
every open thread shows the same batch above its composer. Send one annotation
from its row, mention it in the composer, or press **Send all** to send the full
batch. A mention removes that annotation from staging when the message is sent.
In a new-thread composer, **Send all** includes the staged annotations in your
draft and submits it with the provider and environment selected in the composer.
Each row names the page the annotation was captured on, such as `from <thread>`.
If the agent finishes its turn without acknowledging or resolving an annotation,
it returns to staging. An annotation the agent acknowledged stays with that
thread until it is resolved or dismissed, the thread is deleted, or you stage it
again with the panel's **Stage again** or `bb agentation restage <annotationId>`.
Mentioning an assigned annotation in another thread, or in a new thread's
draft, gives that thread its details but leaves it assigned where it is; stage
it again to send it elsewhere. Staging it again sets it back to pending, so the
next agent has to acknowledge it again.

Choose **When sending to an active thread** in Agentation settings. **Default**
follows bb's **Steer running threads on Enter** setting. **Queue** waits behind
an active turn. **Steer** adds the feedback to the active turn. All three start
an idle thread.

Use the row action to discard one staged annotation, or **Discard all** to
discard the batch shown. Neither asks first: discarded feedback moves to the
panel's Dismissed view, where you can reopen it.

### What an annotation records

On top of the AFS fields, each annotation carries bb context, so an agent knows
where to look before it starts grepping.

| Field                                     | Meaning                                                                                                                                                                                 |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bb.route`                                | The bb route the annotation was taken on.                                                                                                                                               |
| `bb.pluginId`                             | Owning plugin, or `null` for the bb app shell.                                                                                                                                          |
| `bb.surface`                              | Public SDK surface such as `navPanel`, `composer.banners`, `experimental_tab`, or `experimental_threadAction`; `inline` / `overlay` for trusted custom content.                         |
| `bb.surfaceId`                            | Registration/item id exposed by the surface, such as `inbox`; omitted on older annotations or when bb does not expose one.                                                              |
| `bb.navigationItemId`                     | Sidebar row (`<pluginId>/<panelId>` or `__bb__/…`) when a navigation plugin drew the element. The row's entry comes from that plugin's `navPanel`.                                      |
| `bb.pluginProvenance` / `bb.pluginSource` | Whether the owner ships with bb (`builtin`, such as the bundled `thread-list` and `navigation`) or was installed (`direct`, `catalog`), and its install source. Recorded by the server. |
| `bb.threadId` / `bb.projectId`            | Source context resolved from the route.                                                                                                                                                 |

### Commands

```
bb agentation pending [--plugin <id>] [--json]   every open annotation
bb agentation staged [--json]                    annotations waiting for a thread
bb agentation send <threadId> [annotationId…]    assign staged annotations
bb agentation restage <annotationId>             return one to staging
bb agentation sessions                           annotated pages
bb agentation show <annotationId>                one annotation in full
bb agentation acknowledge <annotationId> [note…] mark as seen
bb agentation resolve <annotationId> [summary…]  mark as fixed
bb agentation dismiss <annotationId> <reason…>   decline, with a reason
bb agentation reply <annotationId> <message…>    ask the human a question
bb agentation toolbar [on|off]                   show or hide the toolbar
```

`bb agentation --help` and `bb agentation <command> --help` print the full
usage. User errors (unknown id, missing reason) exit 1 with a hint.

## Configuration

| Setting                           | Purpose                                     |
| --------------------------------- | ------------------------------------------- |
| Days to keep resolved annotations | Retention for the nightly prune. Default 7. |

Toolbar visibility is live state, not a setting. Use **Annotate bb UI**
in the sidebar footer, or `bb agentation toolbar off`.

When Agentation has no saved theme, it starts with the opposite of bb's resolved
theme: light on dark bb, dark on light bb. Agentation's own theme control then
saves your choice, and later bb theme changes do not replace it.

## Troubleshooting

**The toolbar is not there.** Run `bb agentation toolbar on`, or use **Toggle
Agentation toolbar** in the sidebar footer.

**An agent resolved an annotation but the marker is still on the page.** The
toolbar refreshes within about a second. While the annotation popup holds typed
text or the caret, the refresh waits, so that your draft is not lost. Finish or
close the note.

**An agent cannot find the feedback.** Staged annotations belong to no thread
yet. Send the batch to a thread, or tell the agent to call
`agentation_get_all_pending`, which reads across every page.

**Plugin safe mode is on.** Safe mode stops every plugin not included with bb,
so Agentation is stopped: no toolbar, panel, or agent tools. Nothing is lost.
Annotations and staging live in plugin storage, and notes typed but not yet
saved stay in the toolbar's local storage and are sent when it returns. When
safe mode ends, annotations sent to a thread that is still mid-turn stay with
that thread, and so do annotations an agent acknowledged. Annotations the agent
never acknowledged, and everything assigned to a deleted thread, return to
staging.

**Two panes sent the same batch.** The first pane assigns it. The second pane
refreshes instead of sending a duplicate. A failed delivery returns the batch to
staging.

## Develop from source

Install from source as shown under [Install](#install). Then run the watcher,
which rebuilds and reloads the plugin on every edit:

```sh
bb plugin dev plugins/agentation
bun run --filter '@smsunarto/bb-plugin-agentation' test
```
