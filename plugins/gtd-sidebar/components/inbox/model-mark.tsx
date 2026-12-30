import { BB_MARK_PATH, MODEL_MAKER_MARKS, resolveModelMaker } from "../../lib/model-makers";
import type { ModelMakerMark } from "../../lib/model-makers";

/** The maker's logo, or bb's own for a maker without one here and a thread without a model. */
export default function ModelMark({ model }: { model: string | null }) {
  const maker = model === null ? null : resolveModelMaker(model);
  const mark: ModelMakerMark | null = maker && MODEL_MAKER_MARKS[maker];
  const label = mark === null ? "bb harness" : `bb harness, ${mark.name}`;
  return (
    <span
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- an inline svg, not an image file
      role="img"
      aria-label={label}
      title={label}
      data-gtd-model-maker={maker ?? "unknown"}
      className="gtd-model-logo pointer-events-auto text-muted-foreground"
    >
      <svg
        aria-hidden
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
