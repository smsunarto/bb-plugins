// Dragging a tag in the Tags sheet: where it lands, and that dropping it on itself leaves it where it was.
import { describe, expect, it } from "vitest";
import { dropBefore } from "./Tags";

const tags = ["a", "b", "c"].map((_id) => ({ _id }));

describe("dropBefore", () => {
  it("leaves a tag dropped on itself where it was, on either half of its row", () => {
    expect(dropBefore(tags, "b", { id: "b", after: false })).toBeUndefined();
    expect(dropBefore(tags, "b", { id: "b", after: true })).toBeUndefined();
  });

  it("moves a tag before the row it's dropped on, or last", () => {
    expect(dropBefore(tags, "c", { id: "a", after: false })).toBe("a");
    expect(dropBefore(tags, "a", { id: "c", after: true })).toBeNull();
  });

  it("leaves a tag dropped right next to where it sits", () => {
    expect(dropBefore(tags, "a", { id: "b", after: false })).toBeUndefined();
  });
});
