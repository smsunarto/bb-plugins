// What a block's components read while the server checks it or writes it as
// text. A part without a reader is left out.
import type { Effect } from "effect";
import type { ProjectRequest, ProjectResult } from "../../core/components/project/project";
import type { DataRequest, LoadedData } from "../../core/language";
import type { SearchedImage } from "../../core/components/text";

/** Whether a picture or video loads. */
export type MediaCheck = (
  path: string,
) => Effect.Effect<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;

export interface BlockReaders {
  /** One file a spec reads: parsed for Load, raw text for Snippet. */
  readonly load: (request: DataRequest) => Effect.Effect<LoadedData>;
  /** An image search's photo (ImageSearch, Gallery `{query}`), or null: nothing found, or web lookups off. */
  readonly searchImage?: (query: string) => Effect.Effect<SearchedImage | null>;
  /** A Wikipedia article's lead photo (Map places' `wiki`), or null. */
  readonly wikiPhoto?: (title: string) => Effect.Effect<SearchedImage | null>;
  /** BB state for Changes, Commits, Threads, Environments and Plugins. */
  readonly project?: (request: ProjectRequest) => Effect.Effect<ProjectResult>;
}

export interface BlockChecks extends BlockReaders {
  readonly image?: MediaCheck;
  readonly video?: MediaCheck;
  readonly linkedImage?: MediaCheck;
}
