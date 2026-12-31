// Plain-markdown version of a reply for places that show message text without
// running the UI: the CLI, SDK consumers and other agents. ```ui blocks become
// their static markdown rendering (ChatGPT keeps a `fallbackMarkdown` beside
// every UI for the same reason); ```app blocks become a one-line pointer.
// Image searches and Map places' Wikipedia photos are resolved first, when a
// finder is given, so the markdown shows the photos the UI would.
import { Effect } from "effect";
import { projectRequestKey } from "../../core/components/project/project";
import { collectLoads, compile, dataKey, evaluate, initialState } from "../../core/language";
import type { UiNode } from "../../core/language/types";
import { fence } from "../../core/components/text";
import {
  imageSearches,
  projectRequests,
  toMarkdownWithProject,
  wikiPhotos,
} from "../../core/markdown";
import type { BlockReaders } from "./readers";
import { shownBlocks, type FindUi } from "./shown";

/** Files read at a time for one block. */
export const FILE_READS = { concurrency: 8 } as const;

/** What `find` answers for each key, by key; nothing without a finder. */
const findAll = <K, V>(
  keys: readonly K[],
  keyOf: (key: K) => string,
  find: ((key: K) => Effect.Effect<V>) | undefined,
): Effect.Effect<Map<string, V>> =>
  find === undefined
    ? Effect.succeed(new Map())
    : Effect.map(
        Effect.forEach(
          keys,
          (key) => Effect.map(find(key), (value) => [keyOf(key), value] as const),
          {
            concurrency: "unbounded",
          },
        ),
        (entries) => new Map(entries),
      );

/** `roots` as markdown, with image searches, Wikipedia photos and BB reads resolved. */
export const rootsMarkdown = Effect.fnUntraced(function* (
  roots: readonly UiNode[],
  { searchImage, wikiPhoto, project }: BlockReaders,
) {
  const [images, photos, answers] = yield* Effect.all(
    [
      findAll(imageSearches(roots), String, searchImage),
      findAll(wikiPhotos(roots), String, wikiPhoto),
      findAll(project === undefined ? [] : projectRequests(roots), projectRequestKey, project),
    ],
    { concurrency: "unbounded" },
  );
  return toMarkdownWithProject(roots, images, answers, photos);
});

function appPointer(html: string): string {
  const title = /<title>([^<]{1,120})<\/title>/i.exec(html)?.[1]?.trim();
  return `_Interactive app${title ? `: ${title}` : ""}. Open this reply in BB to use it._`;
}

const uiMarkdown = Effect.fnUntraced(function* (spec: string, readers: BlockReaders) {
  const { program } = compile(spec);
  if (program === null) return fence(spec, "ui");
  const data = new Map(
    yield* Effect.forEach(
      collectLoads(program),
      (request) => Effect.map(readers.load(request), (file) => [dataKey(request), file] as const),
      FILE_READS,
    ),
  );
  const { roots } = evaluate(program, initialState(program, data), data);
  return yield* rootsMarkdown(roots, readers);
});

/**
 * The reply with every ```ui and ```app block and `::ui` line replaced by
 * readable markdown. A line `findUi` finds nothing for says so.
 */
export const replyMarkdown = Effect.fnUntraced(function* <E>(
  text: string,
  readers: BlockReaders,
  findUi: FindUi<E>,
) {
  const blocks = yield* shownBlocks(text, findUi);
  const lines = text.split("\n");
  const output: string[] = [];
  let next = 0;
  for (const { block, ui } of blocks) {
    output.push(
      ...lines.slice(next, block.open),
      ui === null
        ? "_This UI is no longer available._"
        : ui.language === "app"
          ? appPointer(ui.source)
          : yield* uiMarkdown(ui.source, readers),
    );
    next = block.close + 1;
  }
  return [...output, ...lines.slice(next)].join("\n");
});
