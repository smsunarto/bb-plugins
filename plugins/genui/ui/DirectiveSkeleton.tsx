import type { ComponentProps } from "react";
import type { PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { directiveLoadingHeight } from "./reservedHeight";

/**
 * Holds a `::ui` line's place, first while the renderer's code loads and then
 * while its UI does: the same box, so nothing moves in between.
 */
export function DirectiveSkeleton({
  attributes,
  message,
  ...rest
}: Pick<PluginMessageDirectiveProps, "attributes" | "message"> & ComponentProps<typeof Skeleton>) {
  return (
    <Skeleton
      {...rest}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- the shared Skeleton renders a div
      role="status"
      aria-label="Loading UI"
      className="not-prose my-3 rounded-lg border border-border motion-reduce:animate-none"
      style={{ height: directiveLoadingHeight(message.id, attributes.id) }}
    />
  );
}
