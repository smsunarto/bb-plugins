import { expect, onTestFinished, test } from "vite-plus/test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { MAX_PROJECT_SCRIPTS, projectScriptsKey } from "../../shared/thread-details.ts";
import { editProjectScripts } from "./project-scripts.ts";

test("a refused script edit only rejects its caller and the next edit still runs", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "kitchen-sink" });
  onTestFinished(() => harness.lifecycle.dispose());
  const scripts = Array.from({ length: MAX_PROJECT_SCRIPTS }, (_, i) => ({
    id: String(i),
    name: "Demo",
    command: "demo",
  }));
  await bb.storage.kv.set(projectScriptsKey("project"), scripts);
  const refused = editProjectScripts(bb, "project", {
    kind: "upsert",
    script: { id: "extra", name: "Extra", command: "extra" },
  });
  const next = editProjectScripts(bb, "project", { kind: "delete", scriptId: "0" });
  await expect(refused).rejects.toThrow("at most");
  expect(await next).toEqual(scripts.slice(1));
  // Let the runner surface any unhandled rejection created by cleanup.
  await new Promise<void>((resolve) => setImmediate(resolve));
});
