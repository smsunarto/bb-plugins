import { describe, expect, it } from "vite-plus/test";
import { type ComponentName } from "../../core/catalog";
import { searchComponents } from "./gallery-search";

const names = (query: string, variants?: ReadonlyMap<ComponentName, readonly string[]>) =>
  searchComponents(query, variants).map((match) => match.name);

describe("gallery search", () => {
  it("puts names that start with the query first, then names that contain it, ignoring case", () => {
    const found = searchComponents("ta");
    expect(found.slice(0, 2)).toEqual([
      { name: "Tabs", kind: "prefix", at: 0 },
      { name: "Table", kind: "prefix", at: 0 },
    ]);
    expect(found.find((match) => match.name === "Stack")).toEqual({
      name: "Stack",
      kind: "name",
      at: 1,
    });
    expect(names("JSON")[0]).toBe("Json");
  });
});
