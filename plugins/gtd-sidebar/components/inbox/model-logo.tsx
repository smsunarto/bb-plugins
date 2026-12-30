import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { runsOnHarness } from "../../hooks/use-harness-models";
import { BB_MARK_PATH, MODEL_MAKER_MARKS, resolveModelMaker } from "../../lib/model-makers";
import type { ModelMakerMark } from "../../lib/model-makers";
import { Shimmer } from "../shimmer";

/**
 * Who made the model a bb harness thread runs, at the end of its title: the
 * maker's logo, or bb's own for a maker without one here and a thread without
 * a model. Every other provider draws nothing: GTD Sidebar names none, and the
 * title column stays the same on every row.
 */
export function ModelLogo({
  thread,
  model,
}: {
  thread: PluginSidebarThread;
  /** The model's id, null for none, undefined while it is read. */
  model: string | null | undefined;
}) {
  if (!runsOnHarness(thread)) return null;
  if (model === undefined) return <Shimmer className="gtd-model-logo rounded-sm" />;
  const maker = model === null ? null : resolveModelMaker(model);
  const mark: ModelMakerMark | null = maker && MODEL_MAKER_MARKS[maker];
  const label = mark === null ? "bb harness" : `bb harness, ${mark.name}`;
  return (
    <span
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- an inline svg, not an image file
      role="img"
      aria-label={label}
      data-gtd-model-maker={maker ?? "unknown"}
      className="gtd-model-logo text-muted-foreground"
    >
      <svg
        aria-hidden
        className="size-full"
        viewBox={mark === null ? "-8 -39 507 507" : "0 0 24 24"}
        fill="currentColor"
        fillRule="evenodd"
        style={mark?.color === undefined ? undefined : { color: mark.color }}
      >
        <path d={mark?.path ?? BB_MARK_PATH} />
      </svg>
    </span>
  );
}
