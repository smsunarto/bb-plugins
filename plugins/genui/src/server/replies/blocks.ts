// A thread's blocks checked and written as text, with everything the thread may
// read: its files, web lookups and BB state.
import { Context, Effect, Layer } from "effect";
import type { FenceLanguage } from "../../core/reply/reply";
import { checkApp } from "../appLint";
import type { CallFailed } from "../bb";
import { ThreadFiles } from "../files/thread-files";
import { VideoChecks } from "../files/thread-videos";
import { ProjectReader } from "../project/reader";
import { WebLookups } from "../web/lookups";
import { checkSpec, type CheckedBlock } from "./check";
import { replyMarkdown } from "./markdown";
import type { BlockChecks } from "./readers";
import { StoredUis } from "./stored-uis";

export class ThreadBlocks extends Context.Service<
  ThreadBlocks,
  {
    /** What a block fails on, or its text version, as its thread would show it. */
    readonly check: (
      threadId: string,
      block: { readonly source: string; readonly language: FenceLanguage },
    ) => Effect.Effect<CheckedBlock>;
    /** A reply of the thread with its blocks written as markdown. */
    readonly markdown: (threadId: string, text: string) => Effect.Effect<string, CallFailed>;
  }
>()("genui/server/ThreadBlocks") {
  static readonly layer = Layer.effect(
    ThreadBlocks,
    Effect.gen(function* () {
      const files = yield* ThreadFiles;
      const videos = yield* VideoChecks;
      const web = yield* WebLookups;
      const project = yield* ProjectReader;
      const uis = yield* StoredUis;

      const readers = (threadId: string): BlockChecks => ({
        load: (request) => files.data(threadId, request.path, request),
        searchImage: (query) =>
          Effect.map(web.search(query), (found) => (found.ok ? found.image : null)),
        wikiPhoto: (title) =>
          Effect.map(web.photo(title), (found) => (found.ok ? found.photo : null)),
        project: (request) => project.read(threadId, request),
        image: (path) => files.image(threadId, path),
        video: (path) => videos.check(threadId, path),
        // With web lookups off the block says so itself: not the agent's mistake.
        linkedImage: (url) =>
          Effect.map(web.checkImage(url), (checked) =>
            checked.ok || checked.off === true ? { ok: true } : checked,
          ),
      });

      return ThreadBlocks.of({
        check: (threadId, { source, language }) =>
          language === "app"
            ? Effect.sync(() => checkApp(source))
            : checkSpec(source, readers(threadId)),
        markdown: (threadId, text) =>
          replyMarkdown(text, readers(threadId), (id) => uis.read(threadId, id)),
      });
    }),
  );
}
