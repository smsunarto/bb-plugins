## What you get

- Charts, tables, diagrams, maps, timelines, kanban boards and roadmaps built from what the agent found, in BB's colours and in light or dark mode.
- Inputs that work in place: drag a slider, tick a box or edit a table and the result recomputes in the page, with no extra model call.
- Answers that go back: buttons, choices, forms and plan approvals put your answers in your message, beside what you type, and reach the agent when you send it.
- Tool output as components: test reports, benchmarks, page-load waterfalls and JSON, read from the files the agent saved instead of pasted into the reply.
- Your project, read live from BB: the thread's changes, commits, worker threads and worktrees.
- Evidence you can check: acceptance grids that say what was verified and by whom, image comparisons with a pixel difference and plugin status checks.
- Small sandboxed apps for what the components can't express, such as a game or a simulation, with no network access. They keep their saved state with the reply and can put an answer in your message from a click.

## How it works

Once the plugin is on, agents in the threads you read learn the components and pick them on their own. They send the UI through a tool that checks it first, so mistakes are fixed before you see the reply. The Gen-UI Gallery page in the sidebar shows all 84 components with more than 140 examples. Its Usage page shows which components agents use, counted on your bb only. `bb genui render` prints any reply with its UI as plain markdown.

## Requirements and costs

- BB 0.52 or later.
- About 1,000 tokens of guidance and tool descriptions for human-facing sessions, with detailed references on demand. Worker sessions get none.
- Preview UI uses a locally installed Playwright Chromium shell on the BB server. Normal rendering and static checks work without it.
- Explicitly shared filters can be read in the same thread for up to 24 hours. Clear them under the block or turn off sharing in settings.
- Sandbox apps can include local Chart.js, Konva and Three.js builds, including in downloaded HTML.
- Web lookups, on by default and switchable in the plugin's settings: photo search on Wikimedia Commons, lead photos of Wikipedia articles a map names, place names through Photon and map tiles from OpenStreetMap. These services see your IP address and what is looked up.
- Components read files only from the thread's workspace, its thread storage and /tmp.
- Uses BB's experimental code-fence renderer slot where available. Older BB versions use a DOM overlay with a 1.5-second settlement heuristic; changes to BB's page layout can show those blocks as code until the plugin catches up. On the slot path, sandboxed apps draw their markup while streaming and run only after their fence closes.

Source and documentation: https://github.com/ComicBit/bb-plugin-genui
