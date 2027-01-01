import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Answer, Host, Interaction } from "./types.ts";

export function compatInteractions(bb: BbPluginApi, host: Host): Host["requestInteraction"] {
  const forward = host.requestInteraction.bind(host);
  return async (request: Interaction & { signal?: AbortSignal }) => {
    const { signal } = request;
    if (!signal) return forward(request);

    // Live can drain a request and its withdrawal in the same replay batch.
    // Avoid creating a BB card at all in that case.
    await Promise.resolve();
    signal.throwIfAborted();

    // BB 0.52.1 hides the provider request ID and interactions.cancel only
    // accepts plugin forms. Stop waiting locally. Matching by payload could
    // target another request, and resolving would record a fabricated answer.
    let withdraw: () => void;
    const pending = new Promise<Answer>((resolve, reject) => {
      withdraw = () => {
        reject(signal.reason);
        bb.log.debug(
          "Stopped waiting for a Devin Cloud reply. BB 0.52.1 may still show the prompt.",
        );
      };
      signal.addEventListener("abort", withdraw, { once: true });
      void forward(request).then(resolve, reject);
    });
    return pending.finally(() => signal.removeEventListener("abort", withdraw));
  };
}
