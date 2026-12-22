import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { sideChatContract } from "../../shared/side-chats.ts";
import {
  createSideChat,
  deleteSideChat,
  listSideChats,
  promoteSideChatSummary,
  readSideChatDefaults,
  registerSideChatLifecycle,
  sendSideChatMessage,
} from "../lib/side-chats.ts";

export { sideChatContract };

/** Register the ephemeral side-chat RPCs and thread lifecycle cleanup hooks. */
export function registerSideChats(bb: BbPluginApi): void {
  registerSideChatLifecycle(bb);
  bb.rpc.register(
    sideChatContract,
    {
      sideChatList: async ({ parentThreadId }, context) => ({
        sideChats: await listSideChats(bb, parentThreadId, context?.experimental_signal),
      }),
      sideChatDefaults: ({ parentThreadId }, context) =>
        readSideChatDefaults(bb, parentThreadId, context?.experimental_signal),
      sideChatCreate: async (input, context) => ({
        sideChat: await createSideChat(bb, input, context?.experimental_signal),
      }),
      sideChatSend: (input) => sendSideChatMessage(bb, input),
      sideChatDelete: ({ sideChatThreadId }) => deleteSideChat(bb, sideChatThreadId),
      sideChatPromoteSummary: (input, context) =>
        promoteSideChatSummary(bb, input, context?.experimental_signal),
    },
    {
      experimental_discoverable: true,
      experimental_description: "Ephemeral side chats (/side, /btw) linked to a parent thread.",
    },
  );
}
