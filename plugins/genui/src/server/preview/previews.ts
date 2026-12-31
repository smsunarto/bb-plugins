// The preview_ui tool's work: prepare a block, then photograph it. Chromium is
// heavy, so two run at once and a third is refused rather than queued.
import { Context, Effect, Layer, Option, Semaphore } from "effect";
import { attempt, Bb, CallFailed } from "../bb";
import { Bundles } from "../browser-bundle";
import type { LoadFailed } from "../files/read";
import { refuse } from "../files/read";
import { ThreadFiles } from "../files/thread-files";
import type { FenceLanguage } from "../../core/reply/reply";
import { SharedWork } from "../shared";
import { photograph, type PreviewOptions, type PreviewPart } from "./browser";
import { prepareApp, prepareUi } from "./prepare";

const MAX_RUNNING = 2;
const TIMEOUT = "25 seconds";
export const PREVIEW_CANCELLED = "Preview cancelled or timed out. Try a smaller example.";

export interface PreviewRequest extends PreviewOptions {
  readonly threadId: string;
  readonly language: FenceLanguage;
  readonly spec: string;
}

export class Previews extends Context.Service<
  Previews,
  {
    /** A report and a picture per width. */
    readonly take: (
      request: PreviewRequest,
    ) => Effect.Effect<readonly PreviewPart[], CallFailed | LoadFailed>;
  }
>()("genui/server/Previews") {
  static readonly layer = Layer.effect(
    Previews,
    Effect.gen(function* () {
      const bb = yield* Bb;
      const uses = yield* Effect.context<ThreadFiles | Bundles | SharedWork>();
      const running = yield* Semaphore.make(MAX_RUNNING);

      const run = Effect.fnUntraced(function* (request: PreviewRequest) {
        const block = yield* request.language === "app"
          ? prepareApp(request.spec)
          : prepareUi(request.threadId, request.spec);
        const css = yield* attempt((signal) => bb.sdk.theme.get({ signal })).pipe(
          Effect.map((theme) => theme.customCss ?? ""),
          Effect.catch(() => Effect.succeed("")),
        );
        return yield* photograph(block, css, request);
      });

      return Previews.of({
        take: (request) =>
          run(request).pipe(
            Effect.timeoutOrElse({ duration: TIMEOUT, orElse: () => refuse(PREVIEW_CANCELLED) }),
            running.withPermitsIfAvailable(1),
            Effect.flatMap(
              Option.match({
                onNone: () => refuse("Two previews are running. Retry after one finishes."),
                onSome: Effect.succeed,
              }),
            ),
            Effect.provideContext(uses),
          ),
      });
    }),
  );
}
