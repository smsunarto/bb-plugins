import { lazy, Suspense } from "react";
import type { ExperimentalComposerInput } from "@get-bb/plugin-sdk/app";
import { useComposerHandle } from "../composer/composer-handle";
import { useFanoutScopeKey, useFanoutTargets } from "./useFanoutTargets";

const FanoutModelBar = lazy(async () => ({
  default: (await import("./FanoutModelBar")).FanoutModelBar,
}));

export function FanoutModelBarSlot({ surface }: { surface: ExperimentalComposerInput["surface"] }) {
  const composer = useComposerHandle();
  const scopeKey = useFanoutScopeKey(composer.key);
  const targets = useFanoutTargets(scopeKey);
  if (surface !== "new-thread" || targets.length < 2) return null;
  return (
    <Suspense fallback={null}>
      <FanoutModelBar surface={surface} />
    </Suspense>
  );
}
