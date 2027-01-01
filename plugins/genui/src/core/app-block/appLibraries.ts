/** The same declaration is read by check_ui, the previewer and the finished fence. */
export const APP_LIBRARIES = ["chart", "konva", "three"] as const;
export type AppLibrary = (typeof APP_LIBRARIES)[number];

export type LibraryRequest =
  | { readonly ok: true; readonly names: readonly AppLibrary[] }
  | { readonly ok: false; readonly error: string };

export function appLibraries(html: string): LibraryRequest {
  const header = /<!--\s*genui\s*:/i.exec(html);
  if (!header) return { ok: true, names: [] };
  const declaration = /^\s*(?:<!doctype\s+html>\s*)?<!--\s*genui\s*:\s*([\w,\s.-]*?)\s*-->/i.exec(
    html,
  );
  if (!declaration || /<!--\s*genui\s*:/i.test(html.slice(declaration[0].length))) {
    return {
      ok: false,
      error:
        "Use one library declaration at the start of the app, e.g. <!-- genui: chart, three -->",
    };
  }
  const names = new Set<AppLibrary>();
  for (const token of declaration[1].split(",")) {
    const name = APP_LIBRARIES.find((item) => item === token.trim().toLowerCase());
    if (!name) {
      return {
        ok: false,
        error: `Unknown app library "${token.trim().slice(0, 60)}". Choose from ${APP_LIBRARIES.join(", ")}.`,
      };
    }
    names.add(name);
  }
  return { ok: true, names: [...names] };
}
