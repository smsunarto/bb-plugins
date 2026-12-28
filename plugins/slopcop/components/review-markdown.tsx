import { Markdown, UrlLink } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";

// A clipped code span or bold phrase otherwise exposes its opening punctuation.
// Complete only the display markup, keeping the ellipsis and the saved text.
function closeExcerpt(text: string) {
  if (!text.endsWith("…")) return text;
  let code = "";
  let strong = false;
  for (const [token] of text.matchAll(/\\.|`+|\*\*/g)) {
    if (token.startsWith("`")) {
      if (!code) code = token;
      else if (token === code) code = "";
    } else if (!code && token === "**") strong = !strong;
  }
  return text + code + (strong ? "**" : "");
}

// Older excerpts lose every line break. Only put back separators with an
// unambiguous SlopCop signature. Everything else goes to BB's Markdown renderer.
function excerptBlocks(text: string) {
  return closeExcerpt(splitSummary(text).text)
    .replace(/ --- ### Inline comments /, "\n\n---\n\n### Inline comments\n\n")
    .replace(/ (?=\*\*`[^`\n]+:\d+`\*\* \*\(P[0-3] · \w+\)\*)/g, "\n\n");
}

// Only move the standard rerun instructions. User-written quotes stay in place.
const guide =
  /^> 🔁 \*\*Want another pass\?\*\* Push your changes, then comment `[^`\n]+` on this PR\. SlopCop only re-reviews when asked, and the follow-up checks the new commits and your replies to these comments\.(?=\s|$)/;

export function splitSummary(text: string) {
  const match = guide.exec(text);
  if (!match) return { text, instructions: null };
  const remainder = text.slice(match[0].length).trimStart();
  if (!remainder) return { text, instructions: null };
  return { text: remainder, instructions: match[0].slice(2) };
}

const typography = [
  "min-w-0 wrap-anywhere",
  "[&_p]:mb-3 [&_li_p]:mb-1 [&_li]:mb-1.5 [&_ul]:mb-3 [&_ol]:mb-3",
  "[&_h1]:mt-5 [&_h1]:text-lg [&_h1]:tracking-tight",
  "[&_h2]:mt-5 [&_h2]:text-base [&_h2]:tracking-tight [&_h3]:mt-4",
  "[&_blockquote]:my-3 [&_blockquote]:pl-4",
  "[&_a]:text-primary [&_a]:underline-offset-4",
  "max-md:[&_a]:inline-block max-md:[&_a]:min-h-11 max-md:[&_a]:min-w-11 max-md:[&_a]:max-w-full max-md:[&_a]:py-2.5",
  "pointer-coarse:[&_a]:inline-block pointer-coarse:[&_a]:min-h-11 pointer-coarse:[&_a]:min-w-11 pointer-coarse:[&_a]:max-w-full pointer-coarse:[&_a]:py-2.5",
  "max-md:[&_button]:size-11 pointer-coarse:[&_button]:size-11",
  "[&_:not(pre)>code]:rounded-sm [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:py-0.5",
  "[&_:not(pre)>code]:text-[0.9em] [&_:not(pre)>code]:whitespace-pre-wrap",
  "[&_:not(pre)>code]:inline-block [&_:not(pre)>code]:max-w-full [&_:not(pre)>code]:wrap-anywhere",
  "[&_pre]:max-w-full [&_pre]:overflow-x-auto [&_pre]:[scrollbar-width:none] [&_pre::-webkit-scrollbar]:hidden",
  "[&_table]:text-sm [&_th]:font-semibold",
].join(" ");

export function CommentLink({ url }: { url: string | null }) {
  if (!url?.startsWith("https://github.com/")) return null;
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      tone="muted"
      className="max-md:size-11 pointer-coarse:size-11"
      asChild
    >
      <UrlLink href={url} aria-label="Open comment on GitHub" title="Open comment on GitHub">
        <Icon name="ArrowUpRight" aria-hidden />
      </UrlLink>
    </Button>
  );
}

export function CommentBody({
  text,
  excerpt = false,
  compact = false,
}: {
  text: string;
  excerpt?: boolean;
  compact?: boolean;
}) {
  if (!text) return <p className="text-sm text-muted-foreground">No saved text.</p>;
  return (
    <Markdown
      content={excerpt ? excerptBlocks(text) : text}
      className={cn(
        typography,
        compact ? "text-sm leading-relaxed" : "text-[0.875rem] leading-[1.65]",
      )}
    />
  );
}
