import { createHash } from "node:crypto";
import { categorySchema, recordedPrioritySchema } from "./types";
import type { ReviewComment } from "./feedback-contract";
import { excerpt } from "./verify";

// Shadow mode writes a single Markdown message. Recognize only the structured
// appendix SlopCop emits. Keep other Markdown intact, including code examples.
const section = /\n---\n+### Inline comments\n+/;
const header = /^\*\*`([^`\n]+):(\d+)`\*\* \*\(P([0-3]) · ([A-K]|premise|architecture)\)\*\s*$/;

export function expandShadow(comment: ReviewComment): ReviewComment[] {
  if (!comment.body || comment.kind !== "summary" || comment.githubId || comment.url)
    return [comment];

  const body = comment.body.replace(/\r\n/g, "\n");
  const marker = section.exec(body);
  if (!marker || /^ {0,3}(?:```|~~~)/m.test(body)) return [comment];
  const summary = body.slice(0, marker.index).trimEnd();
  const appendix = body.slice(marker.index + marker[0].length);
  const findings: ReviewComment[] = [];
  const counts = new Map<string, number>();

  for (const part of appendix.split(/\n+(?=\*\*`[^\n`]+`\*\* )/)) {
    const end = part.indexOf("\n");
    const match = header.exec(part.slice(0, end));
    const text = part.slice(end + 1).trim();
    if (!match || end < 0 || !text) return [comment];
    const line = Number(match[2]);
    if (!Number.isSafeInteger(line) || line < 1) return [comment];

    // Stable across reorderings and distinct even for two findings on one line.
    const key = createHash("sha256").update(part.trim()).digest("hex").slice(0, 24);
    const index = counts.get(key) ?? 0;
    counts.set(key, index + 1);
    findings.push({
      ...comment,
      kind: "inline",
      shadowId: `shadow:${key}:${index}`,
      path: match[1]!,
      line,
      priority: recordedPrioritySchema.parse(Number(match[3])),
      category: categorySchema.parse(match[4]),
      body: text,
      bodyExcerpt: excerpt(text),
    });
  }
  return summary ? [{ ...comment, body: summary }, ...findings] : findings;
}
