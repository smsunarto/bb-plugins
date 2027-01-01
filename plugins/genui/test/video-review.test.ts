import { describe, expect, it } from "vite-plus/test";
import { checkSpec } from "./server";

describe("VideoReview", () => {
  it("checks both sides and all scenes, deduplicates paths and includes marker timing in fallback", async () => {
    const spec =
      'Card("Timing", [VideoReview([{name:"Pair", before:"a.mp4", after:"b.mp4", fps:60, markers:[{frame:12, label:"Hit"}]}, {name:"Camera", before:"b.mp4", after:"c.webm", fps:30}], mode:"wipe")])';
    const paths: string[] = [];
    const result = await checkSpec(spec, async () => ({ ok: false, error: "unexpected load" }), {
      video: async (path) => {
        paths.push(path);
        return path === "c.webm" ? { ok: false, error: "Missing clip" } : { ok: true };
      },
    });
    expect(paths).toEqual(["a.mp4", "b.mp4", "c.webm"]);
    expect(result.ok).toBe(false);
    expect(result.report).toContain("Missing clip");
    const pass = await checkSpec(spec, async () => ({ ok: false, error: "unexpected load" }));
    expect(pass.ok).toBe(true);
    expect(pass.report).toContain("Hit (frame 12)");
    expect(pass.report).toContain("c.webm");
  });
});
