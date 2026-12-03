// Regenerates the plugin's stylesheets from yoji's: the task rules only, scoped to the plugin's page root, with yoji's
// palette, fonts, radii and shadows read from bb's theme tokens. Run it again after changing a table below:
//
//   bun plugins/scott-workspace/scripts/port-css.ts <yoji checkout>
//
// It fails, writing nothing, when a raw colour survives, a selector would match from the universal bucket, or a
// replacement below no longer finds its text in yoji's source. It then lists the classes the views use that no rule
// styles, and the rules left for classes no view uses, so a cut feature's CSS can be dropped here.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AtRule,
  parse,
  type ChildNode,
  type Container,
  type Declaration,
  type Rule,
} from "postcss";

const ROOT = '[data-bb-plugin="scott-workspace"]';
const plugin = fileURLToPath(new URL("..", import.meta.url));
const renderer = join(plugin, "src/renderer/src");

/** yoji's stylesheets and, for styles.css, the line ranges that hold task, list, board, page and overlay rules. */
const SOURCES: { file: string; to?: string; keep?: [number, number][] }[] = [
  {
    file: "styles.css",
    keep: [
      [84, 109], // base
      [147, 148], // icon buttons
      [217, 285], // view header, list rows, toasts
      [344, 345], // the overdue mark
      [357, 368], // round checkboxes
      [373, 555], // task page, popovers, quick add, toggles, toasts
      [702, 978], // board, menus, hover card, multi-select, bulk bar, empty states, peek, tooltips, date picker, projects
      [988, 1001], // project crumbs
      // 1002-1003 and 1013-1014 are yoji's press feedback (scale(.97), a dimmed send): bb-plugins paints nothing on a press.
      [1004, 1012], // transform origins, reduced motion
      [1015, 1015],
      [1026, 1041], // overview
    ],
  },
  { file: "subtasks.css" },
  { file: "TaskPage.css" },
  { file: "layers/QuickAdd.css" },
  // yoji's Settings page is cut; its Tags section is the Tags sheet (layers/Tags.tsx).
  {
    file: "layers/Settings.css",
    to: "layers/Tags.css",
    keep: [
      [2, 3],
      [22, 24],
      [28, 28],
      [45, 47],
      [55, 56],
      [68, 108],
    ],
  },
  // The description's prose: yoji's document typography, without the Docs page chrome (Docs is the next phase).
  {
    file: "Documents.css",
    to: "Prose.css",
    keep: [
      [75, 111],
      [156, 157],
      [270, 273],
    ],
  },
];

/**
 * yoji's palette as bb tokens (BBP-266, look C): yoji's neutral ladder, scrim, shadows and edges, each read from the
 * nearest bb or Monokai token, with bb's accent, hues and UI font. yoji's names stay so its rules read as they did.
 *
 * - Surfaces lift as yoji's do: page < card (recessed solid) < popover and hovered card (raised solid).
 * - Edges are translucent ink (Monokai's soft edge and edge tokens), fills step 4% → 6% → 8% → 14% through bb's layers,
 *   and a modal picker dims the page with Monokai's soft scrim. Under another palette the Monokai-only tokens fall back
 *   to bb's own.
 * - Text keeps bb's ladder: yoji's 34% tertiary text would fail the 4.5:1 floor Monokai's contract sets for text.
 * - Tomorrow and In Progress take the bright yellow (--ansi-11), so they read apart from Today's orange: Monokai's
 *   --attention is the same colour as --warning.
 */
const TOKENS = `
  --ws-sat:env(safe-area-inset-top,0px);--ws-sab:env(safe-area-inset-bottom,0px);
  --dur-instant:100ms;--dur-fast:150ms;--dur-base:200ms;--dur-slow:250ms;--dur-long:600ms;--dur-highlight:1200ms;
  --ease-standard:cubic-bezier(.35,.67,.04,.98);--ease-enter:cubic-bezier(.23,1,.32,1);--ease-exit:cubic-bezier(.4,0,1,1);
  --bg:var(--background);--panel:var(--background);--card:var(--surface-recessed-solid);--card-hover:var(--surface-raised-solid);--popover:var(--surface-raised-solid);
  --text:var(--foreground);--text-2:var(--muted-foreground);--text-3:var(--subtle-foreground);--icon:var(--subtle-foreground);
  --b1:var(--bb-monokai-edge-soft,var(--border));--b2:var(--bb-monokai-edge,var(--border));--b3:var(--input);
  --sec:var(--state-hover);--sec-h:var(--surface-selected);--section:var(--surface-recessed);--tab-h:var(--surface-raised);
  --hl:var(--border-seam);--hover:var(--surface-recessed);--row-hover:var(--surface-recessed);--faint:var(--surface-recessed);--well:var(--surface-recessed);
  --hair:var(--surface-raised);--shine:var(--state-hover);--thumb:var(--state-hover);--dash:var(--state-active);
  --sunken:var(--surface-recessed);--scrim:var(--bb-monokai-scrim-soft,var(--surface-scrim));
  --focus:var(--ring);--sel:var(--surface-raised);
  --focus-ring:inset 0 0 0 1px var(--focus);--focus-ring-round:0 0 0 2px var(--focus);--focus-ring-gap:0 0 0 2px var(--popover),0 0 0 3.5px var(--text-2);
  --sh-overlay:var(--shadow-md);--sh-pop:var(--shadow-xl);--sh-card:var(--shadow-xs);--sh-lift:var(--shadow-lift);--sh-xlift:var(--shadow-lift);--sh-toast:var(--shadow-lg);
  --acc:var(--primary);--acc-soft:var(--surface-selected);--acc-ink:var(--primary);--acc-fill:var(--primary);--on-acc:var(--primary-foreground);
  --red:var(--destructive-text);--orange:var(--warning);--yellow:var(--ansi-11);--green:var(--success);--purple:var(--ansi-5);--blue:var(--ansi-4);
  --on-warn:var(--attention-foreground);--knob:var(--muted-foreground);--knob-sh:none;
  --md-bg:var(--popover);--md-line:var(--border);--md-sh:var(--shadow-lg);--md-text:var(--popover-foreground);--md-dim:var(--muted-foreground);
  --md-task:var(--foreground);--md-done:var(--subtle-foreground);--md-item:var(--foreground);--md-hover:var(--state-hover);
  --sans:var(--font-sans);--mono:var(--font-mono);
  --row-h:40px;--inset:8px;--card-r:var(--radius-lg);`;

