// A reply's blocks with what each shows: a fence shows its own text, a `::ui`
// line what render_ui stored for the thread.
import { Effect } from "effect";
import { replyBlocks, type ReplyBlock, type StoredUi } from "../../core/reply/reply";

/** Finds a stored UI the reply's thread may show, or null. */
export type FindUi<E = never> = (id: string) => Effect.Effect<StoredUi | null, E>;

export interface ShownBlock {
  readonly block: ReplyBlock;
  /** Null for a line whose UI is gone. */
  readonly ui: StoredUi | null;
}

export const shownBlocks = <E>(text: string, findUi: FindUi<E>): Effect.Effect<ShownBlock[], E> =>
  Effect.forEach(replyBlocks(text), (block): Effect.Effect<ShownBlock, E> =>
    block.kind === "fence"
      ? Effect.succeed({ block, ui: block })
      : Effect.map(findUi(block.id), (ui) => ({ block, ui })),
  );
