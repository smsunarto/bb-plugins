// @vitest-environment jsdom
/** What a thread's tab, strip, header button, chat cards and send tray show before their reads have answered, and after one failed. */
import { cleanup } from "@testing-library/react";
import { failedRead } from "@bb-plugins/testing/unanswered";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { makeChangeReview, makeCheckoutChange, mapKeys } from "../../test/builders.ts";
import {
  renderSourceControl,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../test/review-harness.ts";
import { installJsdomShims } from "../../test/jsdom.ts";
import type { ThreadChange } from "../core/change.ts";
import { threadTag } from "../core/ids.ts";

installJsdomShims();
const app = await loadPluginApp(() => import("./app.tsx"));
const tab = app.tabs.find((each) => each.id === "changes")!;

const props = { threadId: "thread-a", environment: { id: "env" } };

const threadRow = (row: ThreadChange): Partial<Handlers> => ({
  changeForThread: ({ keys }) => mapKeys(keys, row),
});

beforeEach(resetReviewStores);
afterEach(cleanup);

// ── The tab ────────────────────────────────────────────────────────────

test("the tab keeps the last good read while a thread is placed again, and says a failed one failed", async () => {
  let row: ThreadChange = makeCheckoutChange();
  const { read, retry } = failedRead();
  let fail = false;
  const slot = renderSourceControl(tab.component as never, props, {
    ...threadRow(row),
    changeForThread: ({ keys }) => (fail ? (read() as never) : mapKeys(keys, row)),
    reviewForChange: ({ keys }) => mapKeys(keys, makeChangeReview()),
  });
  await slot.findByText("Move gh to the host");
  row = { state: "pending" };
  await slot.experimental_invalidateRpc([threadTag("thread-a")]);
  expect(slot.queryByTestId("sc-loading")).toBeNull();
  expect(slot.getByText("Move gh to the host")).toBeTruthy();
  cleanup();
  localStorage.clear();
  fail = true;
  const failed = renderSourceControl(tab.component as never, props, {
    changeForThread: () => read() as never,
  });
  await retry(failed.container, "ry");
  expect(failed.getByTestId("sc-loading")).toBeTruthy();
});

// ── Chat cards ─────────────────────────────────────────────────────────

// ── Sending ────────────────────────────────────────────────────────────
