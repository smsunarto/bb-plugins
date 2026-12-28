/** Reads and replaces one text field of a skill's frontmatter, leaving every other line alone. */

const BLOCK = /^(---\r?\n)([\s\S]*?\r?\n)?(---[ \t]*(?:\r?\n|$))/;

interface Field {
  value: string;
  /** Where the field's lines sit in the whole text. */
  start: number;
  end: number;
}

function find(text: string, key: string): Field | null {
  const block = BLOCK.exec(text);
  if (block === null) return null;
  const yaml = block[2] ?? "";
  const lines = yaml.split(/(?<=\n)/);
  const at = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (at < 0) return null;
  let last = at + 1;
  while (last < lines.length && /^(?:[ \t]+\S|[ \t]*\r?\n)/.test(lines[last]!)) last++;
  const start = block[1]!.length + lines.slice(0, at).join("").length;
  const own = lines.slice(at, last);
  const value = scalar(own[0]!.slice(key.length + 1).trim(), own.slice(1));
  return value === null ? null : { value, start, end: start + own.join("").length };
}

/** A YAML scalar in the forms skills use, or null for any other. */
function scalar(first: string, rest: readonly string[]): string | null {
  const more = rest.map((line) => line.trim()).filter((line) => line !== "");
  if (/^[>|][+-]?$/.test(first)) return more.join(first.startsWith("|") ? "\n" : " ");
  const whole = [first, ...more].join(" ").trim();
  if (whole.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(whole);
      return typeof parsed === "string" ? parsed : null;
    } catch {
      return null;
    }
  }
  if (whole.startsWith("'"))
    return /^'(?:[^']|'')*'$/.test(whole) ? whole.slice(1, -1).replaceAll("''", "'") : null;
  // Anchors, tags, flow collections and trailing comments need a real parser.
  return /^[&*!|>%@`[\]{},#]/.test(whole) || / #/.test(whole) ? null : whole;
}

const plain = (value: string) =>
  /^[A-Za-z][^\n]*$/.test(value) &&
  !/: |:$| #|\s$/.test(value) &&
  !/^(?:true|false|null|yes|no|on|off)$/i.test(value);

/** The field's text, or null when it is missing or written in a form this does not read. */
export const readField = (text: string, key: string): string | null =>
  find(text, key)?.value ?? null;

export function writeField(text: string, key: string, value: string): string {
  const field = find(text, key);
  if (field === null) return text;
  const newline = text.slice(field.start, field.end).includes("\r\n") ? "\r\n" : "\n";
  const line = `${key}: ${plain(value) ? value : JSON.stringify(value)}${newline}`;
  return text.slice(0, field.start) + line + text.slice(field.end);
}

/** The text split after its frontmatter; the head is empty without one. */
export function splitFrontmatter(text: string): { head: string; body: string } {
  const head = BLOCK.exec(text)?.[0] ?? "";
  return { head, body: text.slice(head.length) };
}
