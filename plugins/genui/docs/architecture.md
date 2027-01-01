# How the plugin works

The internals behind [the README](../README.md): how agents learn the language, how blocks are mounted and kept stable, what each component reads, and where the code lives. File names are relative to `src/`.

## From instructions to a rendered block

1. `bb.agents.configure` selects the tools and short `inline-ui` guidance
   for threads a person reads, including side chats and `bb genui ask`
   trials. Workers and other plugin jobs get neither. The `render_ui` tool
   carries the component name index and action signatures. Both the index
   and detailed signatures come from `core/catalog.ts`.
   - `ui_examples` looks up component signatures, examples and sample data.
     The topics `syntax`, `recipes`, `code-work` and `app` supply the longer
     references only on request. The web-off notice replaces the map recipe
     when web lookups are disabled.
   - `instructions.test.ts` checks the host limits, a combined 4,000-character
     prompt budget, catalog coverage and working examples. Tool descriptions
     and schemas are separate from that budget.
2. The agent sends the UI to `render_ui`, then puts the `::ui{id="…"}` line
   it answers with into its reply. The tool checks the UI as `check_ui` does
   and stores it only when it passes, so the reader never sees a failure.
   - `server/replies/stored-uis.ts` keeps the UI by thread and id. `get_ui` finds it
     for its own thread. A fork or side chat gets every UI its source could
     read when it was made (`thread.created`; a sweep at start catches up on
     those made meanwhile), so it can also show one its copied replies stop
     short of. Deleting a thread removes the UIs no other thread has. A
     thread may store 8 MiB; a full one makes the tool say to use a block.
     Nothing is evicted, so a line works as long as its reply does.
   - The line carries `status="your turn"` when the UI waits for an answer, so
     tools that read only the reply's text (GTD Sidebar) know.
   - Without the tool (asks, reports, other providers) the agent writes the
     same spec in its reply as a fence, which renders while it streams.
   - ```ui specs use the spec language, whose components are listed in
     `core/catalog.ts`.
   - Apps (```app, or HTML sent to `render_ui`) hold a self-contained HTML document, for things the
     components can't express. The reference line says what the page can
     rely on; `ui_examples(["app"])` returns the whole contract (`APP_GUIDE`
     in `server/examples.ts`) and the example pages in `gallery/app/`, which
     `server/appLint.test.ts` keeps lint-clean.
   - `check_ui` compiles a block with its files loaded and
     returns the errors (wrong Snippet ranges, unreadable files, images
     that don't load) and the
     text version of what the user will see. It also tries the block's
     inputs the way a reader would (`core/language/probe.ts`, at most 24 per
     block, each from the initial state): sliders and steppers at both
     ends, toggles flipped, every option picked, lists emptied and
     filled, text cleared, Set buttons pressed. An error one of them adds
     is reported as `After setting $n to 0: …`, so a block that only
     breaks on the first drag is fixed before the reader sees it.
     `gallery.test.ts` runs the same probes over every example. For an app
     (`language: "app"`, or a spec starting with `<`) it runs
     `server/appLint.ts` instead, server only since it uses `node:vm`:
     classic scripts are compiled without running, so syntax errors and
     top-level await are reported at the app's own lines; network use is
     an error; dialogs, links that can't open, indexedDB, `genui` calls
     outside a function and 100vh heights are warnings. Only errors set
     `isError`. Apps may be 100,000 characters; ```ui specs keep 20,000.
   - `preview_ui` launches sandboxed Chromium on the BB server on demand.
     Each width gets a fresh offline context with service workers and
     downloads blocked. The browser never visits the user's BB session.
     `app/preview-page.tsx` loads the chunks the block needs, then mounts
     the actual LiveUi renderer via the SDK's isolated slot harness, using the built stylesheet and preloaded files
     from the requesting thread. Project views are photographed as they look
     while loading, and network resources, video
     playback and BB-hosted primitives can differ from the live client.
     HTML apps use the same `buildSrcdoc` and opaque sandbox as the thread.
     The preview returns measured sizes, bounded console and layout hints
     and a PNG per width. Calls time out after 25 seconds, with up to two
     calls at once. Each browser closes on completion, cancellation or error.
3. Rendering:
   - With BB's merged `experimental_codeFenceRenderer` slot (#5387), BB
     hands each fence to `app/reply/SlotFence.tsx` with `code`, `language`,
     `status: "streaming" | "closed" | "unclosed"`, a per-language index
     and its message identity. Closed means the delimiter arrived; unclosed
     means the reply ended without it. UI finalizes diagnostics for either
     terminal status. Unclosed apps render `Original`, never partial HTML.
     BB keeps the renderer instance through streaming, closure and reply
     completion. Missing, disabled, conflicting or crashing renderers fall
     back to BB's code block; a crash is retried when code or status changes.
     The props are the SDK's `ExperimentalCodeFenceRendererProps`. The plugin
     requires BB 0.49, which always has the slot.
   - BB's timeline unmounts rows that scroll out of view and remounts them
     on the way back, so a block must open at its final height or the
     conversation moves under the reader. A remounted block reuses what it
     had: files and its images
     already read in this page (`useLoadedData`), its settled state, an
     app's last height, a diagram's last drawn height at that width (kept in
     `localStorage`), and no replayed entrance. A diagram holds that height
     exactly until BB draws it (BB draws a Mermaid block only within 256 px
     of the screen); one never drawn on this device keeps the tallest of its
     placeholders, so it moves once, when it draws. BB's code viewer shows a
     fixed skeleton while it highlights and then draws code at a height set
     by its line count alone (no wrapping), so a Code or Snippet body holds
     the height that many lines took on this device (`app/block/codeHeight.ts`,
     learned from code the viewer drew, in `localStorage`) until the
     pulsing placeholders are gone. A block opened on a fresh
     page (the app started, the plugin reloaded) holds the height it last
     settled at, at that width (`app/block/reservedHeight.ts`, also in
     `localStorage`), until the files and images it reads arrive and its
     pictures decode, however long a remote BB takes (a picture the browser
     can't decode isn't kept for the page, so the next mount reads it
     again); a component waiting for a `Load` is a quiet
     placeholder, never an error line. List-shaped Project components
     (Changes, Commits, Threads, Environments) can't know their length
     before BB answers, so on a first view they grow once. An Image is laid out at the natural
     size its picture last decoded at (kept in `localStorage`; not for SVGs,
     which lay themselves out) before the picture arrives, and a reply seen
     answered folds its choices on the first frame instead of when BB's
     outline is read again (`app/reply/useSuperseded.ts`); until the outline says,
     the block remembers no height. Height glides (`useSmoothHeight`) only
     follow the user's own input; anything else snaps. `scripts/scroll-jitter.mjs`
     measures it. Mounts carry `data-genui-fence` and
     `data-genui-renderer="slot"`, and persistent keys are
     `bb.genui.state:${message.id}#${language}#${index}`.
4. ```ui specs render while the reply streams: `compileStreaming` renders
   the longest prefix that compiles, cutting after each finished string
   too, so `Metric("Total", "$"` shows while `+ price` is still coming. A
   string still being written on the last line is closed where it stops
   when it is prose (Text, Callout, Card titles, table cells, step details),
   so a paragraph grows instead of appearing whole at its closing quote, and
   an open `**` or code span in it is closed too, so the run is styled from
   its first word instead of flipping when the closer arrives (after Zeron's
   `mend`). Paths, place names, image queries, icons, tones and labels a
   tap would send wait for their closing quote. The result's `open` names the
   calls this closed itself; a component inside one (`HalfWrittenContext`)
   holds back what isn't known yet, such as an error, a check's result or a
   Handoff's status, so nothing shown is taken back. What mounts while a block
   streams only fades, never moves, for three times the average gap between
   appends (120–400 ms, after Zeron's `veil`); the rise and stagger are for
   blocks that open complete and for what the user's input reveals
   (`app/components/kit/motion.ts`). Entrances, height glides and smooth scrolls hold
   still when the system asks for reduced motion or the `animations` setting is
   off (`reducedMotion()`). With the setting off, each block, placeholder and portal also
   carries `data-genui-motion="off"`, under which `app.css` stops every CSS
   transition and animation; the system setting reaches CSS only through
   `motion-reduce:` variants. The page reads the setting with `useSettings`,
   live, and keeps it in `localStorage`, since BB answers after a fresh
   page's first blocks have mounted. ```app blocks run only after the
   closing delimiter. Until then a preview frame
   (`sandbox="allow-scripts"`) draws the markup written so far:
   `core/app-block/partialHtml.ts` drops an unfinished tag or entity and every
   `<script>` and keeps complete `<style>` blocks, the host posts the result
   at most every 300 ms, and the frame's own bootstrap morphs its body in
   place (drawn nodes keep their identity), stripping inline handlers,
   `javascript:` URLs and embedded frames. The finished app opens under the
   preview at its height and replaces it once loaded. Apps run in an
   `<iframe sandbox="allow-scripts allow-forms">` with an opaque origin, a
   no-network CSP (with `form-action 'none'`) and BB's theme variables, and
   size themselves to their content; their heights go through
   `reservedHeight.ts` like a block's. BB's streaming-tail move preserves
   iframe documents where `Element.moveBefore` exists; elsewhere an iframe
   can reload once during settlement even though React state survives.
5. Interactions re-evaluate the spec locally, with no model call. State
   persists per block in `localStorage`. Inputs outside a Form stay local
   unless the block explicitly shares a filter (see Selection context).
   Picks never start a turn. The thread's composer is the answer sheet
   (`app/reply/answerSheet.ts`, pure rules in `core/reply/answers.ts`). A question is a
   run of choice Buttons (no action: the label is the answer; `Send(text)`:
   that text), a Form, a Plan's Approve, a Decision's option, a FollowUps
   prompt, the replying rows of a List, or a Findings
   action. Choices are single-select toggles (`aria-pressed`): a
   pick stages its answer, picking it again withdraws it, a sibling
   switches; a Set beside a Send runs at once. A Form's first field edit
   stages the whole Form as one `Label: answer` line per field
   (`core/components/inputs/form.ts`; a multi-select lists what was picked and what was not,
   `CSV, JSON (not: XLSX)`), typed fields after a 300 ms pause; there is no
   submit button, and `submit:` in old replies is accepted and ignored
   (catalog `legacy` params never reach a signature). Every block of a
   thread (each its own React root) stages into one module-level sheet per
   thread, which keeps one plain-text "answers block" in the draft: its
   entries in reply order (message by its place in the conversation
   outline, then fence, then document order in the block), one paragraph
   appended after what the user wrote, then replaced in place with
   `composer.replace`, moving the mention ranges after it and never touching
   the user's text; an empty sheet takes the block out. The sheet owns the
   range it wrote, not text that looks like it: each draft change is aligned
   against the last one (common prefix, and common suffix) and the range
   moves with text typed beside it; an edit inside it, a mention pill over
   it, or a change the two alignments place on different sides of it (the
   user pasted the same answer next to it) makes it the user's text, and the
   next change appends a fresh block. Only extra line breaks between its
   lines (an editor's paragraphs) leave it the sheet's, then and through
   later edits beside it; a TextArea answer's own blank line must stay. A
   change that takes the whole block out withdraws those answers (the
   composer is the truth for what will be sent), unless it empties the
   draft: BB submitting (`isSubmitting`) makes them sent at once; otherwise
   they stay staged until `onSubmitted`, the reply being superseded (the
   fallback for a composer that reports no submissions), or anything going
   back into the draft (text, a mention, an attachment) or a new pick, which
   makes it a deletion. A Form stages only on the user's own edit of a
   field, never because the sheet's entry differs from it; its typed answer
   waiting out the pause is written first on leaving the field, on Enter, on
   any press (BB's send button) and when BB starts submitting (those
   document listeners exist only while an answer is pending). It never
   focuses the composer or toasts; a muted "In your message" line marks a
   staged question. The sheet (entries, the block's range and the draft text
   it stands in) is read once per thread from `localStorage` and written on
   every change, so a reload, with the draft BB keeps, restores the picks.
   Windows on one thread don't merge: the last write wins, and a stale
   window can at worst append a duplicate block. The gallery shows what a
   pick would put in the message; only a thread with no composer on screen
   (or one without `replace`) sends a pick at once, and its Forms keep a
   Send button.
   A control whose action leaves the block says so
   (`app/components/inputs/action-logic.ts`): a glyph at its end (`Sent` for an
   answer, `ExternalLink` for a link, `Copy` for a copy) and, on hover or
   keyboard focus, BB's tooltip (`@bb-plugins/ui/tooltip`) saying what pressing does now (`SendEffect`): an answer reads
   "Add to your message", "Take it out of your message" once picked, and
   "Send as your reply" where a pick is sent at once; a link shows what it
   opens and a copy what it copies. A text the control already shows isn't
   quoted again, unless the button's width cuts its label off (measured as
   the pointer arrives or focus lands); otherwise it is quoted, as a
   Decision's weights or a Form's answers. Links show the address the
   browser opens, without a user name or password, and one LiveUi won't open
   (not http or https) says so (`openableLink`, shared with LiveUi's
   OpenUrl). A quoted text's later lines are indented, so none reads as
   another action's line. A spec's `icon:` that is an action's glyph is
   dropped on a control that acts (a Button, a List row): the glyph at its
   end already shows it, or it would promise another action; a picked choice
   shows a check in front instead. Hints hold still under reduced motion.
   This covers Buttons (Decision's too), List
   rows, FollowUps, Form's Send, Plan's Approve, the Findings fix buttons,
   Entity's link, Waterfall's Open and Board cards. `Set` changes only the
   block, so it gets neither. A block shares one tooltip provider
   (`HintProvider` in LiveUi), so a neighbour's hint shows without waiting
   again. Hints take no pointer events and close as the pointer leaves. A
   control keeps the same tree with or without a hint, so an action that
   changes with state doesn't remount a focused button. Touch screens show
   the glyph only. Buttons that open a file in BB draw `FileText`, the File
   component's icon, so `ExternalLink` always means a web page. A row that
   names a file draws that icon once: a code frame's header ends with the
   open button (or leads with a plain icon where BB can't open the file), and
   a file listed as an item (a Findings group, a review artifact, Acceptance
   evidence) is itself the control that opens it.
6. Choices close once sent. Consecutive Buttons render side by side (a Row
   of Buttons too). When the user sends the draft (`composer.onSubmitted`)
   every staged answer becomes its block's sent answer (several per block,
   kept as `<stateKey>:answers`; a block's single `:answer` from before
   reads as one): a choice folds into one "sent" line, a Form turns
   read-only with "Sent". Once the thread has a user message after the
   reply (typed, or sent from anywhere), its open choices go away.
   `app/reply/useSuperseded.ts` reads that from BB's conversation outline and
   re-reads it only on thread events that can add a user message, so it
   holds for blocks BB has scrolled out of its timeline. A user row whose
   sequence is below one already listed doesn't count: BB's outline can put
   an old rejected steer at its end (`app/reply/supersession.ts`). Copy and link
   buttons stay.
7. A state declared with the wrong but losslessly convertible type
   (`$picked = ""` for a Checklist, `$n = "12"` for a Slider) is read as the
   type the input needs, with a warning instead of a failed block. The
   language also takes what models write anyway: named functions
   (`paid = p => sum($rows.filter(r => r.by == p).map(r => r.amount))`,
   called as `paid("Ana")`; no recursion, keys per call site) and object
   keys written as bare words (`{Good for: "views"}`). A style argument
   (`color:`, `background:`, `size:`…) is an error that says why:
   components draw in BB's theme, and `tone:` is the status colour where a
   component has one.
8. Data by reference: `Load("path")` reads a JSON (also `.sarif`, `.har`),
   CSV, TSV, JSONL or text file (a log, tsc output, lcov), and
   `Snippet(path, from, to)` reads lines of a file, so the model doesn't
   retype values or code. A loaded list may hold 20,000 items, so whole
   reports reach their component; a spec iterating one (`.map`, `.filter`)
   is still capped at 1,000. `Image(path)` loads png, jpg, gif, webp,
   svg or avif files (5 MB cap) through the `load_image` RPC. Paths are
   workspace-relative, `$BB_THREAD_STORAGE/…`, or absolute. Components that
   show code at a location their data names (a stack frame, a finding, an
   uncovered line) read the file through `runtime.readText`. The backend
   (`server/files/thread-files.ts`) only reads inside the thread's workspace, its thread
   storage and `/tmp` on the environment's host, where agents and their tools
   save screenshots and reports. BB refuses a symlinked root and macOS's
   `/tmp` is one, so `/tmp` paths are read through `/private/tmp` first.
9. Web lookups (`server/web/`), the plugin's only network access, run on the BB
   server, never in the browser, behind the `webLookups` setting (on by
   default):
   - ImageSearch and Gallery `{query}` items: the search words go to
     Wikimedia Commons (commons.wikimedia.org); the photo comes from
     upload.wikimedia.org, credited with its author and licence.
   - Map: names of places given without coordinates go to Photon
     (photon.komoot.io, one request a second); tiles come from
     tile.openstreetmap.org, whose tile coordinates reveal the area viewed.
     The map shows the OpenStreetMap attribution.
   - Map places with `wiki`: the title goes to en.wikipedia.org's page
     summary. Its lead image counts only when the original is on
     upload.wikimedia.org, the scaled copy (upload. or thumb.wikimedia.org)
     is the same Commons file, and Commons' extmetadata names an Artist and
     a CC or public-domain licence (`findWikiPhoto` in `server/web/commons.ts`, RPC
     `web_photo`, cached as `wiki:<title>`: 30 days for a photo, 1 for none).
   - Any https image (Image, Gallery, Entity, Hotspots) is fetched from the
     host in its link, through a proxy that refuses loopback, private,
     link-local and other non-public addresses (checked on the connected
     address and on every redirect), non-image bytes and files over 5 MB.
   Each service sees this machine's IP address, the request and a
   User-Agent naming the plugin; no cookies, thread text or account
   details. Answers are cached in the plugin's own database (up to 128 MB).
   Markdown renderings run the searches and Map photo lookups too and then
   link upload.wikimedia.org directly. Off: nothing is fetched, the
   components say so, and the instructions tell the agent.
10. An app's page gets, before the model's HTML, the bootstrap in
    `core/app-block/appDocument.ts` (ES5 text that runs in the frame) and BB's base
    styles with the SVG kit: `t`/`ts`/`th` text, `box`, `arr`, `leader`,
    `tone-*` tints mixed from BB's tokens, and a `#genui-arrow` marker
    (WebKit has no `context-stroke`, so its arrowheads are drawn in the
    muted colour). The bootstrap fills the sandbox's gaps:
    - `localStorage` and `sessionStorage` are in-memory Storage objects (an
      opaque origin has neither). localStorage writes are posted to the
      host, debounced, and saved in its localStorage as `<stateKey>:storage`
      (256 KB per app; `bb.genui.appStorage` indexes them, 1 MB for all,
      oldest write evicted first); the next document starts with them.
      Gallery apps don't persist.
    - `alert`, `confirm`, `prompt` and `window.open` return what a sandbox
      would and post `blocked`, shown as a note under the app. Chromium
      fires no submit event without `allow-forms`, so the frame has it, and
      a capture-phase listener cancels every submit (Chromium lets a form
      navigate about:srcdoc despite `form-action`). A click on a link the
      app didn't handle is cancelled: https opens in BB, `#part` sets the
      document's hash (it would otherwise resolve against BB's address and
      load BB in the frame), anything else posts `blocked`.
    - The Animations setting reaches the frame in its config and live
      (`motion`): off, a style zeroes animation and transition durations,
      `genui.reducedMotion` is true and `matchMedia` answers the
      reduced-motion queries itself.
    - `genui.answer(text)` and `genui.openLink(url)` work only during the
      user's own gesture (`navigator.userActivation`, or a flag the
      capture-phase pointer, click, key and change listeners set for the
      current task). An answer goes to the thread's answer sheet as the
      block's question `"app"` through the hook ```ui blocks use
      (`useBlockAnswerTarget` in `LiveUi.tsx`), with the same "In your
      message" and sent lines.
    `app/app-block/appBridge.ts` checks everything a frame posts against exact shapes
    (`height`, `error`, `storage`, `blocked`, `answer`, `openLink` with an
    https URL, `escape`); the host sends `theme`, `motion` and, to the
    preview, `preview`. Full screen makes the app's always-displayed
    `<dialog>` modal (`showModal()`): the top layer escapes any transformed
    ancestor without moving the iframe, so the app keeps its document, and
    an Escape the app doesn't handle is forwarded to close it. With BB's
    threads side by side or stacked, the dialog is placed over the app's own
    pane (`app/block/paneBounds.ts`, from BB's `data-split-pane-id` markup) and the
    backdrop dims the rest; with one pane it fills the window. The block keeps
    its height in the chat meanwhile (`app/block/heldPlace.ts`, as for
    `VideoReview`) and ignores the heights the app posts, so closing puts
    the chat back where it was; the host then asks for one (`measure`). *Download as
    HTML* saves the same document built standalone: theme and current
    storage baked in, `genui.answer` a no-op, links opening a new tab.

## Selection context

The compiler marks programs that opt into `model: true`. Only those programs
collect visible selection bindings after evaluation. Forms, free text and
invalid fields stay out. The app bridge accepts small scalar selections from
`genui.setModelState` during a user gesture. The host identifies the block and
thread independently of the frame. Gallery interactions have no thread.

`SelectionStatus` coalesces rapid changes, reads the thread's shared data
on remount and after writes, and offers Clear and Retry. The server rejects
older revisions from the same client. `ui_state` uses the calling thread's ID,
takes no arguments and never dispatches a message. The in-memory store keeps
up to four blocks for each of 256 recently updated threads. A selection is
available for up to 24 hours. Archiving or deleting a thread, disabling
sharing or reloading the plugin clears the corresponding context.
The app's local storage stays separate. Values already read into agent
history remain there.

## Offline app libraries

`core/app-block/appLibraries.ts` parses a single leading `<!-- genui: chart, konva, three -->`
declaration. Only the requested packages are bundled. `server/browser-bundle.ts`
builds pinned, fixed entry points locally, appends their licenses and shares
the resulting promises across requests. No app code enters esbuild. BB
delivers each library through `app_library` and the client caches the result.
The finished frame and standalone downloads get the same inline scripts.
The streaming preview stays inert. No scripts or remote origins were added
to the sandbox policy.

## Components

Components come in groups: `layout`, `content`, `data`, `inputs`, `widgets`,
`media`, `project`, `dev`, `manage`, `evidence` and `agent`. A group has three
files in `core/components/<group>/` and its renderers in
`app/components/<group>/`:

- `catalog.ts`: each component's description and parameters. `core/catalog.ts`
  joins the groups and is the single source of truth: the validator checks
  specs against it and the instructions list it.
- `markdown.ts`: each component's plain-markdown form, joined by
  `core/markdown.ts`.
- `rules.ts`: what the language does for one component only, joined by
  `core/rules.ts`. A rule can rewrite a call (`recast`), name a common slip
  (`slip`), refuse a call (`refuses`), or say what an input adds to the checks
  and probes (`adds`, `probes`). `core/language/` names no component.

A component missing from the markdown forms or the renderers fails to
typecheck. To add one, declare it in its group's `catalog.ts` and
`markdown.ts`, write its renderer, give that renderer a chunk (below) and add
`gallery/<Name>.ui`.

### Chunks

The page that registers the slots loads no renderer. A block loads the code of
the components it names:

- `reply` holds the language, the layout group, text, tables, buttons and the
  other components most blocks use (`app/block/render.tsx`).
- Every other component is in the chunk `CHUNK_OF` in `app/chunks.ts` gives it,
  such as `charts`, `media` or `project`. A component in neither place, or in a
  chunk that doesn't export its renderer, fails to typecheck.
- `useSourceChunks` asks for the chunks as soon as the source names their
  components and keeps the block's placeholder until they are here. A component
  that joins while the reply streams waits in its own place (`FromChunk`),
  which also offers a retry when its chunk can't be fetched.
- `layering.test.ts` fails when `reply` or the slot registration imports a
  component from another chunk.

### Reference

- Layout: Card, Row, Stack, Grid, Tabs, Details, Divider, Carousel.
  Details folds its content, except around only evidence (catalog
  `evidence`: Gallery, Image, Video, Compare, Acceptance, Changes, Handoff,
  alone or in a Row, Stack or Grid): then its title is a plain heading over
  the open content, since agents fold a reply's proof away however they are
  told. Prose streaming in after the evidence makes it a fold that stays open.
- Content: Text, Callout, Metric, Badge, Icon, KeyValue, Image, File,
  Entity (product, place or person card with a detail view), Sources, List
- Data: Table, Chart (bar, line, area, pie, scatter, radar, funnel,
  heatmap, histogram, box; stacked), Sparkline, Progress, Gauge,
  SegmentedBar, Steps, Timeline, Calendar, CalendarHeatmap, Tree, Code,
  Snippet, Diff, Diagram (mermaid, drawn in the Excalidraw style; nodes with
  `details` open an explanation when clicked; pinch or ⌘/Ctrl + scroll
  zooms it in place)
- Media: ImageSearch, Gallery, Map (days, Wikipedia photos, a tour),
  Hotspots
- Inputs: Slider, Stepper, Toggle, Choice (a vertical list when its options
  are long), Radio, Select, Checklist, ListEditor, Input, TextArea, DateInput,
  Rating, OptionCards, Swatches, EditableTable, FollowUps, Button (primary,
  secondary or red destructive; an optional BB icon in front, resolved
  against `app/block/icons.ts`, and its action's glyph at its end), Form
- Widgets: Timer, Quiz, Flashcards, Walkthrough
- Project: Changes, Commits and Threads read the reply's thread's own state
  from BB (its checkout's diff, its branch's commits, its subthreads), so the
  model writes `Changes()` and no data. Threads reads threads in any project
  (a parent's workers often live in another), leaves out deleted ones, and
  opens each in its own project; Changes and Commits keep a snapshot
  per reply (the plugin's database), so an old reply keeps showing what it showed,
  with a Refresh. Threads also shows each thread's latest message, the
  question or approval it waits on, its model and reasoning level, and
  "Waiting on N running workers" for an idle parent. Pull requests are left
  to Source Control's `::source-control{pr="owner/repo#123"}` card; the
  retired `PullRequest(refs)` renders only for old replies (catalog
  `retired`), as links. Tests
  renders a list, a vitest/jest JSON report or a JUnit XML report (`Load`
  reads `.xml` as JUnit), Json any value as a collapsible tree.
- Dev: review findings and measurements. A linter's report, a log, a stack
  trace, a CI run, coverage and dependency reports have no component: the
  agent reads them and shows the lines or rows that matter.
  - Findings: a list or a review the agent writes, with the code at each
    finding, patches as diffs and "Fix this" / "Fix all"; a review's verdict
    and each finding's lifecycle (open, fixed but unconfirmed, confirmed,
    rejected with counter-evidence, deferred to an owner).
  - Benchmark (before/after, hyperfine, vitest bench, every run of a
    repeated experiment; rows measured under different conditions read "not
    comparable") and Waterfall (spans, a HAR, a Chrome trace), read from
    the file the tool saved to `$BB_THREAD_STORAGE`.
- Manage: Board (a list, `bb linear issue list --json`, `gh issue/pr list
  --json`), Roadmap (a Gantt), Status (project health), Plan (steps the
  user approves in one message), Decision (a weighted matrix whose weights
  the user tunes), Estimate (three-point, P50/P80/P90), and Environments,
  which reads the project's checkouts and worktrees from BB: branch,
  threads, uncommitted changes, ahead/behind and, from Source Control's
  `statusForThread` rows for its threads (core/components/project/sourceControl.ts), the pull
  request.
- Evidence, drawn from the user's own BB history (claims without proof,
  visual parity disputes, wrong installed builds, speech errors):
  - Acceptance: criteria × conditions, each cell passed, failed, blocked,
    not tested or only claimed, with who checked and the evidence (code at a
    line, a file, a link, an image); a verdict and what needs the user. It
    shows its first three criteria and every later required one that failed or
    is blocked; "Show all" appends the rest and closes again
    (`splitCriteria`), so no row on screen moves. The heading counts the ones
    not tested, folded or not. Changes shows three files the same way. What
    needs the user is summed up below the list.
  - Compare: a reference and a result image side by side, wiped, blinked
    or as a pixel difference with changed regions, zoomed together; it says
    when sizes or capture conditions differ.
  - Plugins: the BB plugins a handoff says it installed, reloaded or
    removed (`project_plugins`, the SDK's plugin list), each beside its name,
    version, source and status as BB has them now. The reply supplies only
    the claim; one BB contradicts (reloaded but not running, removed but
    still installed) is marked. BB reports no load time, so a matching row
    says the plugin runs, not that the reload happened. It needs no thread
    and polls only while a plugin is starting.
- Agent, what an agent reports about its own work (`core/components/agent/agent-work.ts`,
  `app/components/agent/agentWork.tsx`), from uistacks' AI-agent patterns and our
  thread traces, laid out like Linear's lists (36px rows, 44px on phones;
  13px titles; 12px muted meta; 14px status icons; hover fill in at once,
  out over 150ms; no press fill):
  - Handoff: laid out like a Linear issue, with no frame. One title line
    says what was asked and its status; the steps tried (each with a
    status), where it stopped and the open questions follow only when given.
    A primary Button that opens or runs something sits on the title line
    where there is room; the others stay together under the questions, stage
    answers like any Button and get a 44px box each on a coarse pointer. The
    checks behind it stay in Acceptance.
  - Waiting: what is blocked and on whom, the user's items first, then the
    longest. `since` (ISO) keeps a live clock; `waited` (seconds) is the wait
    as of the reply. One 1s clock per card runs while the card's root (which
    wraps the error and the list alike) is on screen and a wait is live; each
    tick recomputes ages and order. An action, which must be a Button, sits
    beside its request when the card is wide and under it when narrow.
  - Agents: subagents, nested up to four levels; a deeper agent is an
    error. A failed or waiting child is raised onto its parent, and failed or
    waiting rows open on mount. A wait is the user's ("needs you") only with
    `on: "you"`.
  - Retries: a step's tries on a purely proportional time axis, a bar per
    try and a dashed gap per wait, 1px apart; only the last try has a 2px
    floor. The header says how it ended and notes doubling backoff.
  - Readers reject a status or owner outside its choices. A top-level
    optional argument passed as null counts as omitted, as everywhere in the
    evaluator, so Handoff("…", status: null) is Done; a null inside a row
    (`tried`, `items`, `attempts`, an agent) is invalid. Only an omitted
    field gets a default. Errors name the field's path and a bounded type
    ("an object", "a list"), never the value. check_ui fails on any reader
    error, nested ones and those an interaction reveals included; the
    interaction is named by the field it changes ("After changing $more").

Table, Chart and Metric take `source:`, a catalog param flagged `unlisted`:
accepted, but left out of the signatures, since the reference states it once.
Without it, the evaluator adds `loadedFrom`: the plain-string `Load` paths a
static walk of the call's arguments reaches through named values, `$state`
initializers and named functions (`loadsReached` in `core/language/data.ts`, cached
per program). `RenderNode` draws either as a caption
(`app/components/layout/source.tsx`), never inside a table cell, and a stat strip
whose Metrics share one names it once; markdown puts `Source: …` under a
Table or Chart and after a Metric. Histogram and box statistics (type 7
quartiles, whiskers at 1.5 IQR, automatic bins at the finer of the
Freedman–Diaconis and Sturges widths rounded to 1, 2 or 5 × 10ⁿ) live in
`core/components/data/distribution.ts`, shared by the renderer and the markdown form.
`core/components/media/map.ts` reads Map's places for the component and its markdown alike:
a place without `day` stays on the previous one's day, which sets the
numbering, the list, each day's route and the tour, whose pace is
`tourStep` in `mapMath.ts` (six seconds over the stops, 300–1500 ms each).

What the user changes inside a component without a `$state` (weights,
unchecked steps, filters) is kept per block with `app/block/usePersistedState.ts`,
so it survives BB remounting the row as the user scrolls. `ui_examples`
also says, for each tool-backed component, the commands that save the file
it reads.

Every picture a component shows (Image, ImageSearch, Gallery, Entity,
Hotspots, OptionCards, Compare, Map photos, Video posters and Acceptance
evidence) opens in bb's own image lightbox, as chat attachments do
(`useViewer` in `app/components/media/viewer.tsx`): a press on the picture, and
nothing on top of it. Two places keep a button because a press there already
does something else: Compare's wipe, overlay and difference views (in the zoom
controls) and a Video's poster (under the player). The lightbox steps through
the component's pictures and zooms; a found photo is read at full size when it
opens. GenUI adds no button of its own to it.

Diagrams are drawings with parts to open, so they have the plugin's own
full-screen view (`FullScreen`, `ZoomPane`), which zooms with the wheel, a
trackpad pinch, two fingers or a double tap, and pans by dragging. Like an
app's full screen, it covers only the block's own pane when BB shows several (a
tap on the dimmed rest closes it). It sits on bb's dialog layer, so a picture
opened from a node's detail covers it. Touch goes through touch events, not
pointer events, so a gesture the browser starts (a scroll under two
fingers) can't cancel it, and cancelling them is what keeps iOS from zooming
the whole page. The zoom and pan geometry is `zoomMath.ts`, shared with
Compare.

Annotate has one owner, kitchen-sink's image annotator: it puts its button and
`A` shortcut on bb's lightbox and on any view announced with
`announceViewer` (`app/block/annotate.ts`), in the same place. The annotator draws on
pixels, so a diagram is handed over as a PNG of the whole drawing
(`diagramPicture.ts`), with Mermaid's HTML labels redrawn as SVG text, because
WebKit won't read back a canvas that HTML was drawn on.

Every surface a finger drags or pinches (the full-screen view, inline
diagrams, Compare, Map) carries BB's
`data-no-sidebar-swipe` and `data-no-secondary-panel-swipe` (`NO_BB_SWIPE`):
BB's mobile swipes otherwise take a sideways pan, or the outer finger of a
pinch, and slide a panel over the thread, so the next drag never reaches the
drawing. An inline diagram draws its zoom again whenever BB replaces the
drawn block, so the zoom survives BB re-rendering the row.

Diagrams look like Excalidraw (`app/components/data/sketch.ts`): Mermaid's
hand-drawn look in Excalifont on Excalidraw's palette, with decisions,
data stores, start/end points and events coloured by shape. Under BB's dark
theme the palette is Excalidraw's dark one, computed from its
`invert(93%) hue-rotate(180deg)` filter. A diagram has no frame or canvas of
its own: it is drawn on the card it sits in, its edge labels take that
colour (read from the page when it renders), and BB's diagram toolbar
(source, open, copy) is a quiet row of icons at its top right. Two fingers
or ⌘/Ctrl + scroll zoom it in place (one finger then pans it, and "Reset
zoom" fits it again); at its fitted size one finger scrolls the thread.
BB's open button shows it in the plugin's own full-screen view
(`DiagramViewer`), not BB's dialog, whose pinch listeners attach before the
dialog mounts, so on a phone it only pans; there a node with `details` opens
them in a popup over the drawing that folds to its title, and a tap
elsewhere dismisses the popup, not the view. A diagram that brings its own
front matter or init directive is drawn as written. The font's Latin subset
(25 KB, SIL Open Font License, `assets/fonts/`) is sent once per page by the
`sketch_font` RPC; diagrams wait up to 1.5 s for it, since Mermaid measures
text as it lays them out.

Every ChatGPT component the [OpenUI teardown](https://www.openui.com/blog/how-chatgpt-intelligent-ui-works)
describes has a counterpart, except the ones that need paid data services
BB doesn't have (product search, flights, news, stocks) and image or video
generation. Product and place cards (Entity) take their facts from the
model or from `Load` instead of a shopping search.

The Gen-UI Gallery page (`/plugins/genui/gallery`, in BB's sidebar) lists
every catalog component by group with its examples from `gallery/`
(`<Component>.ui`, `<Component>-<variant>.ui`), rendered as they appear in a
reply; `/gallery/<Component>` shows one component and `/gallery/<file>` one
example. One sticky header carries the navigation: on the index a search box
and the groups as chips (the group being read is marked; a tap jumps to it),
on a component's page back, where you are and the other components of its
group. Search (`/`, or the search button) opens a list under it: every
component by group, or the matches for a name, group, summary or example
variant ("kanban", "funnel"); arrows move, Enter opens. A component's page
starts with its summary and call signature from the catalog. Specs there Load and show files from
`gallery/` only. The same specs are what `ui_examples` returns, and
`gallery.test.ts` fails when a component has no example or an example
doesn't render cleanly.

## Clients

- **Web, desktop, mobile:** the BB mobile app is a WebView shell around the
  same web app, so it loads this plugin and renders the UI too. Checked in
  WebKit with iPhone emulation, including taps, sliders and the app iframe.
  Not run on a device.
- **CLI and SDK:** `bb genui render [thread]` prints the last reply with
  ```ui blocks rendered as static markdown (data loaded) and ```app blocks
  replaced by a one-line pointer. The `render_markdown` RPC does the same
  for SDK consumers. `bb thread output` still returns the raw source. In
  BB, `Frame` takes a `markdown` callback from `LiveUi`, and *Copy as
  markdown* (the reply's footer and the gallery's) copies
  `toMarkdownWithImages` of the current roots with the photos the page has
  already found (`foundImages`, `foundWikiPhotos` in `app/block/webLookups.ts`);
  Project components copy their placeholder line.
- **Notifications and outlines:** BB's push previews skip fenced blocks. The
  instructions make the reply open with a plain answer sentence, so that
  sentence is what previews show.

`::ui{id}` also still renders UIs that the earlier `show_ui` tool pilot stored,
which recorded no thread.

## Usage

`server/replies/usage.ts` counts components in the replies of visible threads and
side chats. For each thread it remembers
the last reply it counted and that thread's totals, so opening the page reads
only new replies. When that reply is gone, because a message was edited, it
counts the thread again. Threads it couldn't read make the numbers incomplete,
which the page and the command say. A running thread waits until it stops, and
one that changed while it was read is read again by the next count, since bb's
timeline doesn't mark a reply still being written. One count runs at a time;
the last numbers stay until it is done. A fork's copied replies count for the
original only. It stores component names and
counts, no text. The Usage page (`app/gallery/UsagePanel.tsx`), the `usage_stats` RPC and
`bb genui stats` share one report.

## Layout

Imports go one way: `core` ← `contract` ← `host`, `server` and `app`.
`layering.test.ts` fails on any other import, and on Effect outside `server/`.

- `core/`: what a UI means, as pure TypeScript.
  - `language/`: the lexer, parser, validator, a tree-walking interpreter with
    no `eval` (with step, node and list limits) and `compileStreaming`.
  - `components/<group>/`: the catalog, markdown and rules above, and the
    models the components draw from, such as `data/distribution.ts` (histogram
    and box statistics) and `media/map.ts` (Map's places).
  - `reply/`: finds the blocks and `::ui` lines in a reply, the questions and
    answers, and counts components.
  - `app-block/`: an app's document, bootstrap, libraries and streamed markup.
- `contract/`: what crosses between processes. `rpc.ts` holds every call with
  its input and answer schemas, `tags.ts` what makes a cached read out of date,
  and `source-control.ts` the calls to the Source Control plugin.
- `host/`: checks on the thread's machine that a video file may be played.
- `server/`: Effect services, bound to bb by `makePluginRuntime`.
  - `server.ts` scopes the instructions and binds the tools (`tools.ts`), the
    RPCs (`rpc.ts`), the `bb genui` CLI (`cli.ts`) and bb's events to the
    services that `services.ts` wires. Unloading the plugin interrupts what
    still runs and closes any preview browser.
  - `database.ts` and `migrations.ts`: the one SQLite database and its ordered
    migrations. `replies/stored-uis.ts`, `replies/usage.ts`,
    `project/snapshots.ts` and `web/cache.ts` own their tables in it.
  - `files/`: the confined file loader, also for the gallery and the diagram
    font in `assets/fonts/`, and the video leases.
  - `project/`: what Project components read. `checkout.ts` asks the Source
    Control plugin for checkouts and pull requests; `snapshots.ts` keeps what
    Changes and Commits first showed in a reply.
  - `replies/`: a thread's replies, stored UIs, checks, markdown and usage.
  - `preview/`: `preview_ui`'s browser.
  - `web/`: web lookups (address-checked fetches, Commons search, Wikipedia
    lead photos, Photon, OSM tiles, the cache).
- `app/`:
  - `app.tsx`: registers the slots. `chunks.ts` loads everything else.
  - `reads.ts`: the reads that components share. Reads go through bb's own
    query cache and refresh when the server names their tag.
  - `reply/`: `Fence.tsx`, the shared renderer; `SlotFence.tsx`, the native
    renderer slot, including terminal status policy; `UiDirective.tsx`, the
    `::ui` line; `answerSheet.ts`, picks and answers.
  - `block/`: `LiveUi.tsx` runs a block and `render.tsx` draws its nodes.
  - `app-block/`: the sandboxed apps (preview, frame, toolbar);
    `appBridge.ts` is what a frame may post, and app storage in the host.
  - `components/<group>/`: the renderers. `components/kit/` holds the frames,
    links and rows they share. Styling uses host token classes only; computed
    colors go through `kit/colors.ts`.
  - `gallery/`: the gallery and Usage pages.

## Develop

```sh
bun install --frozen-lockfile
bun run typecheck && bun run test
bb plugin build && bb plugin install .   # then: bb plugin reload genui
bun scripts/gallery-shot.mjs Map --mobile   # screenshot gallery/Map.ui at 393 px
bun scripts/gallery-shot.mjs Changes --thread thr_…   # examples that read a thread's state
bun scripts/scroll-jitter.mjs thr_… [--off]   # how far a thread moves while scrolling, vs BB alone
bb genui ask "Plan a day in Lisbon"          # try a prompt in a subthread that gets the instructions
```

Instruction changes apply to provider sessions started after the reload.
