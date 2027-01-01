import type { CSSProperties } from "react";
import { Skeleton } from "@bb-plugins/ui/skeleton";

/** One placeholder a screen reader hears about: `label` says what is loading. Give it the content's size. */
export function Loading(props: { label: string; className?: string; style?: CSSProperties }) {
  const { label, ...skeleton } = props;
  return (
    <Skeleton
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- the shared Skeleton renders a div
      role="status"
      aria-label={label}
      {...skeleton}
    />
  );
}
