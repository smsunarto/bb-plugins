/** The links an item carries out of the banner: the Captain's message, its task, or a PR on GitHub. */
import { UrlLink, type UrlLinkProps } from "@get-bb/plugin-sdk/app";
import { Icon } from "@bb-plugins/ui/icon";
import type { ReactNode, Ref } from "react";
import {
  threadMessageUrl,
  type ShipPullRequestLink,
  type ShipReviewLink,
} from "../contract/ship.ts";
import { openTitle } from "../contract/task-url.ts";
import { NOTE_LINK } from "./banner-dismiss.tsx";
import { TaskUrlLink } from "./task-url-link.tsx";

/** Where a review link goes, the icon that says so, and its default tooltip. */
function reviewDestination(review: ShipReviewLink): {
  href: string;
  icon: string;
  title: string;
} {
  return review.kind === "message"
    ? {
        href: threadMessageUrl(review.projectId, review.threadId, review.seq),
        icon: "MessageSquare",
        title: "Jump to the Captain’s review message",
      }
    : { href: review.href, icon: "FileText", title: openTitle(review.taskKey, review.href) };
}

/** Jump to the Captain's message, or open the task when no message is known. */
export function ReviewLinkItem(props: {
  review: ShipReviewLink;
  label: string;
  testId: string;
  /** A message link's own tooltip; a task link always says which task it opens. */
  title?: string;
  onClick?: () => void;
}) {
  const { review, label, testId, title, onClick } = props;
  const destination = reviewDestination(review);
  return (
    <TaskUrlLink
      href={destination.href}
      data-testid={testId}
      data-review-kind={review.kind}
      title={review.kind === "message" ? (title ?? destination.title) : destination.title}
      onClick={onClick}
      className={NOTE_LINK}
    >
      <Icon name={destination.icon} aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">
        {review.kind === "message" ? label : `Open ${review.taskKey}`}
      </span>
    </TaskUrlLink>
  );
}

/** A link to a PR's page on GitHub, opened in the browser rather than inside bb. */
export function GithubPrLink(
  props: Omit<UrlLinkProps, "href" | "target" | "title" | "children"> & {
    pr: ShipPullRequestLink;
    title?: string;
    children?: ReactNode;
    ref?: Ref<HTMLAnchorElement>;
    "data-testid"?: string;
  },
) {
  const { pr, title, children, ref, ...anchor } = props;
  const name = githubPrLinkName(pr.number);
  const linkProps = {
    "aria-label": name,
    ...anchor,
    href: pr.url,
    target: "_blank",
    title: title ?? name,
    ref,
  } as UrlLinkProps;
  return <UrlLink {...linkProps}>{children ?? `PR #${pr.number}`}</UrlLink>;
}

/** The accessible name every GitHub PR link carries. */
export const githubPrLinkName = (number: number): string => `Open PR #${number} on GitHub`;
