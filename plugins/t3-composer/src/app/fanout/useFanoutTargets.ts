import { useContext, useSyncExternalStore } from "react";
import type { FanoutModelTarget } from "../../core/fanout";
import { NewThreadPopupDispatchContext } from "../submission/context";
import { shared } from "../window";

export function useFanoutScopeKey(composerKey: string | undefined): string {
  const popupDispatch = useContext(NewThreadPopupDispatchContext);
  return popupDispatch?.fanoutScopeKey ?? composerKey ?? "new-thread";
}

export function useFanoutTargets(scopeKey: string): readonly FanoutModelTarget[] {
  const { fanout } = shared;
  return useSyncExternalStore(fanout.subscribe, () => fanout.get(scopeKey));
}
