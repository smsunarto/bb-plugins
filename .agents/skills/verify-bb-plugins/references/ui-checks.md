# UI checks

Read this when a change affects sub-pixel sizes, UI a phone renders, or a thread side-panel tab. A desktop screenshot misses these problems. Run the scripts from the repository root.

- **If the result depends on sub-pixel sizes** (hairline borders, widths or insets that round at 3x): measure it with `bun scripts/webkit-shot.ts`, which renders the page in WebKit at a phone's size and pixel ratio. Headless Chrome computes a 0.5px border as 1px where WebKit computes one device pixel, so Chrome cannot show these differences.
  - A defect it shows is real in WebKit. A clean result is not proof for a phone: WebKitGTK is not iOS Safari, and the script header lists what it cannot show.
  - `backdrop-filter`, layer compositing, motion, and touch show in neither browser. Hand those off as "not verified on device", never as fixed.
- **If the change touches UI a phone renders** (compact `max-md` or `pointer-coarse` layouts, drawers, sheets, toasts, bottom bars): check each changed screen as a phone shows it with `bun scripts/phone-shot.ts`. Plain agent-browser screenshots have square corners, zero safe areas, and no touch, so they miss clipping a phone shows. The script's header documents usage.
  - Run `start <device> --session <id>` before interacting, then `shot --session <id> --out <path>` for each state, and `stop` when done.
  - On each screen, run `bun scripts/phone-layout.ts --session <id> --plugin <plugin-id>` and fix every issue it reports: controls spilling out of their row or flush against a divider, tap targets under 44 px, raw CSS color names, titles and labels that wrap to a second line (`wrap`), and text cut off with no ellipsis or fade (`clip`). Add `--all-wraps` to list every other wrapped text as `wrap?`, and truncate each one that is not paragraph text.
  - Inspect `<path>-framed.png` as a whole screen, not only the changed control. It passes when no content, border, or corner falls under the bezel, no label repeats across the title, tabs, and section headers, no control's fill reads as a stuck selection, and every per-row icon carries information.
  - Repeat with `start --no-insets`, which matches Android and an open keyboard.
- **If the change touches a thread side-panel tab:** open the registered tab at narrow, intermediate and wide widths, and at short and tall heights.
  - Drag the divider in both directions, and reopen a tab at its saved size.
  - Look for clipped content, overlapping controls, unwanted outer scrolling, and state that resets or remounts on resize.
