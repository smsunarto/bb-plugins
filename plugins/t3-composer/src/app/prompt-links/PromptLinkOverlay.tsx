import { useEffect, useState } from "react";
import { experimental_showErrorToast as showErrorToast } from "@get-bb/plugin-sdk/app";
import { shared } from "../window";

type PromptLinks = typeof import("./PromptLinkDialog").default;

async function loadPromptLinks(signal: AbortSignal, attemptsLeft = 2): Promise<PromptLinks> {
  try {
    return (await import("./PromptLinkDialog")).default;
  } catch (error) {
    if (attemptsLeft === 0) throw error;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    signal.throwIfAborted();
    return loadPromptLinks(signal, attemptsLeft - 1);
  }
}

/** Loads the prompt-link UI with the first link or notice, which wait for it in the inbox. */
export function PromptLinkOverlay() {
  const [Links, setLinks] = useState<PromptLinks | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const inbox = shared.promptLinks;
    let isLoading = false;
    const load = () => {
      if (isLoading || !inbox.hasNews) return;
      isLoading = true;
      loadPromptLinks(signal).then(
        (loaded) => setLinks(() => loaded),
        () => {
          isLoading = false;
          if (signal.aborted) return;
          for (const { prompt } of inbox.takeLinks()) {
            const message = `Could not open the prompt link: ${prompt}`;
            showErrorToast({ error: new Error(message), fallbackMessage: message });
          }
        },
      );
    };
    const stop = inbox.subscribe(load);
    load();
    return () => {
      controller.abort();
      stop();
    };
  }, []);

  return Links && <Links />;
}
