import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it, onTestFinished } from "vite-plus/test";
import { pathToFileURL } from "node:url";
import { prepareUi } from "../../../test/server";
import { packagePath } from "../files/package";
import plugin from "../server";
import { blockLanguage } from "../tools";

async function setup(built = false) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "genui",
    sdk: { theme: { get: async () => ({ customCss: null }) } },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  // Playwright serializes callbacks. A build helper captured by one of
  // them is invisible in the browser and source-only tests would miss it.
  const entry: typeof plugin = built
    ? (await import(pathToFileURL(packagePath("dist", "server.js")).href)).default
    : plugin;
  await entry(bb);
  return harness;
}

it("checks arguments and compilation before launching the browser", async () => {
  const harness = await setup();
  expect(blockLanguage({ spec: " \n<html>" })).toBe("app");
  expect(blockLanguage({ spec: "<p>", language: "ui" })).toBe("ui");
  const call = (input: object) => harness.behavior.callAgentTool("preview_ui", input);
  await expect(call({ spec: "Text(1)", width: 230 })).rejects.toThrow();
  await expect(call({ spec: "Text(1)", width: 4000 })).rejects.toThrow();
  await expect(call({ spec: "BadComponent()" })).resolves.toMatchObject({ isError: true });
  await expect(call({ spec: "<!-- genui: react -->" })).resolves.toMatchObject({ isError: true });
  await expect(
    harness.behavior.callAgentTool(
      "preview_ui",
      { spec: "<p>hi" },
      { signal: AbortSignal.abort() },
    ),
  ).resolves.toMatchObject({ isError: true });
});

it("refuses oversized file lists and never starts unrelated checkout discovery", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "genui" });
  onTestFinished(() => harness.lifecycle.dispose());
  const spec = Array.from({ length: 17 }, (_, i) => `Json(Load("file${i}"))`).join("\n");
  await expect(prepareUi(bb, "one", spec)).rejects.toThrow("16 files");
  expect(harness.inspection.sdk.calls).toHaveLength(0);
});

it("bounds concurrent reads on the checkout host and stops the queue on failure", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reads: string[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "genui",
    sdk: {
      threads: {
        get: async () => ({ id: "one", environment: { path: "/work/repo", hostId: "checkout" } }),
        storageLocation: async () => ({ storageRootPath: "/storage", hostId: "server" }),
      },
      files: {
        read: async ({ path, hostId }) => {
          reads.push(`${hostId}:${path}`);
          if (path.endsWith("0.json")) throw new Error("missing file");
          await pending;
          return { path, content: "1", contentEncoding: "utf8", sizeBytes: 1, sha256: "x" };
        },
      },
    },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  const spec = Array.from({ length: 9 }, (_, i) => `Json(Load("${i}.json"))`).join("\n");
  try {
    await expect(prepareUi(bb, "one", spec)).rejects.toThrow("missing file");
  } finally {
    release();
  }
  // Let the other two workers finish after the failure.
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(reads).toEqual([
    "checkout:/work/repo/0.json",
    "checkout:/work/repo/1.json",
    "checkout:/work/repo/2.json",
  ]);
});

// Opt in after building the plugin and installing Playwright's matching
// chromium-headless-shell. No server, network, user profile or model required.
const chromiumTest = it.runIf(process.env.GENUI_BROWSER_TESTS === "1");

chromiumTest(
  "previews native UI at two sizes and returns actual PNGs",
  async () => {
    const harness = await setup(true);
    const result = await harness.behavior.callAgentTool("preview_ui", {
      spec: '$days = 7\nCard("Window", [Choice($days, [7, 30], model: true), Metric("Hours", $days * 24)])',
    });
    if (typeof result === "string" || result.isError)
      throw new Error(JSON.stringify(result).slice(0, 400));
    const sizes = result.content.flatMap((part) => {
      if (part.type !== "image") {
        expect(JSON.parse(part.text).console).toEqual([]);
        return [];
      }
      const png = Buffer.from(part.data, "base64");
      expect(png.toString("ascii", 1, 4)).toBe("PNG");
      expect(png.readUInt32BE(20)).toBeGreaterThan(80);
      return [png.readUInt32BE(16)];
    });
    expect(sizes).toEqual([768, 390]);
  },
  35_000,
);

chromiumTest(
  "photographs project data as it loads, and a list no wider than its reply",
  async () => {
    const harness = await setup(true);
    const report = async (spec: string) => {
      const result = await harness.behavior.callAgentTool("preview_ui", { spec, width: 390 });
      if (typeof result === "string" || result.content[0]?.type !== "text")
        throw new Error("Missing diagnostics");
      return JSON.parse(result.content[0].text);
    };
    // A failed read is one line however many plugins were asked for; a loading one has a row each.
    const plugins = (...ids: string[]) =>
      report(`Plugins([${ids.map((id) => `{id: "${id}", action: "reloaded"}`).join(", ")}])`);
    const one = await plugins("genui");
    const three = await plugins("genui", "html", "monokai");
    expect(three.capturedHeight).toBeGreaterThan(one.capturedHeight + 40);
    expect(three.console).toEqual(["Live project data is unavailable in the offline preview."]);
    const list = await report('List([{title: "One", action: Send("1")}, {title: "Two"}])');
    expect(list.layout.join()).not.toContain("overflow");
  },
  35_000,
);

chromiumTest(
  "keeps a phone's checks where they are as more kinds of gap reach the heading",
  async () => {
    const harness = await setup(true);
    const statuses = "passed,passed,passed,failed,blocked,passed,passed,not tested,claimed".split(
      ",",
    );
    const height = async (count: number) => {
      const checks = statuses
        .slice(0, count)
        .map((status) => `{name: "Check", status: "${status}"}`);
      const result = await harness.behavior.callAgentTool("preview_ui", {
        spec: `Acceptance([${checks.join(", ")}])`,
        width: 358,
      });
      if (typeof result === "string" || result.content[0]?.type !== "text")
        throw new Error("Missing diagnostics");
      return JSON.parse(result.content[0].text).capturedHeight;
    };
    // The same five rows and "Show all" each time: only the heading could differ.
    const before = await height(7);
    expect(await height(8)).toBe(before);
    expect(await height(9)).toBe(before);
  },
  35_000,
);

chromiumTest(
  "loads the three libraries and reports runtime, overlap, overflow and sandbox behavior",
  async () => {
    const harness = await setup(true);
    const result = await harness.behavior.callAgentTool("preview_ui", {
      spec: `<!-- genui: chart, konva, three -->
      <svg width="900"><text y="25">one</text><text y="25">two</text></svg>
      <script>
        console.log(Chart.version, Konva.version, THREE.REVISION);
        console.log("isolated", window.origin, navigator.onLine);
        throw Error("probe failed");
      </script>`,
      width: 390,
      appearance: "light",
    });
    if (typeof result === "string" || result.content[0]?.type !== "text")
      throw new Error("Missing diagnostics");
    const report = result.content[0].text;
    expect(report).toContain("4.6.3 10.11.0 187");
    expect(report).toContain("isolated null false");
    expect(report).toContain("probe failed");
    expect(report).toContain("Horizontal overflow");
    expect(report).toContain("Overlapping SVG");
    expect(result.content[1]?.type).toBe("image");
  },
  35_000,
);
