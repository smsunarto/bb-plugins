import { expect, it } from "vite-plus/test";
import { checkSpec } from "../../../test/server";

it("checks a local image revealed by a toggle, deduplicating shared images", async () => {
  const paths: string[] = [];
  const result = await checkSpec(
    `$more = false
Card("Evidence", [Toggle($more, "More"), Image("good.png"), $more ? Image("/home/codex/scratch/missing.png") : Image("good.png")])`,
    async () => ({ ok: false, error: "unused" }),
    {
      image: async (path) => {
        paths.push(path);
        return path === "good.png" ? { ok: true } : { ok: false, error: "outside allowed roots" };
      },
    },
  );
  expect(result.ok).toBe(false);
  expect(result.report).toContain("/home/codex/scratch/missing.png: outside allowed roots");
  expect(paths).toEqual(["good.png", "/home/codex/scratch/missing.png"]);
});
