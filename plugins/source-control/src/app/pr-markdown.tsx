/**
 * A pull request's Markdown, as bb renders a chat message, with each GitHub
 * image pointed at the plugin's `/pr-image` route: GitHub serves a private
 * repository's images only to someone signed in, which the page is not.
 */
import { Markdown, experimental_usePluginId as usePluginId } from "@get-bb/plugin-sdk/app";
import { createContext, useContext, useMemo } from "react";
import type { ChangeKey } from "../core/ids.ts";
import { PR_IMAGE_PATH, routeGitHubImages, servesImage } from "../core/pr-images.ts";
import { parseChangeKey } from "../core/review.ts";
import { cx } from "./format.ts";

/** The Change whose pull request the Markdown below comes from. */
export const PrImagesContext = createContext<ChangeKey | null>(null);

/**
 * GitHub's Markdown scale (its `markdown-body` stylesheet) at this page's 14px
 * body: h1 2em, h2 1.5em, h3 1.25em, h4 1em, h5 .875em, h6 .85em, all 600,
 * with its spacing around blocks. bb's Markdown heads a chat message, so its
 * own h1 is 18px and its h3 no larger than the text. It takes only a className
 * and gives each element its own utilities; these descendant rules out-rank
 * them, except its `first:mt-0` and `last:mb-0`, which keep the box even; it
 * gives lists none, so theirs is here, and insets a numbered list inline, which
 * takes the `!`.
 */
const GITHUB_SCALE = [
  "text-[14px] leading-[1.5]",
  // Sizes before line heights: bb merges these classes, where a later size drops an earlier line height.
  "[&_h1]:text-[2em] [&_h2]:text-[1.5em] [&_h3]:text-[1.25em] [&_h4]:text-[1em] [&_h5]:text-[.875em] [&_h6]:text-[.85em]",
  "[&_h1]:mt-6 [&_h2]:mt-6 [&_h3]:mt-6 [&_h1]:mb-4 [&_h2]:mb-4 [&_h3]:mb-4 [&_h1]:leading-[1.25] [&_h2]:leading-[1.25] [&_h3]:leading-[1.25] [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold",
  "[&_h4]:mt-6 [&_h5]:mt-6 [&_h6]:mt-6 [&_h4]:mb-4 [&_h5]:mb-4 [&_h6]:mb-4 [&_h4]:leading-[1.25] [&_h5]:leading-[1.25] [&_h6]:leading-[1.25] [&_h4]:font-semibold [&_h5]:font-semibold [&_h6]:font-semibold",
  "[&_h5]:tracking-normal [&_h5]:text-foreground [&_h5]:normal-case [&_h6]:tracking-normal [&_h6]:normal-case",
  "[&_h1]:border-b [&_h1]:border-solid [&_h1]:border-border-hairline [&_h1]:pb-[.3em] [&_h2]:border-b [&_h2]:border-solid [&_h2]:border-border-hairline [&_h2]:pb-[.3em]",
  "[&_p]:mb-4 [&_ul]:mb-4 [&_ol]:mb-4 [&_ul]:pl-[2em] [&_ol]:ps-[2em]! [&_li]:mt-[.25em] [&_li]:mb-0 [&_li_ul]:mb-0 [&_li_ol]:mb-0 [&_ul:last-child]:mb-0 [&_ol:last-child]:mb-0",
  "[&_blockquote]:my-0 [&_blockquote]:mb-4 [&_blockquote]:border-l-4 [&_blockquote]:px-[1em]",
  "[&_td]:px-[13px] [&_td]:py-1.5 [&_th]:px-[13px] [&_th]:py-1.5 [&_th]:font-semibold",
  "[&_:not(pre)>code]:text-[.85em] [&_:not(pre)>code]:px-[.4em] [&_:not(pre)>code]:py-[.2em] [&_hr]:my-6",
  "[&_a]:underline-offset-4",
].join(" ");

/** Where the page asks for `src`, an image in `key`'s pull request. */
export function prImageUrl(pluginId: string, key: ChangeKey, src: string, origin: string): string {
  const query = new URLSearchParams({ change: key, src }).toString();
  // Markdown ends a destination at ")": keep parentheses out of the URL.
  return `${origin}/api/v1/plugins/${encodeURIComponent(pluginId)}/http${PR_IMAGE_PATH}?${query}`
    .replaceAll("(", "%28")
    .replaceAll(")", "%29");
}

export function PrMarkdown({
  content,
  className,
  changeKey,
}: {
  content: string;
  className?: string;
  /** Defaults to the surrounding `PrImagesContext`. */
  changeKey?: ChangeKey;
}) {
  const pluginId = usePluginId();
  const around = useContext(PrImagesContext);
  const given = changeKey ?? around;
  // Only a GitHub Change has a pull request whose images the route can resolve.
  const parsed = given === null ? null : parseChangeKey(given);
  const key = parsed?.kind === "gh" ? given : null;
  const routed = useMemo(() => {
    const change = key === null ? null : parseChangeKey(key);
    if (key === null || change?.kind !== "gh") return content;
    return routeGitHubImages(
      content,
      // bb builds its own API URLs from the page's origin too.
      (src) => prImageUrl(pluginId, key, src, window.location.origin),
      (image) => servesImage(image, change.repo, change.headOwner),
    );
  }, [content, key, pluginId]);
  return <Markdown content={routed} className={cx(GITHUB_SCALE, className)} />;
}
