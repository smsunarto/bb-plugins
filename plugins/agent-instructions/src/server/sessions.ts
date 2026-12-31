import { Context, Effect, Layer } from "effect";
import { compose, type Session } from "../core/rules.ts";
import { SourceStore } from "./source/store.ts";

const REMEMBERED = 200;

const make = Effect.gen(function* () {
  const { source } = yield* SourceStore;
  const seen = new Map<string, Session>();
  return {
    /** The rule text an agent session gets. bb asks for it synchronously, so memory answers. */
    resolve(threadId: string, session: Session): string | null {
      // Set again at the end, so the map stays in order of last use.
      seen.delete(threadId);
      seen.set(threadId, session);
      const [oldest] = seen.keys();
      if (seen.size > REMEMBERED && oldest !== undefined) seen.delete(oldest);
      return compose(source.rulesState().rules, session);
    },
    /** The session a thread last asked with since the plugin loaded. */
    last: (threadId: string): Session | undefined => seen.get(threadId),
  };
});

/** The agent sessions this plugin gave rules to, for `bb agent-instructions preview`. */
export class Sessions extends Context.Service<Sessions, Effect.Success<typeof make>>()(
  "agent-instructions/server/Sessions",
) {
  static readonly layer = Layer.effect(Sessions, make);
}
