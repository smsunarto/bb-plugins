import { useEffect, useState } from "react";
import { experimental_showErrorToast as showErrorToast } from "@get-bb/plugin-sdk/app";
import { PROMPT_LINK_EVENT, hasPromptLinkNews, takePromptLinks } from "./events";

type PromptLinks = typeof import("./PromptLinkDialog").default;

async function loadPromptLinks(attemptsLeft = 2): Promise<PromptLinks> {
  try {
    return (await import("./PromptLinkDialog")).default;
  } catch (error) {
    if (attemptsLeft === 0) throw error;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    return loadPromptLinks(attemptsLeft - 1);
  }
}

/** Loads the prompt-link UI with the first link or notice, which wait for it in `events`. */
export function PromptLinkOverlay() {
  const [Links, setLinks] = useState<PromptLinks | null>(null);

  useEffect(() => {
    let isLoading = false;
    const load = () => {
      if (isLoading || !hasPromptLinkNews()) return;
      isLoading = true;
      loadPromptLinks().then(
        (loaded) => setLinks(() => loaded),
        () => {
          isLoading = false;
          for (const { prompt } of takePromptLinks()) {
            const message = `Could not open the prompt link: ${prompt}`;
            showErrorToast({ error: new Error(message), fallbackMessage: message });
          }
        },
      );
    };
    window.addEventListener(PROMPT_LINK_EVENT, load);
    load();
    return () => window.removeEventListener(PROMPT_LINK_EVENT, load);
  }, []);

  return Links && <Links />;
}
