import { describe, expect, it } from "vite-plus/test";
import { checkSpec } from "../src/server/fallback";
import { readVideoReview } from "../src/core/components/media/video-review";

const scene = { name: "Practice", before: "a.mp4", after: "b.mp4", fps: 60 };

describe("VideoReview", () => {
  it("orders markers without changing the input and defaults to the revised take", () => {
    const markers = [
      { frame: 20, label: "Hit" },
      { frame: 0, label: "Draw" },
    ];
    const data = [
      { ...scene, markers },
      { name: "Single", fps: 29.97, after: "c.webm" },
    ];
    expect(readVideoReview(data, undefined)).toEqual({
      ok: true,
      mode: "after",
      scenes: [
        { ...scene, markers: [markers[1], markers[0]] },
        { ...data[1], before: null, markers: [] },
      ],
    });
    expect(markers[0]?.frame).toBe(20);
  });

  it.each([
    ["[]", "at least one scene"],
    ['[{name: "Clip", after: "x.mp4", fps: 0}]', "positive fps"],
    ['[{name: "Clip", fps: 60}]', "after video path"],
    [
      '[{name: "Clip", after: "x.mp4", fps: 60, markers: [{frame: 1.5, label: "A"}]}]',
      "integer frame",
    ],
  ])("reports invalid scene data in check_ui: %s", async (scenes, hint) => {
    const result = await checkSpec(`Card("Test", [VideoReview(${scenes})])`, async () => ({
      ok: false,
      error: "unexpected load",
    }));
    expect(result.ok).toBe(false);
    expect(result.report).toContain(hint);
  });

  it("checks both sides and all scenes, deduplicates paths and includes marker timing in fallback", async () => {
    const spec =
      'Card("Timing", [VideoReview([{name:"Pair", before:"a.mp4", after:"b.mp4", fps:60, markers:[{frame:12, label:"Hit"}]}, {name:"Camera", before:"b.mp4", after:"c.webm", fps:30}], mode:"wipe")])';
    const paths: string[] = [];
    const result = await checkSpec(
      spec,
      async () => ({ ok: false, error: "unexpected load" }),
      undefined,
      undefined,
      undefined,
      async (path) => {
        paths.push(path);
        return path === "c.webm" ? { ok: false, error: "Missing clip" } : { ok: true };
      },
    );
    expect(paths).toEqual(["a.mp4", "b.mp4", "c.webm"]);
    expect(result.ok).toBe(false);
    expect(result.report).toContain("Missing clip");
    const pass = await checkSpec(spec, async () => ({ ok: false, error: "unexpected load" }));
    expect(pass.ok).toBe(true);
    expect(pass.report).toContain("Hit (frame 12)");
    expect(pass.report).toContain("c.webm");
  });
});
