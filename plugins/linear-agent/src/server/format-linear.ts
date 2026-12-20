// Match a closing fence only against its own delimiter and minimum length.
function fence(line: string, open: string): string {
  const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return open;
  const marker = match[1]!;
  if (!open) return marker;
  return marker.startsWith(open) && !match[2]!.trim() ? "" : open;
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

function inline(text: string, url?: string | null) {
  return text
    .replace(/\[([^\]\n]+)\]\(file:\/\/[^)\n]*\)/gi, "`$1`")
    .replace(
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
  let open = "",
    hidden = false,
    title = "",
    summary = "";
  const lines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const before = open;
    open = fence(line, open);
    if (!before) {
      if (/^\s*::(?:source-control(?:-landed)?|browser-preview)(?:\{.*\})?\s*$/.test(line))
        continue;
      hidden = !!open && /^(ui|app)(?:\s|$)/i.test(line.trimStart().slice(open.length).trim());
    }
    if (hidden) {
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
  let open = "",
    offset = 0,
    start = 0;
  for (const line of prefix.split("\n")) {
    if (!open) start = offset;
    open = fence(line, open);
    offset += line.length + 1;
  }
  if (open) {
    const budget = max - open.length - 3;
    if (budget < start + open.length) prefix = prefix.slice(0, start);
    else return prefix.slice(0, budget).trimEnd() + "\n" + open + "\n…";
  }
  return prefix.trimEnd() + "…";
}