/**
 * The page root fills bb's nav panel the way yoji's main card filled its window. yoji's width breakpoints read the
 * page's own width (bb's sidebar and side panel take part of the window). The container is \`.views\`, not the root:
 * a container contains layout, which would pin the fixed overlays in the root's layers to it. Below 600px, where yoji never ran,
 * list rows drop the priority and id columns and the tag chips so titles keep their room.
 */
const PAGE = `${ROOT}.ws-page{position:relative;height:100%;min-height:0;display:flex;flex-direction:column}
${ROOT} .views{flex:1;min-height:0;container:ws/inline-size}
${ROOT} .save-state{display:flex;flex-wrap:wrap;align-items:center;gap:calc(var(--spacing) * 2);margin-top:calc(var(--spacing) * 2);color:var(--red);font-size:var(--text-sm)}
${ROOT} .save-state .save-msg{flex:1 1 16rem;min-width:0}
${ROOT} .tags-sheet{width:560px;max-height:calc(85dvh - 15vh);overflow-y:auto;display:flex;flex-direction:column;gap:calc(var(--spacing) * 4);padding:calc(var(--spacing) * 5)}
${ROOT} .tags-sheet .st-head-acts{display:flex;align-items:center;gap:calc(var(--spacing) * 1);flex:none}
${ROOT} .pj-input{min-width:0;width:12rem;font:inherit;color:var(--text)}
${ROOT} .pjtab.editing{background:var(--sec-h);color:var(--text)}
${ROOT} .pj-more{width:24px;height:24px;flex:none;display:grid;place-items:center;border-radius:var(--radius-md);color:var(--text-3)}
${ROOT} .pj-more:hover{background:var(--sec);color:var(--text)}
${ROOT} .pjtab.pj-new{color:var(--text-3)}`;

/**
 * The selector prefix for NARROW's rules: the page root's class outranks every base rule's root, so a touch size wins
 * over a size set in a sheet that loads after styles.css (QuickAdd.css, subtasks.css, TaskPage.css).
 */
const TOUCH = `${ROOT}.ws-page`;

/** A popover the keyboard opened keeps no entrance (inputMode.ts); after `.pop.modal.ck` so it wins on order. */
const STILL = `${TOUCH} .pop[data-still]{animation:none}`;

/** One line ending in an ellipsis: titles, names and labels at every width (BBP-285). */
const ONE_LINE = "min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";

/**
 * Below 600px, and on touch, where yoji never ran: last in the sheet, so it overrides the rules it narrows. Modals and
 * popovers sit fixed over the viewport, outside the `ws` container, so a viewport query fits them to a phone. Touch gives
 * rows and the controls on them a 44px target (AGENTS.md, Touch targets).
 */
