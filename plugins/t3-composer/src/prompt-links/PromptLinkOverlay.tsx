import { useCallback, useEffect, useState } from "react";
import { experimental_showErrorToast as showErrorToast } from "@get-bb/plugin-sdk/app";
import {
  PROMPT_LINK_NOTICE_EVENT,
  PROMPT_LINK_RECEIVED_EVENT,
  takePromptLinkNotice,
  takePromptLinks,
  type PromptLinkNotice,
} from "./events";
import type { ParsedPromptLink } from "./url";

type DialogComponent = typeof import("./PromptLinkDialog").default;

const LOAD_AGAIN_AFTER_MS = [1_000, 4_000];

async function loadDialog(): Promise<DialogComponent> {
  for (const wait of LOAD_AGAIN_AFTER_MS) {
    try {
      return (await import("./PromptLinkDialog")).default;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  return (await import("./PromptLinkDialog")).default;
}

export function PromptLinkOverlay() {
  const [Dialog, setDialog] = useState<DialogComponent | null>(null);
  // One link opens at a time; the others wait behind it.
  const [links, setLinks] = useState<readonly ParsedPromptLink[]>([]);
  const [notice, setNotice] = useState<PromptLinkNotice | null>(null);

  useEffect(() => {
    const receive = () => {
      const received = takePromptLinks();
      if (received.length > 0) setLinks((current) => [...current, ...received]);
      const nextNotice = takePromptLinkNotice();
      if (nextNotice) setNotice(nextNotice);
    };
    window.addEventListener(PROMPT_LINK_RECEIVED_EVENT, receive);
    window.addEventListener(PROMPT_LINK_NOTICE_EVENT, receive);
    receive();
    return () => {
      window.removeEventListener(PROMPT_LINK_RECEIVED_EVENT, receive);
      window.removeEventListener(PROMPT_LINK_NOTICE_EVENT, receive);
    };
  }, []);

  const incoming = links[0] ?? null;
  const isNeeded = incoming !== null || notice !== null;
  useEffect(() => {
    if (!isNeeded || Dialog) return;
    let active = true;
    loadDialog().then(
      (loaded) => active && setDialog(() => loaded),
      () => {
        if (!active) return;
        setLinks([]);
        setNotice(null);
        if (!incoming) return;
        const message = `Could not open the prompt link: ${incoming.prompt}`;
        showErrorToast({ error: new Error(message), fallbackMessage: message });
      },
    );
    return () => {
      active = false;
    };
  }, [Dialog, incoming, isNeeded]);

  const handleIncomingHandled = useCallback(() => setLinks((current) => current.slice(1)), []);
  const handleNoticeDismiss = useCallback(() => setNotice(null), []);

  if (!Dialog) return null;

  return (
    <Dialog
      incoming={incoming}
      notice={notice}
      onIncomingHandled={handleIncomingHandled}
      onNoticeDismiss={handleNoticeDismiss}
      onNoticeShow={setNotice}
    />
  );
}
