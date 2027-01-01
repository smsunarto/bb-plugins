/**
 * Removes one MCP server from an agent's settings file by cutting only that entry's text, so
 * comments, key order and every other value stay byte for byte. Throws `SettingsEditError` when
 * the entry is not where the format keeps it, or when the cut would change anything else.
 */

/** Where a scanned server is defined; the first five are the gateway's own names. */
export type SettingsSource =
  | "claude-user"
  | "mcp-json"
  | "codex-config"
  | "opencode"
  | "gemini"
  | "cursor";

export class SettingsEditError extends Error {}

const byHand = (name: string) =>
  new SettingsEditError(`${name} is written in a form bb can't edit safely. Remove it by hand.`);

/** Past whitespace and `//` or block comments. */
function skipSpace(text: string, from: number): number {
  let at = from;
  for (;;) {
    while (at < text.length && /\s/.test(text[at]!)) at++;
    if (text.startsWith("//", at)) {
      const end = text.indexOf("\n", at);
      at = end < 0 ? text.length : end + 1;
    } else if (text.startsWith("/*", at)) {
      const end = text.indexOf("*/", at + 2);
      at = end < 0 ? text.length : end + 2;
    } else return at;
  }
}

function stringEnd(text: string, start: number): number {
  for (let at = start + 1; at < text.length; at++) {
    if (text[at] === "\\") at++;
    else if (text[at] === '"') return at + 1;
  }
  throw new SettingsEditError("The file ends inside a string.");
}

function valueEnd(text: string, start: number): number {
  const first = text[start];
  if (first === '"') return stringEnd(text, start);
  if (first !== "{" && first !== "[") {
    let at = start;
    while (at < text.length && !/[\s,}\]/]/.test(text[at]!)) at++;
    return at;
  }
  let depth = 0;
  for (let at = start; at < text.length;) {
    const next = skipSpace(text, at);
    if (next !== at) {
      at = next;
      continue;
    }
    const char = text[at]!;
    if (char === '"') {
      at = stringEnd(text, at);
      continue;
    }
    if (char === "{" || char === "[") depth++;
    if (char === "}" || char === "]") depth--;
    at++;
    if (depth === 0) return at;
  }
  throw new SettingsEditError("The file ends inside an object.");
}

type Property = { key: string; start: number; valueStart: number; end: number };

function properties(text: string, objectStart: number): Property[] {
  const found: Property[] = [];
  let at = skipSpace(text, objectStart + 1);
  while (at < text.length && text[at] !== "}") {
    if (text[at] !== '"') throw new SettingsEditError("The file is not valid JSON.");
    const keyEnd = stringEnd(text, at);
    const colon = skipSpace(text, keyEnd);
    if (text[colon] !== ":") throw new SettingsEditError("The file is not valid JSON.");
    const valueStart = skipSpace(text, colon + 1);
    const end = valueEnd(text, valueStart);
    found.push({ key: JSON.parse(text.slice(at, keyEnd)) as string, start: at, valueStart, end });
    at = skipSpace(text, end);
    if (text[at] === ",") at = skipSpace(text, at + 1);
  }
  return found;
}

/** `text` without the property at `path`, or null when it is not there. */
function cutProperty(text: string, path: readonly string[]): string | null {
  let object = skipSpace(text, text.startsWith("\uFEFF") ? 1 : 0);
  for (const [depth, key] of path.entries()) {
    if (text[object] !== "{") return null;
    const all = properties(text, object);
    const index = all.findIndex((property) => property.key === key);
    const property = all[index];
    if (property === undefined) return null;
    if (depth < path.length - 1) {
      object = property.valueStart;
      continue;
    }
    // A later entry leaves with the comma before it, the first one with the comma after it.
    const previous = all[index - 1];
    if (previous !== undefined) return text.slice(0, previous.end) + text.slice(property.end);
    const next = all[index + 1];
    if (next !== undefined) return text.slice(0, property.start) + text.slice(next.start);
    const comma = skipSpace(text, property.end);
    const end = text[comma] === "," ? comma + 1 : property.end;
    return text.slice(0, object + 1) + text.slice(end).replace(/^\s*(?=\})/, "");
  }
  return null;
}

