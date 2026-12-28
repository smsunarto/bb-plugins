/**
 * bb 0.52.0's toast (AppToastContent inside Sonner's wrappers), reduced by hand
 * from the running app's outerHTML: containers keep their nesting and class
 * strings; Sonner's state, SVG paths and button classes are dropped, and
 * `data-card` marks the card for tests. toast-row.test.ts checks the
 * containers against the installed bb.
 */
export interface BbToast {
  title: string;
  icon?: "Info" | "AlertCircle" | "Loading";
  description?: string;
  actions?: string[];
  /** bb adds this after a title or description it measures as cut. */
  showMore?: boolean;
}

export function bbToast({ title, icon = "Info", description, actions = [], showMore }: BbToast) {
  const more = showMore ? `<button type="button">Show more</button>` : "";
  const details =
    description || actions.length > 0
      ? `<div class="mt-0.5 flex min-w-0 flex-col items-start gap-2 text-xs leading-5 text-muted-foreground">${
          description
            ? `<div class="min-w-0 w-full"><div data-testid="app-toast-description">${description}</div></div>`
            : ""
        }${
          actions.length > 0
            ? `<div class="flex flex-wrap gap-2">${actions
                .map((label) => `<button type="button">${label}</button>`)
                .join("")}</div>`
            : ""
        }</div>`
      : "";
  return `<li tabindex="0" class="bb-app-toast" data-sonner-toast><div data-content><div data-title><div data-card class="w-[var(--width,356px)] max-w-[calc(100vw-32px)] shrink-0 rounded-md border border-border bg-popover px-4 py-3 text-popover-foreground shadow-sm max-[600px]:w-[calc(100vw-32px)]"><div class="flex min-w-0 items-start gap-3"><div class="mt-0.5 flex size-4 shrink-0 items-center justify-center text-foreground"><svg width="16" height="16" data-icon="${icon}"></svg></div><div class="min-w-0 flex-1"><div class="flex min-w-0 items-center gap-2"><div class="min-w-0 w-full"><div data-testid="app-toast-title">${title}</div>${more}</div></div>${details}</div><button type="button" aria-label="Dismiss notification"><svg width="14" height="14" data-icon="X"></svg></button></div></div></div></div></li>`;
}

/** The bb utilities those containers and buttons take their layout from. */
export const BB_TOAST_CSS = `
  :root { --spacing: 0.25rem; }
  *, ::before, ::after { box-sizing: border-box; }
  body, ol, li { margin: 0; padding: 0; }
  button { font: inherit; padding: 0; border: 0; display: inline-flex; align-items: center; justify-content: center; white-space: nowrap; flex-shrink: 0; }
  svg { display: block; }
  [data-card] { border: 1px solid; }
  .flex { display: flex; } .flex-col { flex-direction: column; } .flex-wrap { flex-wrap: wrap; }
  .flex-1 { flex: 1; } .shrink-0 { flex-shrink: 0; } .min-w-0 { min-width: 0; } .w-full { width: 100%; }
  .size-4 { width: 16px; height: 16px; } .items-start { align-items: flex-start; } .items-center { align-items: center; }
  .gap-2 { gap: 8px; } .gap-3 { gap: 12px; } .mt-0\\.5 { margin-top: 2px; }
`;
