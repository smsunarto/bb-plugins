import { useCallback, useEffect, useState } from "react";
import {
  PROMPT_LINK_NOTICE_EVENT,
  PROMPT_LINK_RECEIVED_EVENT,
  takeBufferedPromptLink,
  takeBufferedPromptLinkNotice,
  type PromptLinkNotice,
} from "./events";
import type { ParsedPromptLink } from "./url";

type DialogComponent = typeof import("./PromptLinkDialog").default;

export function PromptLinkOverlay() {
  const [Dialog, setDialog] = useState<DialogComponent | null>(null);
  const [incoming, setIncoming] = useState<ParsedPromptLink | null>(null);
  const [notice, setNotice] = useState<PromptLinkNotice | null>(null);

  useEffect(() => {
    let active = true;
    let loading = false;

    const ensureDialog = () => {
      if (Dialog || loading) return;
      loading = true;
      void import("./PromptLinkDialog").then(
        (mod) => {
          if (!active) return;
          setDialog(() => mod.default);
          return undefined;
        },
        () => {
          loading = false;
          return undefined;
        },
      );
    };

    const handleLink = (link: ParsedPromptLink) => {
      ensureDialog();
      setIncoming(link);
    };

    const handleNotice = (nextNotice: PromptLinkNotice) => {
      ensureDialog();
      setNotice(nextNotice);
    };

    const onLinkEvent = (event: Event) => {
      if (event instanceof CustomEvent && event.detail) {
        handleLink(event.detail as ParsedPromptLink);
      }
    };

    const onNoticeEvent = (event: Event) => {
      if (event instanceof CustomEvent && event.detail) {
        handleNotice(event.detail as PromptLinkNotice);
      }
    };

    window.addEventListener(PROMPT_LINK_RECEIVED_EVENT, onLinkEvent);
    window.addEventListener(PROMPT_LINK_NOTICE_EVENT, onNoticeEvent);

    const bufferedLink = takeBufferedPromptLink();
    if (bufferedLink) handleLink(bufferedLink);
    const bufferedNotice = takeBufferedPromptLinkNotice();
    if (bufferedNotice) handleNotice(bufferedNotice);

    return () => {
      active = false;
      window.removeEventListener(PROMPT_LINK_RECEIVED_EVENT, onLinkEvent);
      window.removeEventListener(PROMPT_LINK_NOTICE_EVENT, onNoticeEvent);
    };
  }, [Dialog]);

  const handleIncomingHandled = useCallback(() => setIncoming(null), []);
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
