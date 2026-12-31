# Local GenUI fork

This package is maintained in `smsunarto/bb-plugins`. It imports
[ComicBit/bb-plugin-genui](https://github.com/ComicBit/bb-plugin-genui) version
0.3.2 at commit `d8cac8d1781bac336214cc38981aba4a58d9c1c0` (2026-11-07), and
was last compared with upstream `main` on 2026-12-29, at 0.4.0
(`f39bc20e6c33fa3ce3488529e3a8cff191324d52`):

- **Ported from 0.3.3 and 0.4.0:** a `$name` declared by a later input counts as
  declared, a slider without a default starts at its `min`, `check_ui` fetches
  https images, compressed JSON lookups unpacked off the main thread, web cache
  statements compiled once with fewer writes, at most eight threads read at a
  time, snapshot patches read only while they fit, and `bb genui ask --reasoning`.
- **Ported from 0.4.0 (`f39bc20e6c`), written for this fork:** the `render_ui`
  tool with its `::ui` line and shorter instructions, and the Usage page with
  `bb genui stats`. Here `check_ui` and `ui` blocks stay, for places without the
  tool. A stored UI lives as long as its thread instead of being evicted, only
  its thread and that thread's forks can read it, and a thread may store 8 MiB.
  Usage is counted from the replies themselves, so older threads count too, and
  side chats with them.
- **Not ported:** compressed snapshots in SQLite, since their caps (200 rows,
  8 MB, 30 days) would drop changes that old replies still show. The shorter
  timeouts, smaller caches and 50-file patch limit. Skipping a stored snapshot's
  re-read on remount, since this fork shows the cached one at once.

The upstream Apache-2.0 license and bundled font license are preserved.

Local changes: workspace package metadata and dependency management, local
build/test commands, and agent text stored in `instructions/` for Agent Instructions → Plugins.
This fork adds visual previews, shared selection context, an on-demand reference and locally bundled app libraries.
The validator (`src/core/language/validate.ts`) carries the input coercions from upstream's
open pull requests #23, #24, #27 and #28, at `b1aa2eb`, plus local ones marked
`Local (bb-plugins)`: `name:` in an input's config object names its state, a
scalar literal is an input's starting value, `TextInput` and wrong-case names
are renamed, and `Form("Question?", [...])` is wrapped in a Card. Shapes agents
wrote in BB threads also render: `Select("label", options)` and
`Select("key", "label", options)` as a labelled Select, `Decision` with a
question and no criteria as a Radio question (only the Radio inside a Form),
and `source:` where no caption shows it is dropped. The retired
`PullRequest(refs)` still renders, outside every prompt and the gallery: its
refs as links, with Source Control's state on the one that is the thread's own
pull request. Each is a warning, and `render_ui` and `check_ui` list warnings on a passing
UI. Unknown names suggest at most three components instead of the whole
list, and the failure card scrolls past a fixed height. A closed block that
doesn't compile shows that card, never the part of it that compiles. A local
`Number(x)` function reads the number a text input holds, and an `Input`
bound to a state declared as a number keeps it a number while its text reads
as one. The compact instructions point to `render_ui` even on providers that defer tools. When a person's thread goes idle on a reply whose `ui` block
fails to compile, or whose `::ui` line names no stored UI, the server asks the agent once, agent-only, to resend it
fixed (not in `bb genui ask` trials); the _Repair broken UI_ setting turns
this off. Environments reads a worktree's pull request from Source Control's
`statusForThread` rows for the environment's threads, and watches them while
the row shows; GenUI reads no other pull request data.
Repository integration adds generated icons, a gallery story, and Apache license
checks. Lint reports inherited upstream diagnostics as warnings; the local
integration files retain the repository error levels. Formatter baselines retain
upstream layout and exact prompt text; newly authored code uses the repository format.

Install this copy from the repository root with
`bb plugin install ./plugins/genui`. The plugin keeps the `genui` identity.
To switch an existing Git-sourced installation, first save its settings with
`bb plugin config genui --json`: BB requires removing that installation before
installing the local path, and removal deletes its settings. Restore the saved
values with `bb plugin config genui set <key> <value>` after installation.

---

<div align="center">

# Generative UI for BB

**Your agents answer with charts, diagrams, maps, plans and forms you can use, drawn right in the chat.**

<img src="docs/media/carousel.webp" width="800" alt="A carousel of components rendered in BB: a funnel chart, a hand-drawn flow diagram, a route on a map, a weighted decision, a kanban board, a roadmap, an image comparison, a code review, a test report, a quiz and place cards.">

<sub>Every frame is a real component, rendered by BB from an example in [`gallery/`](gallery).</sub>

</div>

---

Agents in BB answer in markdown: a table for a comparison, a numbered list for a plan, a wall of pasted output after a test run. With this plugin they answer with the component the content calls for, and you can use it. Drag a slider and the numbers recompute. Click a box in a diagram to read about it. Pick an option or fill in a form and your answer goes into your message, beside anything you type; you send it when you're ready.

Agents in new sessions receive the component index. Only the optional visual preview needs a browser installation on the BB server.

## What an answer looks like

The agent sends a short spec with its `render_ui` tool:

```
$seats = 10
$plan = "Pro"
price = $plan == "Pro" ? 29 : 12
Card("Estimate", [Form([
  Row([Choice($plan, ["Basic", "Pro"], label: "Plan"), Slider($seats, 1, 50, label: "Seats")]),
  Metric("Total", "$" + fmt(price * $seats))
])])
```

The tool checks the spec and answers with errors to fix, or with a line such as `::ui{id="k3x9m2p7qa"}`. The agent puts that line in its reply, where the UI goes. Where the tool isn't offered, a ` ```ui ` block in the reply shows the same UI.

BB shows a card with a plan switch, a seat slider and a live total. Moving the slider recomputes the total in the page, without another model call. Your first change puts `Plan: Pro` and `Seats: 12` in your message box; every later change keeps those lines up to date, and they reach the agent when you send.

## What you get

- **84 components in 11 groups**, from cards, tables and charts to maps, kanban boards, Gantt roadmaps, quizzes and sandboxed mini-apps. Browse all of them, with 140+ examples, on the **Gen-UI Gallery** page in BB's sidebar.
- **Interactive without extra model calls.** Sliders, toggles, editable tables and filters re-evaluate the UI in the page. Buttons, forms and plan approvals put your answers in your message, however many questions a reply asks; nothing is sent until you send it.
- **Files instead of retyped numbers.** The agent saves what a tool printed and the component reads it: test reports (vitest, jest, JUnit), HAR files, hyperfine benchmarks, any JSON. Code is shown from the file, at the lines asked for. Tables, charts and metrics say where their numbers came from: the file they loaded, or the `source:` the agent gave.
- **Your BB project, read live.** `Changes()`, `Commits()`, `Threads()` and `Environments()` show the thread's diff, its branch, its workers and your worktrees, straight from BB.
- **Evidence you can check.** Acceptance grids that say what was really verified and by whom, image comparisons with a pixel difference, the chain from a commit to what is actually installed or deployed, and the plugins a handoff reloaded beside what BB runs now.
- **Agent work at a glance.** A handoff with what was asked, tried, where it stopped and the open questions, with next steps as buttons; what is still waiting and on whom; the subagents a turn ran, a failed or waiting one raised to the top; and the tries of a step that failed before it passed.
- **At home in BB.** Components use BB's own colours and type, follow light and dark mode, render while the reply streams, and keep their state as you scroll back. They follow your system's reduced-motion setting, and the plugin's _Animations_ setting turns motion off altogether.

<table>
  <tr>
    <td><b>Layout</b></td>
    <td>Card · Row · Stack · Grid · Tabs · Details · Divider · Carousel</td>
  </tr>
  <tr>
    <td><b>Content</b></td>
    <td>Text · Callout · Metric · Badge · Icon · KeyValue · Image · File · Entity · Sources · List</td>
  </tr>
  <tr>
    <td><b>Data</b></td>
    <td>Table · Chart (bar, line, area, pie, scatter, radar, funnel, heatmap, histogram, box) · Sparkline · Progress · Gauge · SegmentedBar · Steps · Timeline · Calendar · CalendarHeatmap · Tree · Code · Snippet · Diff · Diagram</td>
  </tr>
  <tr>
    <td><b>Media</b></td>
    <td>ImageSearch · Gallery · Map · Hotspots</td>
  </tr>
  <tr>
    <td><b>Inputs</b></td>
    <td>Slider · Stepper · Toggle · Choice · Radio · Select · Checklist · ListEditor · Input · TextArea · DateInput · Rating · OptionCards · Swatches · EditableTable · Button · Form · FollowUps</td>
  </tr>
  <tr>
    <td><b>Widgets</b></td>
    <td>Timer · Quiz · Flashcards · Walkthrough</td>
  </tr>
  <tr>
    <td><b>Project</b></td>
    <td>Changes · Commits · Threads · Tests · Json</td>
  </tr>
  <tr>
    <td><b>Dev</b></td>
    <td>Findings · Benchmark · Waterfall</td>
  </tr>
  <tr>
    <td><b>Manage</b></td>
    <td>Board · Roadmap · Status · Plan · Decision · Estimate · Environments</td>
  </tr>
  <tr>
    <td><b>Evidence</b></td>
    <td>Acceptance · Compare · Plugins</td>
  </tr>
  <tr>
    <td><b>Agent</b></td>
    <td>Handoff · Waiting · Agents · Retries</td>
  </tr>
</table>

For anything the components can't express, such as a small game or a simulation, the agent sends `render_ui` a self-contained HTML page, or writes it as an `app` block. It runs in a sandboxed frame with no network access. Apps use BB's theme and an SVG kit for diagrams, keep their `localStorage` with the reply, follow the _Animations_ setting, can put an answer in your message from a click (`genui.answer`), and open full screen or download as an HTML file. Agents get the full contract from `ui_examples(["app"])`, and `render_ui` checks an app before the reply.

## Install

```sh
bb plugin install https://github.com/ComicBit/bb-plugin-genui.git
```

This fork requires BB 0.52 or later. Agent sessions started after the install pick up the components. To update later, run `bb plugin update genui`.

To try it, ask an agent something with a shape: _"Compare Postgres, SQLite and DuckDB for a local analytics tool"_, _"Plan a two-day trip to Lisbon"_, _"Run the tests and show me what failed"_. Or let the plugin open a subthread for you:

```sh
bb genui ask "Plan a two-day trip to Lisbon" --reasoning low
```

## What it costs, and what it touches

- **Instructions.** Person-facing sessions get a short guide and component index. Including the tool descriptions this is about 1,000 tokens with the o200k_base tokenizer, excluding provider wrappers and schemas. `ui_examples` serves signatures, examples, `syntax`, `recipes`, `code-work` and `app` on request. Person-facing sessions are the threads you start from bb's New thread page or T3 Composer's New thread popup, side chats, and Captains. Subthreads and threads that a plugin starts for its own work get none.
- **Selection context.** A selection control outside a Form can opt in with `model: true`, for example `Choice($range, [7, 30], model: true)`. Apps can call `genui.setModelState({range: 30})` from a user gesture. Use `null` to clear. The agent can read those selections on demand with `ui_state` in the same thread. Selections never send a message or authorize an action. The server holds up to four recent blocks per thread in memory for up to 24 hours. Use **Clear** under the block or disable **Share selections** to clear shared context. Earlier tool results remain in conversation history.
- **Offline libraries.** Start an app with `<!-- genui: chart, konva, three -->`, listing only the libraries needed. The globals are `Chart`, `Konva` and `THREE`. BB loads pinned packages on demand and embeds them in standalone downloads. The app has no network access.
- **Visual preview.** On the BB server install the matching Chromium shell once with `bunx playwright-core install --only-shell chromium` from this checkout. The plugin needs its workspace dependencies and built app stylesheet. `preview_ui` renders ui and app blocks offline, by default at 768 and 390 CSS pixels, and returns screenshots, dimensions, layout hints and console output. It can also take a width from 240 to 1440 and a dark or light appearance. The screenshot stops at 1,600 px and 1.5 MB. Use the actual BB client to check live data, remote media, host controls and device behavior. Static `check_ui` stays available without Chromium.
- **Web lookups**, on by default and controlled by the plugin's _Web lookups_ setting. They run on the BB server, never in the page: photo search on Wikimedia Commons (ImageSearch), the lead photo of a Wikipedia article a Map place names (en.wikipedia.org and Commons), place names to coordinates with Photon (Map), map tiles from OpenStreetMap, and https images a UI shows, fetched through a proxy that refuses private addresses. Each service sees your IP address and what is looked up (the search words, the article titles, the place names, the map area), never the rest of the thread. With the setting off, nothing is fetched and the components say so.
- **Files.** Components read only the thread's workspace, its thread storage and `/tmp`. Screenshots returned from external tool/cache directories must first be copied into one of those locations. `check_ui` verifies local images in Image, Gallery, Compare, Hotspots and Entity with the same sandboxed image loader as the renderer, including missing-file and size failures. It also fetches the https images they show and reports each that does not load; with _Web lookups_ off it skips that. An `http://` image always fails, since only https images render.
- **Stored UIs.** What `render_ui` stores stays in the plugin's database for as long as its thread exists, up to 8 MiB a thread. Only that thread can show it, and the threads forked from it after it was made.
- **Usage counts.** The gallery's **Usage** page (the chart button) and `bb genui stats [--all] [--force] [--json]` show which components agents used, and how often. They're counted on your bb server from the replies in its threads. Only component names and counts are kept, and nothing is sent anywhere.
- **Elsewhere.** `bb genui render` prints a thread's last reply with every UI turned into plain markdown, for the terminal or for tools that read BB's SDK.

## How it fits into BB

On BB versions with `experimental_codeFenceRenderer` (merged in [get-bb/bb#5387](https://github.com/get-bb/bb/pull/5387)), BB hands `ui` and `app` fences directly to the plugin. UI renders while streaming and shows final diagnostics when the fence closes or the reply ends. Apps draw their markup while streaming but run only when their fence closes; an interrupted, unclosed app remains readable source. BB preserves the renderer instance throughout streaming and falls back to its code block if a language has conflicting plugins or a renderer crashes.

BB 0.45 and other versions without the slot still use the DOM overlay. That fallback considers a block complete after its text stops changing for 1.5 seconds: it cannot distinguish a closed fence from a pause or interruption. Changes to BB's page layout can turn those UIs back into code until the plugin catches up. State keys stay the same across the two rendering paths.

The full picture, from the instructions agents receive to how blocks stay steady while BB recycles rows as you scroll, is in [docs/architecture.md](docs/architecture.md).

## Develop

```sh
bun install --frozen-lockfile
bun run typecheck && bun run test
bb plugin build && bb plugin install .   # then, after changes: bb plugin reload genui
```

- `src/core/` is the spec language (lexer, parser, validator, an interpreter with no `eval`) and what each component means, by group in `src/core/components/`.
- `src/app/components/` holds their renderers; `src/server/` the Effect services behind the tools, RPCs and CLI; `gallery/` the examples the gallery page and the `ui_examples` tool show.
- `bun scripts/gallery-shot.mjs Map --mobile` screenshots one example; `bun scripts/readme-media.mjs` rebuilds the carousel above from a running BB.

## License

[Apache-2.0](LICENSE). The diagram font, Excalifont, is under the SIL Open Font License ([assets/fonts/Excalifont-OFL.txt](assets/fonts/Excalifont-OFL.txt)). Every image in `gallery/` was drawn or rendered for this project.

`Video(src, poster?, caption?)` plays a workspace or thread-storage recording with playback, volume, speed, fullscreen and picture-in-picture controls. Use a workspace path or `$BB_THREAD_STORAGE`; download remote clips to the thread host first. Playback requires a codec supported by the browser. Posters use the same file or HTTPS image loading as `Image`. Thread clips stream through SDK preview leases, including range requests for seeking; no full-file RPC transfer or 25 MiB cap. Prefer H.264 MP4 for portability. Gallery samples use bounded blobs. Clips wait for Play.

`VideoReview(scenes, mode?)` gives one timeline to each scene or camera. Supply a nonempty list of
`{name, after, before?, fps, markers?: [{frame, label}]}`. Use the same local file paths as `Video`.
Prepare pairs with the same start, framing and constant frame rate. Frames start at zero.
Review playback is muted and stops at the shorter clip. The initial mode is `"after"`. Use `"before"` or `"wipe"` to compare a pair. A single take uses
`after` alone. [Try the gallery example](gallery/VideoReview.ui).

The standard `Video` player uses `@bb-plugins/video-player`, shared with the HTML plugin: unmodified [Video.js](https://github.com/videojs/video.js) (`@videojs/html` 10.1.0), copyright 2025-present Video.js contributors, under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0).
