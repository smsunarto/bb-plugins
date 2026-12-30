import { vi } from "vite-plus/test";

// In particular, a model-created "Remote: none" brief must never reach
// rounds.ts's local Git fallback. Keep process launches in the driver.
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    execFile: () => {
      throw new Error("External command blocked by Captain fixture");
    },
  };
});
