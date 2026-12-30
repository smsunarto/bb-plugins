import { lazy, Suspense } from "react";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { runsOnHarness } from "../../hooks/use-harness-models";
import { Shimmer } from "../shimmer";

const ModelMark = lazy(() => import("./model-mark"));
const waiting = <Shimmer className="gtd-model-logo rounded-sm" />;

/**
 * Who made the model a bb harness thread runs, at the end of its title. Every
 * other provider draws nothing: GTD Sidebar names none, and the title column
 * stays the same on every row.
 */
export function ModelLogo({
  thread,
  model,
}: {
  thread: PluginSidebarThread;
  /** The model's id, null for none, undefined while it is read. */
  model: string | null | undefined;
}) {
  if (!runsOnHarness(thread)) return null;
  if (model === undefined) return waiting;
  return (
    <Suspense fallback={waiting}>
      <ModelMark model={model} />
    </Suspense>
  );
}
