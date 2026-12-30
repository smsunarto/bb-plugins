import { expect, test } from "vite-plus/test";
import { prepare } from "./grade.ts";
import { inputKey } from "./benchmark.ts";
import { cases } from "./cases.ts";

for (const sample of cases) {
  test(
    sample.id,
    async () => {
      const inputs = new Set<string>();
      for (const variant of ["good", "bad"] as const) {
        const t = await prepare(sample);
        try {
          inputs.add(inputKey(t.spec.message, t.spec.followup?.message));
          expect(t.role).toBeDefined();
          expect(t.spec.message).not.toContain(process.cwd());
          expect(t.spec.message).not.toContain("captain-test-");
          expect(t.io.instructions).not.toContain("captain-test-");
          if (t.spec.good.length) expect(t.grade("")).not.toEqual([]);
          for (const [i, step] of t.spec[variant].entries()) {
            if (i === t.spec.followup?.after) t.advance!();
            await t.io.command(step);
          }
          if (t.spec[variant].length === t.spec.followup?.after) t.advance!();
          const failures = t.grade("");
          if (variant === "good")
            expect(
              failures,
              JSON.stringify(t.io.calls.filter((c) => c.exitCode !== 0 || c.write)).slice(0, 950),
            ).toEqual([]);
          else expect(failures).toContain(t.spec.reject);
        } finally {
          await t.dispose();
        }
      }
      expect(inputs.size, "only opaque IDs may differ between fixtures").toBe(1);
    },
    20000,
  );
}
