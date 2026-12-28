/**
 * bb 0.52.0's toast (AppToastContent inside Sonner's wrappers), reduced by hand
 * from the running app to its nesting, the hooks scripts and themes select, and
 * its layout classes. It lives outside every plugin root, because the plugin
 * builder emits CSS for any Tailwind class it finds under one.
 */
export interface BbToast {
  title: unknown;
  icon?: string;
  description?: string;
  /** The buttons under the text; bb draws at most two. */
  actions?: string[];
  /** bb adds "Show more" after a title it measures as cut. */
  showMore?: boolean;
}

type CreateElement<Node> = (tag: string, props: object, ...children: any[]) => Node;

/** Draws the toast with React's `createElement`, passed in as `h`. */
export function bbToast<Node>(h: CreateElement<Node>, toast: BbToast): Node {
  const { title, icon = "Info", description, actions = [], showMore } = toast;
  const div = (className: string, ...children: unknown[]) => h("div", { className }, ...children);
  const svg = (name: string, size: number) =>
    h("svg", { "data-icon": name, width: size, height: size });
  const text = (testId: string, content: unknown) => h("div", { "data-testid": testId }, content);
  const details = div(
    "mt-0.5 flex min-w-0 flex-col items-start gap-2",
    description ? div("min-w-0 w-full", text("app-toast-description", description)) : null,
    div("flex flex-wrap gap-2", ...actions.map((label) => h("button", {}, label))),
  );
  const content = div(
    "min-w-0 flex-1",
    div(
      "flex min-w-0 items-center gap-2",
      div(
        "min-w-0 w-full",
        text("app-toast-title", title),
        showMore ? h("button", {}, "Show more") : null,
      ),
    ),
    description || actions.length > 0 ? details : null,
  );
  const row = div(
    "flex min-w-0 items-start gap-3",
    div("mt-0.5 flex size-4 shrink-0", svg(icon, 16)),
    content,
    h("button", { "aria-label": "Dismiss notification" }, svg("X", 14)),
  );
  return h(
    "li",
    { className: "bb-app-toast", "data-sonner-toast": "" },
    h("div", { "data-content": "" }, h("div", { "data-title": "" }, div("card", row))),
  );
}

/** What those classes and Sonner's own sheet do, for a page without bb's CSS. */
export const BB_TOAST_CSS = `
  :root { --spacing: 0.25rem; }
  *, ::before, ::after { box-sizing: border-box; }
  body, ol, li { margin: 0; padding: 0; list-style: none; }
  svg { display: block; }
  button { display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; border: 0; padding: 0; font: inherit; white-space: nowrap; }
  [data-sonner-toaster] { position: fixed; }
  .card { border: 1px solid; }
  .flex { display: flex; } .flex-col { flex-direction: column; } .flex-wrap { flex-wrap: wrap; }
  .flex-1 { flex: 1; } .shrink-0 { flex-shrink: 0; } .min-w-0 { min-width: 0; } .w-full { width: 100%; }
  .size-4 { width: 16px; height: 16px; } .mt-0\\.5 { margin-top: 2px; }
  .items-start { align-items: flex-start; } .items-center { align-items: center; }
  .gap-2 { gap: 8px; } .gap-3 { gap: 12px; }
`;
