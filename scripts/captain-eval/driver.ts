import { test } from "vite-plus/test";
import { benchmark, plan } from "./benchmark.ts";
import { deadlineMs } from "./provider.ts";
import { cases } from "./cases.ts";

// This file only runs through the explicit list/run entry point. It isn't
// included in the workspace test projects.
const config = JSON.parse(process.env.CAPTAIN_EVAL ?? "{}");
if (config.action === "list") {
  test("list cases", () => {
    for (const { id, split, goal } of cases)
      process.stdout.write([id, split, goal].join("\t") + "\n");
  });
} else {
  const schedule = plan(config);
  test(
    "measure Captain",
    () => benchmark(schedule),
    schedule.chosen.length * schedule.opts.runs * (deadlineMs + 30000) + 30000,
  );
}
