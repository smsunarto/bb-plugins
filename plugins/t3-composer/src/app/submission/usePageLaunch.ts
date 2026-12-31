import { useBbNavigate, type PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { useLayoutEffect, useRef } from "react";
import { isDraftEmpty } from "../../core/draft";
import { buildNewThreadRequestFromComposer } from "../../core/new-thread-request";
import { applySelection } from "../composer/apply-selection";
import { reportBatchResultToast } from "../fanout/report-batch";
import { clearFanoutTargets, getFanoutTargets } from "../fanout/store";
import { pickerParentId } from "../model-picker/catalog";
import { isPopupOpen, offerFailedSend } from "../new-thread/overlay";
import { hands, takePicks } from "../new-thread/pick-by-hand";
import { pushDispatchToast } from "../toasts/toast-store";
import { launchError, useThreadLauncher, type Launch } from "./useThreadLauncher";

/**
 * Starts threads from a composer whose own send would open the thread: bb's New thread page, for a
 * send that stays there or goes to several models. The draft clears at once and every pick stays.
 * A send that fails puts the prompt back, or offers it in a toast once the person has moved on.
 */
export function usePageLaunch(composer: PluginComposerApi, fanoutScope: string) {
  const navigate = useBbNavigate();
  const launch = useThreadLauncher();
  /** The composer on screen: null once this one has left, even if its page has come back. */
  const shown = useRef<PluginComposerApi>(null);
  useLayoutEffect(() => {
    shown.current = composer;
    return () => {
      shown.current = null;
    };
  }, [composer]);

  const request = () => buildNewThreadRequestFromComposer(composer.selection, composer.draft);

  /** `stay` leaves the person on the page, with a toast for what started. */
  function start(stay: boolean) {
    const { draft, selection } = composer;
    const asked = request();
    if (!selection || !asked) return;

    composer.replace({ text: "", mentions: [], attachments: [] });
    const hand = hands.get(composer);
    const picked = hand ? takePicks(hand) : {};
    const targets = getFanoutTargets(fanoutScope);
    const sentFrom = location.pathname;
    /** Whether the person is still where they sent from, and has started nothing else there. */
    const isWaiting = () =>
      shown.current === composer &&
      location.pathname === sentFrom &&
      composer.selection?.projectId === selection.projectId &&
      isDraftEmpty(composer.draft) &&
      !isPopupOpen();

    const report = ({ threadId, batch }: Launch) => {
      if (!batch) return void pushDispatchToast({ kind: "single-success", threadId });
      reportBatchResultToast(batch, { background: stay });
      if (stay) return;
      // A next prompt written meanwhile keeps the models it shows.
      if (isDraftEmpty(composer.draft)) clearFanoutTargets(fanoutScope);
      // Someone who has moved on has the toast.
      if (isWaiting()) navigate.toThread(threadId);
    };

    // bb releases a variant once its own send has gone. Release only the one this draft ran on,
    // leaving another prompt or a changed provider alone.
    const releaseVariant = async () => {
      const { providerId } = selection;
      const parent = pickerParentId(providerId);
      if (!parent || !isWaiting() || composer.selection?.providerId !== providerId) return;
      const { error } = await applySelection(composer, { providerId: parent });
      if (error) pushDispatchToast({ kind: "error", message: error });
    };

    const putBack = (cause: unknown) => {
      const error = launchError(cause);
      if (!isWaiting()) {
        offerFailedSend({ prompt: draft, selection, targets, picked, error });
        return;
      }
      composer.replace(draft);
      if (hand) hand.picked = { ...picked, ...hand.picked };
      pushDispatchToast({ kind: "error", message: error });
    };

    void launch(asked, targets).then(report).then(releaseVariant, putBack);
  }

  return { canStart: () => request() !== null, start };
}