const NARROW = `@media (max-width:640px){
${TOUCH} .pop.modal,${TOUCH} .pop.modal.ck{width:calc(100vw - 16px)}
${TOUCH} .keys-sheet{max-height:calc(85dvh - 16px);overflow-y:auto}
${TOUCH} .keys-sheet .ks-grid{grid-template-columns:1fr}
${TOUCH} .bpop,${TOUCH} .dpop{max-width:calc(100vw - 16px)}
${TOUCH} .st-dialog{width:calc(100% - 16px)}
${TOUCH} .st-ph{flex-wrap:wrap}
}
@container ws (max-width:600px){
${TOUCH} .row>.opt-col{display:none}
${TOUCH} .row{grid-template-columns:16px minmax(0,1fr) auto;column-gap:calc(var(--spacing) * 2.5);padding:0 calc(var(--spacing) * 3)}
${TOUCH} .gh,${TOUCH} .vh{padding:0 calc(var(--spacing) * 2) 0 calc(var(--spacing) * 3)}
${TOUCH} .row .meta .tag{display:none}
/* The header's List and Board give way on a phone; the Display popover picks the same layout. */
${TOUCH} .vh .seg{display:none}
${TOUCH} .bulk{left:calc(var(--spacing) * 2);right:calc(var(--spacing) * 2);bottom:calc(var(--spacing) * 2 + env(safe-area-inset-bottom));transform:none;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:none;animation-name:ws-bulk-in-narrow}
${TOUCH} .bulk button{flex:none}
${TOUCH} .bulk kbd{display:none}
${TOUCH} .bulk .cnt{position:sticky;left:0;z-index:1;align-self:stretch;display:flex;align-items:center;background:var(--popover)}
${TOUCH} .bulk .bx{position:sticky;right:0;z-index:1;background:var(--popover);border-left:1px solid var(--b2);border-radius:0}
${TOUCH} .bulk{padding-inline:0}
${TOUCH} .bulk .cnt{padding-left:calc(var(--spacing) * 3)}
}
@keyframes ws-bulk-in-narrow{from{opacity:0;transform:translateY(10px)}}
/* Touch, and phone-wide windows whatever the pointer: the toast's controls take a finger. */
@media (pointer:coarse),(max-width:640px){
${TOUCH} #toasts{height:60px}
${TOUCH} .toast{min-height:52px}
${TOUCH} .toast-action{height:44px;min-width:44px}
${TOUCH} .toast-dismiss{width:44px;height:44px}
}
@media (pointer:coarse){
${TOUCH} .gh,${TOUCH} .bcol-h{height:auto;min-height:48px}
${TOUCH} .gh .add,${TOUCH} .gh .hide,${TOUCH} .bcol-h .hide,${TOUCH} .bcol-h .add{opacity:1;width:44px;height:44px;margin-left:0}
${TOUCH} .gh .hide{margin-left:auto}
${TOUCH} .bulk button,${TOUCH} .save-state .btn,${TOUCH} .ti-retry{min-height:44px;min-width:44px;justify-content:center}
${TOUCH} .pjtabs{height:auto;min-height:52px}
${TOUCH} .empty-state .btn{min-height:44px;min-width:44px}
${TOUCH} .pjtab,${TOUCH} .pj-more{min-height:44px;min-width:44px;justify-content:center}
${TOUCH} .pj-input{min-height:44px}
${TOUCH} .tags-sheet .btn{min-height:44px;min-width:44px;justify-content:center}
${TOUCH} .st-grip{display:none}
${TOUCH} .st-th,${TOUCH} .st-tr{grid-template-columns:44px minmax(0,1fr) 48px 92px}
${TOUCH} .st-th span:first-child{grid-column:2}
${TOUCH} .st-th span:last-child{grid-column:3}
${TOUCH} .st-dot,${TOUCH} .st-acts .ib{width:44px;height:44px}
${TOUCH} .st-name{min-height:44px;display:flex;align-items:center}
${TOUCH} .st-acts{opacity:1}
${TOUCH} .st-in,${TOUCH} .st-nf .st-in{min-height:44px}
${TOUCH} .st-swatch{width:44px;height:44px}
${TOUCH} .st-pop{grid-template-columns:repeat(6,44px)}
${ROOT},${ROOT}[data-density]{--row-h:44px}
${TOUCH} .vh{height:auto;min-height:60px}
${TOUCH} .vh .btn,${TOUCH} .vh .seg button,${TOUCH} .hchip{min-height:44px;min-width:44px}
${TOUCH} .row .subc{min-height:44px;border-color:transparent}
${TOUCH} .row .pk{width:44px}
${TOUCH} .subck{width:44px;height:44px}
/* No hover on touch: the row's Add subtask shows, at a full-size target, like the group headers' Add. */
${TOUCH} .row .sub-add{opacity:1;width:44px;height:44px}
/* Full-row target; drawn like the task page's add row, without the inline edit box a 44px input would clip. */
${TOUCH} .sub-adding input{min-height:44px;box-shadow:none;background:none}
${TOUCH} .qa .qc,${TOUCH} .qa .btn,${TOUCH} .qa .tog{min-height:44px;min-width:44px}
${TOUCH} .qa .qhead .qx{width:44px;height:44px;margin:0}
${TOUCH} .qa textarea{min-height:44px}
${TOUCH} .qhead{min-height:52px}
${TOUCH} .dprop,${TOUCH} .dpop .linkbtn,${TOUCH} .ctxm .opt,${TOUCH} .dpop .dsel,${TOUCH} .qpicker .opt,${TOUCH} .qpicker-search,${TOUCH} .pgh{min-height:44px}
${TOUCH} .qpicker-reset{min-height:44px;min-width:44px}
${TOUCH} .dprop,${TOUCH} .dpop .tog,${TOUCH} .dpop .seg button{min-height:44px;min-width:44px;justify-content:center}
}
@media (pointer:coarse),(max-width:640px){
/* The task page's controls a finger taps, on a phone however its pointer reports. */
${TOUCH} .tp-head .crumb,${TOUCH} .tp-ib,${TOUCH} .tp-side .tp-prop,${TOUCH} .subtask-plus{min-height:44px;min-width:44px}
${TOUCH} .tp-title{min-height:44px}
${TOUCH} .tp-subhead{min-height:52px}
${TOUCH} .tp-check{width:44px;height:44px}
${TOUCH} .subtasks .chk .subtask-field,${TOUCH} .subtasks .chk.subtask-add{min-height:44px}
/* The add row grows to hold its 44px plus and field instead of a fixed 36px the plus spills out of. */
${TOUCH} .tp-subs .chk.subtask-add{height:auto;padding-block:0}
/* The 44px field keeps its 20px line in the middle, level with the row's plus. */
${TOUCH} .subtasks .chk .subtask-field{padding-block:12px}
}`;

/**
 * Text swapped in yoji's source before parsing: each colour mix read as the bb token for the same role, and each
 * `>*` child selector narrowed to the children it styles (AGENTS.md, Universal-bucket selectors).
 */
