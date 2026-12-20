interface Fence {
  marker: string;
  quote: string;
  hidden: boolean;
}

/** A shorter delimiter or a marker inside a deeper quote is code. */
function fence(line: string, open: Fence | null): Fence | null {
  const match = /^((?:[ \t]*>[ \t]?)*)(?:[ \t]*)(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return open;
  const [, quote = "", marker = "", info = ""] = match;
  if (!open) return { marker, quote, hidden: /^(ui|app)(?:\s|$)/i.test(info.trim()) };
  const sameDepth = quote.replace(/\s/g, "") === open.quote.replace(/\s/g, "");
  return sameDepth && marker.startsWith(open.marker) && !info.trim() ? null : open;
}

export function shortPath(path: string, root?: string) {
  if (!path.startsWith("/")) return path.replace(/^\$BB_THREAD_STORAGE\//, "");
  const prefix = root?.replace(/\/+$/, "");
  if (prefix && path === prefix) return ".";
  if (prefix && path.startsWith(prefix + "/")) return path.slice(prefix.length + 1);
  const local = path.replace(/^\/(?:home|Users)\/[^/]+\/?/, "");
  if (prefix) return local.split("/").filter(Boolean).slice(-3).join("/") || ".";
  const repo = /^(?:\.bb-machines\/.*?\/worktrees\/[^/]+|git)\/[^/]+\/(.+)$/.exec(local);
  return repo?.[1] || local.split("/").filter(Boolean).slice(-3).join("/") || ".";
}

/** Consume a link destination, including escaped and nested parentheses. */
function destinationEnd(text: string, start: number) {
  let depth = 1;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") break;
    if (ch === "\\") i++;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return -1;
}

function inline(text: string, url?: string | null) {
  const links = /\[([^\]\n]+)\]\((file|https?):\/\//gi;
  let result = "",
    cursor = 0;
  for (let match = links.exec(text); match; match = links.exec(text)) {
    const end = destinationEnd(text, links.lastIndex);
    if (end < 0) continue;
    const label = references(match[1]!, url);
    result += references(text.slice(cursor, match.index), url);
    result +=
      match[2]!.toLowerCase() === "file"
        ? "`" + label + "`"
        : "[" + label + "]" + text.slice(match.index + match[1]!.length + 2, end + 1);
    cursor = links.lastIndex = end + 1;
  }
  return result + references(text.slice(cursor), url);
}

function references(text: string, url?: string | null) {
  return text.replace(
    /https?:\/\/[^\s<>]+|(?:file:\/\/)?\/(?:home|Users)\/[^\s`"'<>),\]]+|\$BB_THREAD_STORAGE\/|@thread:(thr_[\w-]+)(?:#msg=\d+)?/g,
    (token, id?: string) => {
      if (id) return url?.endsWith("/threads/" + id) ? `[${id}](${url})` : "`" + id + "`";
      if (token.startsWith("http")) return token;
      if (token.startsWith("$")) return "";
      return shortPath(token.replace(/^file:\/\//, ""));
    },
  );
}

/** Input has already passed through redact. Keep ordinary examples verbatim except local references. */
export function formatLinear(text: string, url?: string | null): string {
  let open: Fence | null = null;
  let title = "",
    summary = "";
  const lines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const before = open;
    open = fence(line, open);
    if (!before) {
      if (/^\s*::(?:source-control(?:-landed)?|browser-preview)(?:\{.*\})?\s*$/.test(line))
        continue;
    }
    if ((before ?? open)?.hidden) {
      summary ||=
        /\bHandoff\(\s*"([^"]+)/.exec(line)?.[1] ?? /\bHandoff\(\s*'([^']+)/.exec(line)?.[1] ?? "";
      title ||= /\bCard\(\s*["']([^"']+)/.exec(line)?.[1] ?? "";
    } else lines.push(line);
  }
  const body = lines
    .join("\n")
    .replace(/\n(?:[ \t]*\n){2,}/g, "\n\n")
    .trim();
  return inline(body || (summary || title).slice(0, 300), url).trim();
}

export function truncateMarkdown(text: string, max: number) {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  let prefix = text.slice(0, max - 1).trimEnd();
  const threshold = Math.floor(prefix.length * 0.8);
  const newline = prefix.lastIndexOf("\n");
  const space = prefix.lastIndexOf(" ");
  if (newline >= threshold) prefix = prefix.slice(0, newline);
  else if (space >= threshold && !/\s/.test(text[max - 1]!)) prefix = prefix.slice(0, space);
  return finishCut(prefix.trimEnd(), max);
}

/** Treat a closing line at the cut as part of the suffix. Otherwise the
 * ellipsis would turn that delimiter back into a line of code. */
function finishCut(prefix: string, max: number) {
  let open: Fence | null = null;
  let offset = 0,
    start = 0;
  for (const line of prefix.split("\n")) {
    const before: Fence | null = open;
    if (!before) start = offset;
    open = fence(line, before);
    offset += line.length + 1;
    if (before && !open && offset > prefix.length) {
      prefix = prefix.slice(0, offset - line.length - 1).trimEnd();
      open = before;
    }
  }
  if (!open) return prefix + "…";
  const close = open.quote + open.marker;
  const budget = max - close.length - 3;
  if (budget < start + close.length) {
    const earlier = prefix.slice(0, start).trimEnd();
    return earlier ? earlier + "\n…" : "…";
  }
  return prefix.slice(0, budget).trimEnd() + "\n" + close + "\n…";
}
