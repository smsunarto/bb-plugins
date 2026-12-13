import { normalizeUntrustedText } from "./mention-context";

export function parsePluginQuery(query: string) {
  const term = normalizeUntrustedText(query).toLowerCase();
  const browse = term === "plugin";
  return { browse, term: browse ? "" : term };
}
