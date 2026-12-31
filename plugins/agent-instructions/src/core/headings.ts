/** Splits Markdown at its top headings, ignoring `#` lines inside code fences. */
export function splitHeadings(markdown: string): { name: string | null; text: string }[] {
  const lines = markdown.split("\n");
  let fence: string | null = null;
  const heads: { line: number; level: number; name: string }[] = [];
  for (const [line, text] of lines.entries()) {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(text)?.[1];
    if (mark !== undefined) {
      if (fence === null) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length) fence = null;
      continue;
    }
    const head = fence === null ? /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(text) : null;
    if (head) heads.push({ line, level: head[1]!.length, name: head[2]! });
  }
  // A lone H1 is the document's title, so its H2s are the parts.
  const levels = heads.map(({ level }) => level).sort((a, b) => a - b);
  const top = levels.length > 1 && levels[0] !== levels[1] ? levels[1] : levels[0];
  const cuts = heads.filter(({ level }) => top !== undefined && level <= top);
  const parts: { name: string | null; text: string }[] = [];
  const before = lines
    .slice(0, cuts[0]?.line ?? lines.length)
    .join("\n")
    .trim();
  if (before !== "") parts.push({ name: null, text: before });
  for (const [index, { line, name }] of cuts.entries()) {
    const text = lines
      .slice(line + 1, cuts[index + 1]?.line)
      .join("\n")
      .trim();
    parts.push({ name, text });
  }
  return parts;
}
