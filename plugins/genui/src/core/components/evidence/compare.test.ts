import { describe, expect, it } from "vite-plus/test";
import {
  conditionDifferences,
  conditionsWarning,
  fileName,
  placement,
  readCompare,
  sizeWarning,
  type CompareImage,
} from "./compare";
import type { Value } from "../../language/types";

function images(value: Value): readonly CompareImage[] {
  const read = readCompare(value);
  if (!read.ok) throw new Error(read.error);
  return read.images;
}

describe("readCompare", () => {
  it("reads objects with labels, notes and meta, and takes scalar keys beside src as meta", () => {
    const [reference, candidate] = images([
      {
        src: " $BB_THREAD_STORAGE/pen.png ",
        label: "Pen reference",
        meta: { viewport: "1440×900", theme: "light", retina: true },
      },
      {
        path: "C:\\shots\\live.png",
        name: "Live page",
        note: "after the hero fix",
        theme: "dark",
        build: 413,
        meta: { theme: "light (ignored, meta first)" },
      },
    ]);
    expect(reference).toEqual({
      src: "$BB_THREAD_STORAGE/pen.png",
      label: "Pen reference",
      named: true,
      note: null,
      meta: [
        ["viewport", "1440×900"],
        ["theme", "light"],
        ["retina", "yes"],
      ],
    });
    expect(candidate).toMatchObject({
      src: "C:\\shots\\live.png",
      label: "Live page",
      note: "after the hero fix",
    });
    expect(candidate?.meta).toEqual([
      ["theme", "light (ignored, meta first)"],
      ["build", "413"],
    ]);
  });

  it("names files without query, fragment or trailing slash; Windows paths too", () => {
    expect(fileName("a/b/c.png#x")).toBe("c.png");
    expect(fileName(`a/b/c.png${"?".repeat(99_000)}\nx`)).toBe("c.png");
    expect(fileName("C:\\Users\\me\\shot 1.png")).toBe("shot 1.png");
    expect(fileName("https://x.dev/%E2%9C%93.png")).toBe("✓.png");
    expect(fileName("https://x.dev/%E2.png")).toBe("%E2.png");
  });
});

describe("conditionDifferences", () => {
  const [pen, , phone] = images([
    {
      src: "pen.png",
      meta: {
        build: "pen v3",
        theme: "Light",
        viewport: "1440 x 900",
        Device: "MacBook",
        captured: "2026-10-01",
      },
    },
    {
      src: "live.png",
      meta: {
        build: "412",
        theme: "light",
        viewport: "1440×900",
        device: "MacBook",
        captured: "2026-10-09",
      },
    },
    {
      src: "phone.png",
      label: "Phone",
      meta: { theme: "dark", viewport: "393×852", time: "19:49", "captured-at": "2026-10-09" },
    },
  ]);

  it("lists differing values and conditions stated for one side only", () => {
    expect(conditionDifferences(pen!, phone!)).toEqual([
      { key: "theme", reference: "Light", candidate: "dark" },
      { key: "viewport", reference: "1440 x 900", candidate: "393×852" },
      { key: "Device", reference: "MacBook", candidate: null },
      { key: "time", reference: null, candidate: "19:49" },
    ]);
    expect(conditionsWarning(conditionDifferences(pen!, phone!), "Reference", "Phone")).toBe(
      "Not the same conditions: theme Light vs dark · viewport 1440 x 900 vs 393×852 · Device stated only for Reference (MacBook) · time stated only for Phone (19:49)",
    );
    expect(conditionsWarning([], "Reference", "Phone")).toBeNull();
  });
});

describe("placement and sizeWarning", () => {
  it("top-aligns another aspect at the reference width and says which way it is off", () => {
    expect(placement({ width: 1000, height: 800 }, { width: 500, height: 300 })).toMatchObject({
      scale: 2,
      height: 600,
      sameAspect: false,
    });
    expect(sizeWarning({ width: 1000, height: 800 }, { width: 500, height: 300 }, "Live")).toBe(
      "Sizes differ: 1000×800 vs 500×300; scaled ×2 to the reference width, top-aligned, Live is 200 px shorter (the rest counts as changed)",
    );
    expect(sizeWarning({ width: 1000, height: 800 }, { width: 1000, height: 1200 }, "Live")).toBe(
      "Sizes differ: 1000×800 vs 1000×1200; top-aligned, Live is 400 px taller (cut at the reference height)",
    );
  });
});
