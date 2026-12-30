// @vitest-environment jsdom
import "../../test/jsdom.ts";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { renderSourceControl, resetReviewStores } from "../../test/review-harness.ts";
import { ReviewPanel, STARTED_CLOSED } from "./review-entry.tsx";

const draws = vi.hoisted(() => vi.fn());
vi.mock("./page/review-page.tsx", () => ({ ReviewPage: () => (draws(), null) }));

beforeEach(() => {
  resetReviewStores();
  draws.mockClear();
});
afterEach(cleanup);

const open = () => {
  const close = vi.fn(() => true);
  renderSourceControl(ReviewPanel, { subPath: "" }, {}, { experimental_panel: { close } });
  return close;
};

test("only a browser's first visit closes bb's sidebar, and only that one draws the page twice", () => {
  localStorage.removeItem(STARTED_CLOSED);
  expect(open()).toHaveBeenCalledTimes(1);
  expect(draws).toHaveBeenCalledTimes(2);
  cleanup();
  draws.mockClear();
  expect(open()).not.toHaveBeenCalled();
  expect(draws).toHaveBeenCalledTimes(1);
});