const REWRITES: [string | RegExp, string][] = [
  ["#layer>*{", "#layer>[class]{"],
  // The context menu keeps clear of a phone's safe areas (ContextMenu.tsx reads the same insets).
  [
    ".ctxm.tall{max-height:calc(100vh - 16px);",
    ".ctxm.tall{max-height:calc(100vh - 16px - var(--ws-sat) - var(--ws-sab));",
  ],
  // yoji's sheet has four columns; with the calendar and agent keys cut, Workspace's has two.
  [".keys-sheet{width:980px;", ".keys-sheet{width:500px;"],
  [
    ".ks-grid{display:grid;grid-template-columns:repeat(4,1fr);",
    ".ks-grid{display:grid;grid-template-columns:repeat(2,1fr);",
  ],
  // The tick sat half a pixel high; bb's style contract reads any half pixel as a hairline edge.
  [/translateY\(-[.]5px\) rotate/g, "translateY(-1px) rotate"],
  [".toast>*", ".toast>[class^=toast-]"],
  [
    ".docs-prose.tp-notes>*+*",
    ".docs-prose.tp-notes>:is(p,ul,ol,h1,h2,h3,blockquote,pre,hr):not(:first-child)",
  ],
  [
    ".docs-prose>*+*{",
    ".docs-prose>:is(p,ul,ol,h1,h2,h3,h4,h5,h6,blockquote,pre,hr):not(:first-child){",
  ],
  [
    ".docs-prose>:first-child{",
    ".docs-prose>:is(p,ul,ol,h1,h2,h3,h4,h5,h6,blockquote,pre,hr):first-child{",
  ],
  [".docs-prose :is(h1,h2,h3)+*{", ".docs-prose :is(h1,h2,h3)+:is(p,ul,ol,blockquote,pre){"],
  [".docs-prose li>*+*{", ".docs-prose li>:is(p,ul,ol):not(:first-child){"],
  [".docs-prose td>*+*,.docs-prose th>*+*{", ".docs-prose td>p+p,.docs-prose th>p+p{"],
  // yoji's body is unselectable; the description is text to select and edit.
  [
    "overflow-wrap:anywhere;letter-spacing:-.005em}",
    "overflow-wrap:anywhere;letter-spacing:-.005em;user-select:text}",
  ],
  // yoji leaves list markers to the browser; bb's Tailwind preflight removes them.
  [
    ".docs-prose ul,.docs-prose ol{padding-left:22px}",
    ".docs-prose ul,.docs-prose ol{padding-left:22px}.docs-prose ul{list-style:disc}.docs-prose ol{list-style:decimal}",
  ],
  ["color-mix(in oklab,var(--text) 86%,var(--bg))", "var(--text)"],
  // A checklist box is the native one in bb's colour: yoji drew a white tick, unreadable on bb's light primary.
  [
    "appearance:none;display:inline-block;vertical-align:middle;width:15px;height:15px;margin:0;border:1px solid var(--text-3);border-radius:4px;cursor:pointer}",
    "display:inline-block;vertical-align:middle;width:15px;height:15px;margin:0;accent-color:var(--acc-fill);cursor:pointer}",
  ],
  [/\.docs-prose ul\[data-type=taskList\] li>label input:(?:checked|hover)\{[^}]*\}\n?/g, ""],
  ["color-mix(in oklab,currentColor 25%,transparent)", "var(--border)"],
  ["color-mix(in oklab,var(--c) 60%,var(--text-3))", "var(--c)"],
  ["color-mix(in oklab,var(--c) 25%,transparent)", "var(--state-hover)"],
  ["color-mix(in oklab,var(--popover),white 2.5%)", "var(--popover)"],
  ["color-mix(in oklab,var(--popover) 86%,transparent)", "var(--popover)"],
  ["color-mix(in oklab,var(--text) 82%,var(--bg))", "var(--text-2)"],
  ["color-mix(in oklab,var(--text) 18%,transparent)", "var(--border)"],
  ["color-mix(in oklab,var(--text) 17%,var(--panel))", "var(--border)"],
  ["color-mix(in oklab,var(--text-3) 70%,transparent)", "var(--text-3)"],
  ["color-mix(in oklab,var(--qc) 30%,var(--ink))", "var(--qc)"],
  ["color-mix(in oklab,var(--qc) 18%,transparent)", "var(--state-hover)"],
  // A picked row's hover: the hover tint over the picked tint, so hovering lightens it.
  [
    ".row.picked:hover{background:color-mix(in oklab,var(--acc) 12%,transparent)}",
    ".row.picked:hover{background:linear-gradient(var(--state-hover),var(--state-hover)),var(--surface-selected)}",
  ],
  ["color-mix(in oklab,var(--acc) 7%,transparent)", "var(--surface-selected)"],
  ["color-mix(in oklab,var(--acc) 8%,transparent)", "var(--surface-selected)"],
  ["color-mix(in oklab,var(--acc) 9%,var(--popover))", "var(--surface-selected)"],
  ["color-mix(in oklab,var(--acc) 14%,transparent)", "var(--surface-selected)"],
  ["color-mix(in oklab,var(--acc) 30%,var(--b1))", "var(--surface-selected-border)"],
  ["color-mix(in oklab,var(--acc) 45%,transparent)", "var(--surface-selected-border)"],
  ["color-mix(in oklab,var(--acc) 55%,transparent)", "var(--surface-selected-border)"],
  ["color-mix(in oklab,var(--acc) 60%,transparent)", "var(--surface-selected-border)"],
  ["color-mix(in oklab,var(--acc) 70%,transparent)", "var(--surface-selected-border)"],
  // The Tags sheet: colours paint as colours only (as Dot does), a delete button in bb's destructive colours that
  // lightens on hover, and a swatch edge from bb's border.
  [
    '.st-dot::after{content:"";width:10px;height:10px;border-radius:50%;background:var(--c)}',
    '.st-dot::after{content:"";width:10px;height:10px;border-radius:50%;background-color:var(--c)}',
  ],
  [
    ".st-swatch{width:22px;height:22px;border-radius:50%;background:var(--c);",
    ".st-swatch{width:22px;height:22px;border-radius:50%;background-color:var(--c);",
  ],
  ["box-shadow:inset 0 0 0 1px oklch(0% 0 0/.18)", "box-shadow:inset 0 0 0 1px var(--border)"],
  [
    ".st .btn.st-danger{background:var(--red);color:#fff}",
    ".st .btn.st-danger{background:var(--destructive);color:var(--destructive-foreground)}",
  ],
  [
    ".st .btn.st-danger:hover{background:color-mix(in oklab,var(--red) 88%,white)}",
    ".st .btn.st-danger:hover{background:linear-gradient(var(--state-hover),var(--state-hover)),var(--destructive)}",
  ],
  [
    "background:var(--red);box-shadow:var(--focus-ring-gap)",
    "background:var(--destructive);box-shadow:var(--focus-ring-gap)",
  ],
  ["color-mix(in oklab,var(--orange) 70%,transparent)", "var(--orange)"],
  // The header and list edges in bb's spacing unit: the header's right edge matches bb's page header (16px), and the
  // 24px left edge keeps room for the row's select box.
  [
    ".vh{height:52px;flex:none;display:flex;align-items:center;gap:8px;padding:0 14px 0 24px;",
    ".vh{height:52px;flex:none;display:flex;align-items:center;gap:calc(var(--spacing) * 2);padding:0 calc(var(--spacing) * 4) 0 calc(var(--spacing) * 6);",
  ],
  [
    "align-items:center;gap:10px;padding:0 14px 0 24px;background:var(--panel)",
    "align-items:center;gap:calc(var(--spacing) * 2.5);padding:0 calc(var(--spacing) * 4) 0 calc(var(--spacing) * 6);background:var(--panel)",
  ],
  [
    "grid-template-columns:var(--cols);column-gap:12px;align-items:center;padding:0 24px 0 24px;",
    "grid-template-columns:var(--cols);column-gap:calc(var(--spacing) * 3);align-items:center;padding:0 calc(var(--spacing) * 6);",
  ],
  [
    ".pjtabs{height:44px;flex:none;display:flex;align-items:center;gap:2px;padding:0 18px;",
    ".pjtabs{height:44px;flex:none;display:flex;align-items:center;gap:calc(var(--spacing) * 0.5);padding:0 calc(var(--spacing) * 4.5);",
  ],
  ["#fff", "var(--on-acc)"],
  // A row's failed title save (TitleRetry, BBP-250): Retry beside the title, never truncated with it.
  [
    ".btn.icon{",
    "/* A row's failed title save (TitleRetry): Retry in the save-state red, after .btn so it wins; beside the title, never truncated with it. */\n.ti-retry{flex:none;background:none;color:var(--red)}\n.btn.icon{",
  ],
  // A picker opened by touch (Menu.tsx's touch class) gives each option a finger's height.
  [".opt .lab{", "@media (pointer:coarse){.ck.touch .opt{height:44px}}\n.opt .lab{"],
  // Undo waits on earlier saves (BBP-250): a disabled toast action dims and takes no hover.
  [
    ".toast-action:hover{background:var(--ink)}",
    ".toast-action:not(:disabled):hover{background:var(--ink)}\n.toast-action:disabled{opacity:.4;cursor:default}",
  ],
  // Display's footer holds Recently removed on the left and Reset on the right (BBP-250).
  [
    ".dfoot2{display:flex;justify-content:flex-end;",
    ".dfoot2{display:flex;justify-content:space-between;",
  ],
  // Titles and names stay on one line and end in an ellipsis at every width (BBP-285).
  [".col-b{flex:0 0 272px;", ".col-b{flex:0 0 272px;min-width:0;"],
  [".card{background:var(--card);", ".card{min-width:0;background:var(--card);"],
  [".card-title{display:flex;", ".card-title{min-width:0;display:flex;"],
  [
    ".card-title>span{cursor:text}",
    ".card-title>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:text}",
  ],
  [".pjtab{height:28px;", ".pjtab{max-width:15rem;height:28px;"],
  [".dlay{display:flex;", ".dlay{min-width:0;display:flex;"],
  [".dlay .nm{font-size:12.5px;", `.dlay .nm{max-width:100%;${ONE_LINE};font-size:12.5px;`],
  [".dlay .hint{font-size:11px;", `.dlay .hint{max-width:100%;${ONE_LINE};font-size:11px;`],
  [".col-h .n{", `.col-h .nm{${ONE_LINE}}\n.col-h .n{`],
  // A flex box can't end its text in an ellipsis, so the chip's icon and label sit inline.
  [
    ".qa .qc-content{display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    `.qa .qc-content{display:block;${ONE_LINE}}`,
  ],
  [
    ".qa .qc-content>svg,.qa .qc-content>.dot{flex-shrink:0}",
    ".qa .qc-content>svg,.qa .qc-content>.dot{display:inline-block;vertical-align:middle;margin:-2px 6px 0 0}",
  ],
  // At rest the task page title is one line fading at the edge (a textarea draws no ellipsis in WebKit); editing shows it all.
  [
    ".tp-title{width:100%;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-.025em;overflow:hidden;cursor:text}",
    ".tp-title{width:100%;font-size:24px;font-weight:600;line-height:1.3;letter-spacing:-.025em;overflow:hidden;cursor:text}\n.tp-title:not(:focus){white-space:nowrap;mask-image:linear-gradient(to left,transparent,currentColor 32px)}",
  ],
  // The project header is clickable like a row, so it lightens on hover like one, over its sticky panel fill.
  [
    ".pgh .n{",
    ".pgh:hover{background:linear-gradient(var(--row-hover),var(--row-hover)),var(--panel)}\n.pgh .n{",
  ],
  // Keyboard-opened popovers skip their entrance by length, not by removing it, so the entrance still starts and
  // inputMode.ts can mark the popover still (STILL) before a click could replay it.
  // No reveal fill on the row a quick add created (a688).
  [".row.flash{animation:flash var(--dur-highlight) var(--ease-enter)}", ""],
  ["@keyframes flash{0%,30%{background:var(--flash)}100%{background:transparent}}", ""],
  [
    ":root[data-input=key] .pop{animation:none}",
    ":root[data-input=key] .pop{animation-duration:0s}",
  ],
  [
    /(\.pjtab\{[^}]*\})/,
    "$1\n/* A long project name ends in an ellipsis; the tab never wraps or runs off the strip. */\n.pjtab .pjname{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  ],
  [
    ".pgh .n{",
    ".pgh .pgname{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.pgh .chev,.pgh svg{flex:none}\n.pgh .n{",
  ],
  [
    ".subtask-text{flex:0 1 auto;margin-right:auto;min-width:0;overflow-wrap:anywhere;cursor:text}",
    ".subtask-text{flex:0 1 auto;margin-right:auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:text}",
  ],
];

