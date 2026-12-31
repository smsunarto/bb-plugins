// @vitest-environment jsdom
import type { PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act } from "@testing-library/react";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { useReplyIndex, useSuperseded } from "./useSuperseded";

function Reply({ id }: { id: string }) {
  const position = useReplyIndex("plan", id);
  const answered = useSuperseded("plan", id);
  return (
    <p>
      {id} {position ?? "missing"} {answered === null ? "pending" : answered ? "answered" : "open"}
    </p>
  );
}

function Replies() {
  return (
    <>
      <Reply id="first" />
      <Reply id="last" />
    </>
  );
}

it("shares one ordered outline across blocks and replaces it on reconnect", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  let reconnect!: () => void;
  let ids = ["first", "plan:user-seed:9", "last", "plan:user-seed:4"];
  const slot = renderSlot(
    { component: Replies },
    {},
    {
      sdk: {
        subscribe(args: Parameters<PluginBrowserBbSdk["subscribe"]>[0]) {
          if (args.event === "realtime:connection") {
            reconnect = () =>
              args.callback({ state: "connected", reconnected: true, reconnectDelayMs: null });
          }
          return () => {};
        },
        threads: {
          conversationOutline: async () => ({
            items: ids.map((id, messageSeq) => ({
              id,
              messageSeq,
              role: id.startsWith("plan:") ? "user" : "assistant",
              preview: "",
              attachmentSummary: null,
            })),
            maxSeq: 12,
          }),
        },
      },
    },
  );
  onTestFinished(slot.lifecycle.unmount);
  const reads = () =>
    slot.inspection.sdkCalls.filter((call) => call.method === "threads.conversationOutline");
  expect(slot.getByText("first missing pending")).toBeTruthy();
  await act(async () => {});
  expect(reads()).toHaveLength(1);
  expect(slot.getByText("first 0 answered")).toBeTruthy();
  expect(slot.getByText("last 2 open")).toBeTruthy();

  ids = ["last", "plan:user-seed:12"];
  await act(async () => {
    reconnect();
    await vi.advanceTimersByTimeAsync(200);
  });
  expect(reads()).toHaveLength(2);
  expect(slot.getByText("first missing answered")).toBeTruthy();
  expect(slot.getByText("last 0 answered")).toBeTruthy();
});
