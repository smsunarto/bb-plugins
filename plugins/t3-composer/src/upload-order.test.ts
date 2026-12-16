import { expect, it, vi } from "vitest";
import { UploadOrder, placeBeforeLaterPicks } from "./upload-order";

it("keeps separate screenshot picks ordered when the second finishes first", () => {
  const refresh = vi.fn();
  const order = new UploadOrder("draft", refresh);
  const first = new File([], "one.png");
  const second = new File([], "two.png");
  const one = { type: "localImage" as const, path: "/one", name: first.name };
  const two = { ...one, path: "/two", name: second.name };
  const finish = order.start([first]);
  order.start([second])([two]);
  expect(refresh).toHaveBeenCalledOnce();
  expect(order.previews([{ id: "1", file: first }])?.[0]?.followingPaths).toEqual([two.path]);
  const following = finish([one]);
  expect(placeBeforeLaterPicks([two, one], [one], following)).toEqual([one, two]);
  expect(placeBeforeLaterPicks([two], [one], following)).toEqual([two]);
  expect(placeBeforeLaterPicks([one], [one], following)).toEqual([one]);
});

it("drops a failed pick before retrying the same file", () => {
  const refresh = vi.fn();
  const order = new UploadOrder("draft", refresh);
  const retry = new File([], "retry.png");
  order.start([retry])([]);
  const finish = order.start([retry]);
  expect(finish([])).toEqual([]);
  expect(order.previews([{ id: "1", file: retry }])?.[0]?.followingPaths).toBeUndefined();
});
