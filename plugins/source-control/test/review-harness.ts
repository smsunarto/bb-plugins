/**
 * Shared reset and RPC-slot helpers for Source Control review-page tests.
 */
import type { ComponentType } from "react";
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
import { resetNavStores } from "../src/app/page/sources.ts";

export type SourceControlHandlers = PluginRpcTestHandlers<typeof sourceControlContract>;

export function resetReviewStores(): void {
  localStorage.clear();
  resetNavStores();
  resetPendingWrites();
  resetPendingViewed();
  resetPatchStores();
  resetComposerDrafts();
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
