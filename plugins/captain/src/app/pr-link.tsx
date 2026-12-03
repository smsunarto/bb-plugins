import { UrlLink } from "@get-bb/plugin-sdk/app";
import type { ReactNode } from "react";
import type { ShipPullRequestLink } from "../contract/ship.ts";

/**
 * A link to a PR's page on GitHub, opened in the browser rather than inside
 * bb. The explicit `target` keeps the anchor browser-owned, so bb's desktop
 * app hands it to the system browser and the web app opens a new tab, while
 * `UrlLink` adds `noopener noreferrer`. The ship ask and the banner's
 * waiting-on-ship rows share it so both name and open a PR the same way.
 */
export function GithubPrLink({
  pr,
  title,
  className,
  children,
  "data-testid": testId,
}: {
  pr: ShipPullRequestLink;
  /** Tooltip; defaults to the accessible name. */
  title?: string;
  className?: string;
  /** Visible content; defaults to `PR #<number>`. */
  children?: ReactNode;
  "data-testid"?: string;
}) {
  const name = githubPrLinkName(pr.number);
  return (
    <UrlLink
      href={pr.url}
      target="_blank"
      aria-label={name}
      title={title ?? name}
      data-testid={testId}
      className={className}
    >
      {children ?? `PR #${pr.number}`}
    </UrlLink>
  );
}

/** The accessible name every GitHub PR link carries. */
export function githubPrLinkName(number: number): string {
  return `Open PR #${number} on GitHub`;
}
