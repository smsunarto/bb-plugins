import { createElement, useEffect, useState } from "react";

/**
 * bb's Markdown, which the SDK's test stub shows as its source: empty at first, then
 * paragraphs, code and the images and links that bb would load or open.
 */
export function RenderedMarkdown({ content, className }: { content: string; className?: string }) {
  const [filled, fill] = useState(false);
  // oxlint-disable-next-line react/set-state-in-effect -- bb fills its own in after it mounts
  useEffect(() => fill(true), []);
  const inline = (text: string) =>
    text.split(/(`[^`]+`|!?\[[^\]]*\]\([^)]*\))/u).map((part, key) => {
      const [, image, label, url] = /^(!?)\[([^\]]*)\]\(([^)]*)\)$/u.exec(part) ?? [];
      if (part.startsWith("`")) return createElement("code", { key }, part.slice(1, -1));
      if (url === undefined) return part;
      return image
        ? createElement("img", { key, src: url, alt: label })
        : createElement("a", { key, href: url }, label);
    });
  return createElement(
    "div",
    { "data-testid": "bb-markdown", className, "aria-busy": !filled },
    filled
      ? content.split(/\n{2,}/u).map((text, key) => createElement("p", { key }, inline(text)))
      : null,
  );
}
