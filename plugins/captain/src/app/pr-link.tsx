import { UrlLink, type UrlLinkProps } from "@get-bb/plugin-sdk/app";
import type { ReactNode, Ref } from "react";
import type { ShipPullRequestLink } from "../contract/ship.ts";

/**
 * A link to a PR's page on GitHub, opened in the browser rather than inside
 * bb. The explicit `target` keeps the anchor browser-owned, so bb's desktop
 * app hands it to the system browser and the web app opens a new tab, while
 * `UrlLink` adds `noopener noreferrer`. The ship ask and the banner's
 * waiting-on-ship rows share it so both name and open a PR the same way.
 *
 * Other anchor props, such as a menu item's role and handlers, pass through,
 * and `ref` reaches the anchor (React 19 passes it as a prop), so a menu can
 * use it as its item with `asChild`.
 */
export function GithubPrLink({
  pr,
  title,
  children,
  ref,
  ...anchor
}: Omit<UrlLinkProps, "href" | "target" | "title" | "children"> & {
  pr: ShipPullRequestLink;
  /** Tooltip; defaults to the accessible name. */
  title?: string;
  /** Visible content; defaults to `PR #<number>`. */
  children?: ReactNode;
  ref?: Ref<HTMLAnchorElement>;
  "data-testid"?: string;
}) {
  const name = githubPrLinkName(pr.number);
  const props = {
    "aria-label": name,
    ...anchor,
    href: pr.url,
    target: "_blank",
    title: title ?? name,
    ref,
  } as UrlLinkProps;
  return <UrlLink {...props}>{children ?? `PR #${pr.number}`}</UrlLink>;
}

/** The accessible name every GitHub PR link carries. */
export function githubPrLinkName(number: number): string {
  return `Open PR #${number} on GitHub`;
}