/** Selectors for features Workspace cuts (calendar blocks, the sidebar, agents, the inbox, yoji's window chrome). */
const CUT =
  /\.(?:blk|adc|ni|ni-row|side|side-\w+|panel|win|mac|os-\w+|pointer|ctxm\.acct|ag-[\w-]+|cap-[\w-]+|ibx-[\w-]+|ya-[\w-]+|tabs-[\w-]+|lbx|view-\w+|quickwin|mdrop|md-[\w-]+|fr|fr-[\w-]+|cl|cl-[\w-]+|setup[\w-]*|set-[\w-]+|settings)(?![\w-])|^(?:html|body|:root)\b|\[data-(?:input|theme)|::-webkit-scrollbar|::selection|^\*$/;

/**
 * yoji classes bb's style contract reads as Tailwind utilities (col-*, row-*, ring), renamed here and in the views.
 * Rename in both places together.
 */
const RENAMES: Record<string, string> = {
  "col-b": "bcol",
  "col-h": "bcol-h",
  "col-cards": "bcol-cards",
  "col-empty": "bcol-empty",
  "col-hidden": "bcol-hidden",
  "row-empty": "list-empty",
  ring: "sring",
  "ring-track": "sring-track",
  "ring-arc": "sring-arc",
};

/** Selectors that become the page root itself. */
const AS_ROOT = new Set(["body"]);

/** bb's radius tokens for yoji's pixel radii; round shapes and pills keep theirs. */
function radius(px: number): string | null {
  if (px <= 3) return "var(--radius-xs)";
  if (px <= 6) return "var(--radius-md)";
  if (px <= 12) return "var(--radius-lg)";
  if (px <= 16) return "var(--radius-2xl)";
  return null;
}

/** Splits a selector list or `:is()` body at its top-level commas. */
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (ch === "," && depth === 0) {
      out.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(s.slice(start).trim());
  return out.filter(Boolean);
}

/** Expands each `:is(a,b)` and `:where(a,b)` into separate selectors, so no rule ends in a pseudo-class list. */
function expand(selector: string): string[] {
  const m = /:(?:is|where)\(/.exec(selector);
  if (!m) return [selector];
  let depth = 1;
  let end = m.index + m[0].length;
  for (; end < selector.length && depth; end++) {
    if (selector[end] === "(") depth++;
    else if (selector[end] === ")") depth--;
  }
  const inner = selector.slice(m.index + m[0].length, end - 1);
  const before = selector.slice(0, m.index);
  const after = selector.slice(end);
  // `:where(:root:not(.pointer)) x` is yoji's "the keyboard moved focus" gate on focus rings (keyboard.ts input mode).
  if (inner.startsWith(":root")) return expand(after.trimStart()).map((s) => `${KEY_FOCUS} ${s}`);
  return splitTop(inner).flatMap((alt) => expand(`${before}${alt}${after}`));
}

/** True when the selector's rightmost compound names a class, id, tag or attribute (AGENTS.md, Universal-bucket selectors). */
function anchored(selector: string): boolean {
  const last = selector.split(/\s*[\s>+~]\s*/).at(-1) ?? "";
  const bare = last.replace(/::?[\w-]+(\([^)]*\))?/g, "");
  return /^[a-z]|[.#[]/i.test(bare);
}

/**
 * yoji gates focus rings and keyboard-opened popover motion on its input mode, marked on <html>. Workspace marks the
 * page root instead (inputMode.ts): `data-pointer` from a click until a key moves focus, and
 * `data-input` naming the last input. `.ws-page` names the page root alone; nested roots carry the plugin attribute too.
 * The ring's gate sits in :where() so a ring weighs what yoji's did and a control's own focus rule still wins.
 */
const KEY_FOCUS = "\u0000key-focus";
const PAGE_ROOT = `${ROOT}.ws-page`;

function scopeSelector(selector: string): string[] {
  const renamed = selector.replace(/\.([\w-]+)/g, (m, name: string) =>
    RENAMES[name] ? `.${RENAMES[name]}` : m,
  );
  return expand(renamed).flatMap((s) => {
    if (AS_ROOT.has(s)) return [ROOT];
    if (s.startsWith(`${KEY_FOCUS} `))
      return [`${ROOT}:where(.ws-page:not([data-pointer])) ${s.slice(KEY_FOCUS.length + 1)}`];
    if (s.startsWith(":root[data-input=key] "))
      return [`${PAGE_ROOT}[data-input=key] ${s.slice(":root[data-input=key] ".length)}`];
    // yoji's density switch sat on <body>; the page root carries it here.
    if (s.startsWith("body[data-density")) return [ROOT + s.slice(4)];
    if (CUT.test(s)) return [];
    if (s === ":focus" || s === ":focus-visible")
      return ["button", "a", "input", "textarea", "[tabindex]", "[contenteditable]"].map(
        (t) => `${ROOT} ${t}${s}`,
      );
    return [`${ROOT} ${s}`];
  });
}

const problems: string[] = [];
const keyframes = new Set<string>();

function transform(container: Container, source: string): void {
  container.each((node: ChildNode) => {
    if (node.type === "atrule") {
      if (node.name === "keyframes") {
        keyframes.add(node.params);
        node.params = `ws-${node.params}`;
        return;
      }
      transform(node, source);
      if (!node.nodes?.length) node.remove();
      return;
    }
    if (node.type !== "rule") return;
    const rule = node as Rule;
    const selectors = splitTop(rule.selector).flatMap(scopeSelector);
    if (!selectors.length) return void rule.remove();
    for (const s of selectors)
      if (!anchored(s)) problems.push(`${source}: universal-bucket selector ${s}`);
    rule.selector = selectors.join(",");
    // A radius at least half the rule's height is a pill (yoji's 11px on a 22px chip): bb's largest step keeps it one.
    const height = rule.nodes.find(
      (n): n is Declaration =>
        n.type === "decl" && n.prop === "height" && /^\d+(?:\.\d+)?px$/.test(n.value),
    );
    const pill = (n: number) => height !== undefined && n * 2 >= parseFloat(height.value);
    rule.walkDecls((d: Declaration) => {
      const r = /^border(?:-(?:top|bottom)-(?:left|right))?-radius$/.test(d.prop)
        ? d.value.replace(/(?<![\w.-])(\d+(?:\.\d+)?)px\b/g, (px, n: string) =>
            pill(Number(n)) ? "var(--radius-2xl)" : (radius(Number(n)) ?? px),
          )
        : d.value;
      d.value = r;
      if (d.prop === "color-scheme") d.remove();
    });
  });
}

/** yoji's window-width breakpoints, read against the page's width instead. */
function widthQueries(root: Container): void {
  root.walkAtRules("media", (at) => {
    if (at.params.replace(/\s+/g, "").startsWith("(max-width:")) {
      at.name = "container";
      at.params = `ws ${at.params}`;
    }
  });
}

/**
 * Properties a hover paints or moves. A rule that only reveals (opacity, visibility) stays, so touch keeps its
 * controls.
 */
const PAINT =
  /^(?:background(?:-color|-image)?|color|box-shadow|border(?:-[a-z]+)*-color|outline-color|filter|text-decoration(?:-color)?|transform|scale)$/;

/**
 * Hover paint waits for a hovering pointer: a phone's tap leaves :hover on the control it hit (and Chrome applies it
 * during the press), which would paint a fill under the finger. Keyboard focus styles are separate rules and stay.
 */
function hoverOnly(root: Container): void {
  root.walkRules((rule) => {
    if (!rule.selector.includes(":hover")) return;
    if (!rule.some((n) => n.type === "decl" && PAINT.test(n.prop))) return;
    for (let p = rule.parent; p && p.type !== "root"; p = p.parent)
      if (p.type === "atrule" && (p as AtRule).params.replace(/\s+/g, "") === "(hover:hover)")
        return;
    const selectors = splitTop(rule.selector);
    const hover = selectors.filter((sel) => sel.includes(":hover"));
    const rest = selectors.filter((sel) => !sel.includes(":hover"));
    const gated = rule.clone({ selector: hover.join(",") });
    const media = new AtRule({ name: "media", params: "(hover:hover)" });
    media.append(gated);
    if (rest.length) {
      rule.selector = rest.join(",");
      rule.after(media);
    } else rule.replaceWith(media);
  });
}

function renameAnimations(root: Container): void {
  root.walkDecls(/^animation(?:-name)?$/, (d) => {
    d.value = d.value.replace(/[\w-]+/g, (w) => (keyframes.has(w) ? `ws-${w}` : w));
  });
}

/** The licence header, naming the yoji file `file` (an output name) was generated from. */
function header(file: string): string {
  const from = SOURCES.find((s) => (s.to ?? s.file) === file)?.file ?? file;
  return `/*\n * Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/${from}.\n * Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.\n * Changed for bb; PORTING.md says how. Generated by scripts/port-css.ts: edit the tables there, not this file.\n */\n`;
}

const RAW =
  /(?<![\w&$/-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|color-mix)\(/g;

function port(yoji: string): Map<string, string> {
  const out = new Map<string, string>();
  const unused = new Set(REWRITES.map(([from]) => from));
  for (const { file, to, keep } of SOURCES) {
    const lines = readFileSync(join(yoji, "src/renderer/src", file), "utf8").split("\n");
    const name = to ?? file;
    let text = keep
      ? keep.map(([a, b]) => lines.slice(a - 1, b).join("\n")).join("\n")
      : lines.join("\n");
    for (const [from, to] of REWRITES) {
      const next = typeof from === "string" ? text.split(from).join(to) : text.replace(from, to);
      if (next !== text) unused.delete(from);
      text = next;
    }
    const root = parse(text);
    transform(root, file);
    out.set(name, root.toString());
  }
  for (const [file, css] of out) {
    const root = parse(css);
    renameAnimations(root);
    widthQueries(root);
    let body = root.toString().replace(/\n{3,}/g, "\n\n");
    if (file === "styles.css") body = `${ROOT}{${TOKENS}\n}\n${PAGE}\n${body}\n${STILL}\n${NARROW}`;
    const gated = parse(body);
    hoverOnly(gated);
    body = gated.toString();
    for (const m of body.matchAll(RAW)) problems.push(`${file}: raw colour ${m[0]}`);
    out.set(file, header(file) + body.trim() + "\n");
  }
  for (const from of unused) problems.push(`replacement not found in yoji: ${from}`);
  return out;
}

/** Every word in the plugin's .ts and .tsx files, tests aside: a class no shipped file mentions can match nothing. */
const sources = (dir = join(plugin, "src")): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
      : /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)
        ? [join(dir, e.name)]
        : [],
  );

function sourceWords(): Set<string> {
  const words = new Set<string>();
  for (const f of sources())
    for (const m of readFileSync(f, "utf8").matchAll(/[a-zA-Z][\w-]*/g)) words.add(m[0]);
  return words;
}

/** Drops selectors naming a class no view uses (the rest of a cut feature), and empty rules after that. */
function dropUnused(css: Map<string, string>): string[] {
  const words = sourceWords();
  const dropped = new Set<string>();
  for (const [file, text] of css) {
    const root = parse(text);
    root.walkRules((rule) => {
      if (rule.parent?.type === "atrule" && (rule.parent as { name?: string }).name === "keyframes")
        return;
      const keep = splitTop(rule.selector).filter((sel) => {
        const gone = [...sel.matchAll(/\.([a-zA-Z][\w-]*)/g)]
          .map((m) => m[1]!)
          .filter((c) => !words.has(c));
        for (const c of gone) dropped.add(c);
        return !gone.length;
      });
      if (keep.length) rule.selector = keep.join(",");
      else rule.remove();
    });
    root.walkAtRules((at) => {
      if (!at.nodes?.length) at.remove();
    });
    css.set(file, root.toString());
  }
  return [...dropped].sort();
}

/**
 * The other direction: classes a view names in a `className` or `class` string literal that no rule styles. Most are
 * hooks for script or tests; a name here that should be styled is a rule port-css dropped or never kept.
 */
function unstyled(css: Map<string, string>): string[] {
  const styled = new Set<string>();
  for (const text of css.values())
    for (const m of text.matchAll(/\.([a-zA-Z][\w-]*)/g)) styled.add(m[1]!);
  const used = new Set<string>();
  for (const f of sources().filter((f) => f.endsWith(".tsx")))
    for (const m of readFileSync(f, "utf8").matchAll(
      /\b(?:className|class)[=:]\s*["'`]([^"'`$]*)["'`]/g,
    ))
      for (const c of m[1]!.split(/\s+/)) if (c) used.add(c);
  return [...used].filter((c) => !styled.has(c)).sort();
}

if (import.meta.main) {
  const yoji = process.argv[2];
  if (!yoji) throw new Error("usage: bun scripts/port-css.ts <yoji checkout>");
  const css = port(yoji);
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  const dropped = dropUnused(css);
  const written: string[] = [];
  for (const [file, text] of css) {
    const to = join(renderer, file);
    writeFileSync(to, text);
    written.push(to);
    console.log(`wrote ${relative(plugin, to)} (${text.length} bytes)`);
  }
  // The repo pins its formatter; a worktree without node_modules uses the main checkout's.
  const oxfmt = [
    join(plugin, "../../node_modules/.bin/oxfmt"),
    join(process.env.HOME ?? "", "git/bb-plugins/node_modules/.bin/oxfmt"),
  ].find(existsSync);
  if (!oxfmt) throw new Error("pinned oxfmt not found: run bun install at the repo root");
  execFileSync(oxfmt, written, { stdio: "inherit" });
  if (dropped.length) console.log(`dropped rules for classes no view uses: ${dropped.join(" ")}`);
  const bare = unstyled(css);
  if (bare.length) console.log(`classes the views name that no rule styles: ${bare.join(" ")}`);
}