function dropKey(value: unknown, path: readonly string[]): unknown {
  const [key, ...rest] = path;
  if (typeof value !== "object" || value === null || key === undefined) return value;
  const copy = { ...(value as Record<string, unknown>) };
  if (rest.length === 0) delete copy[key];
  else copy[key] = dropKey(copy[key], rest);
  return copy;
}

function parsed(text: string): { value: unknown } | null {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return null;
  }
}

function removeFromJson(
  text: string,
  name: string,
  parents: readonly (readonly string[])[],
): string {
  for (const parent of parents) {
    const path = [...parent, name];
    const next = cutProperty(text, path);
    if (next === null) continue;
    const before = parsed(text);
    if (before !== null) {
      const after = parsed(next);
      if (
        after === null ||
        JSON.stringify(after.value) !== JSON.stringify(dropKey(before.value, path))
      )
        throw byHand(name);
    } else if (cutProperty(next, path) !== null) throw byHand(name);
    return next;
  }
  throw byHand(name);
}

/** A table header's dotted key as its parts, or null for a line that is not a header. */
function tomlHeader(line: string): string[] | null {
  const match = /^\s*\[([^[\]]+)\]\s*(?:#.*)?$/.exec(line);
  if (match === null) return /^\s*\[\[[^[\]]+\]\]\s*(?:#.*)?$/.test(line) ? [] : null;
  const parts: string[] = [];
  const key = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(\.|$)/y;
  let at = 0;
  while (at < match[1]!.length) {
    key.lastIndex = at;
    const part = key.exec(match[1]!);
    if (part === null) return null;
    parts.push(
      part[1] !== undefined ? (JSON.parse(`"${part[1]}"`) as string) : (part[2] ?? part[3]!),
    );
    at = key.lastIndex;
  }
  return parts;
}

/** Whether a removed TOML block closes every bracket and string it opens. */
function balanced(block: string): boolean {
  const bare = block
    .replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, "")
    .replace(/"(?:[^"\\\n]|\\.)*"|'[^'\n]*'/g, "")
    .replace(/#.*$/gm, "");
  const count = (char: string) => bare.split(char).length;
  return !/["']/.test(bare) && count("[") === count("]") && count("{") === count("}");
}

function removeFromToml(text: string, name: string): string {
  const lines = text.split(/(?<=\n)/);
  const kept: string[] = [];
  let block: string[] | null = null;
  let removed = false;
  const close = () => {
    if (block === null) return;
    // Comments right above the next table belong to it; blank lines leave with this one.
    let end = block.length;
    while (end > 1 && /^\s*(#.*)?\s*$/.test(block[end - 1]!)) end--;
    if (!balanced(block.slice(0, end).join(""))) throw byHand(name);
    const comment = block.findIndex((line, at) => at >= end && line.trim() !== "");
    if (comment >= 0) kept.push(...block.slice(comment));
    block = null;
  };
  for (const line of lines) {
    const header = tomlHeader(line);
    if (header !== null) {
      close();
      if (header[0] === "mcp_servers" && header[1] === name) {
        block = [line];
        removed = true;
        continue;
      }
    }
    (block ?? kept).push(line);
  }
  const last = block !== null;
  close();
  // The blank line that set the last table apart has nothing left to separate.
  while (last && kept.length > 1 && kept.at(-1)!.trim() === "") kept.pop();
  if (!removed) throw byHand(name);
  return kept.join("");
}

export function removeServer(text: string, source: SettingsSource, name: string): string {
  if (source === "codex-config") return removeFromToml(text, name);
  return removeFromJson(
    text,
    name,
    source === "opencode" ? [["mcp", "servers"], ["mcp"]] : [["mcpServers"]],
  );
}
