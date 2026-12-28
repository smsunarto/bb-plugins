/**
 * Shared reset and RPC-slot helpers for Source Control review-page tests.
 */
import { createElement, Fragment, type ComponentType } from "react";
import {
  renderSlot,
  type PluginRpcTestHandlers,
  type RenderSlotOptions,
} from "@get-bb/plugin-sdk/testing/app";
import { sourceControlContract } from "../src/contract/rpc.ts";
import { resetPendingViewed } from "../src/app/guide-data.ts";
import { resetPendingWrites } from "../src/app/review-data.ts";
import { resetComposerDrafts } from "../src/app/page/composer-drafts.ts";
import { resetPatchStores } from "../src/app/page/patches.ts";
import { DetailsTab } from "../src/app/page/details.tsx";
import { resetPageFocus } from "../src/app/page/review-focus.ts";
import { resetNavStores } from "../src/app/page/sources.ts";
import { ReviewPanel, STARTED_CLOSED } from "../src/app/review-entry.tsx";

export type SourceControlHandlers = PluginRpcTestHandlers<typeof sourceControlContract>;

export function resetReviewStores(): void {
  localStorage.clear();
  // Not this browser's first visit, which alone closes bb's sidebar.
  localStorage.setItem(STARTED_CLOSED, "1");
  resetNavStores();
  resetPendingWrites();
  resetPendingViewed();
  resetPatchStores();
  resetComposerDrafts();
  resetPageFocus();
}

/** The review page with its tab in bb's right sidebar, mounted apart as bb mounts them. */
export function PageWithDetails({ subPath }: { subPath: string }) {
  return createElement(
    Fragment,
    null,
    createElement(ReviewPanel, { subPath }),
    createElement(DetailsTab, { subPath }),
  );
}

export function renderSourceControl<P extends Record<string, unknown>>(
  component: ComponentType<P>,
  props: P,
  rpc: Partial<SourceControlHandlers> = {},
  options: Omit<RenderSlotOptions, "experimental_rpcContract" | "pluginId" | "rpc"> = {},
) {
  return renderSlot({ component }, props, {
    ...options,
    experimental_rpcContract: sourceControlContract,
    pluginId: "source-control",
    rpc: rpc as SourceControlHandlers,
  });
}
