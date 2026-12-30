import { expect, it } from "vite-plus/test";
import { resolveIconName } from "./icons";

it("knows the icons bb added in 0.52, by bb's name and by the names models write", () => {
  expect(
    ["Sparkles", "sparkle", "megaphone", "layout-list", "folder-search", "InfinityIcon"].map(
      resolveIconName,
    ),
  ).toEqual(["Sparkles", "Sparkles", "Megaphone02", "LayoutList", "FolderSearch", "Infinity"]);
  expect(resolveIconName("no-such-icon")).toBeNull();
});
