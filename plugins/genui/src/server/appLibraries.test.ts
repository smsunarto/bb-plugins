import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it, onTestFinished } from "vite-plus/test";
import { appLibraries, APP_LIBRARIES } from "../core/app-block/appLibraries";
import { buildPreviewSrcdoc, buildSrcdoc } from "../core/app-block/appDocument";
import { checkApp } from "./appLint";
import { appLibrary } from "./browser-bundle";
import plugin from "./server";

it("allows one declaration and rejects missing and unknown libraries", () => {
  expect(appLibraries("<p>Hello</p>")).toEqual({ ok: true, names: [] });
  expect(appLibraries("<!doctype html>\n<!-- genui: chart, THREE, chart -->")).toEqual({
    ok: true,
    names: ["chart", "three"],
  });
  for (const source of [
    "<!-- genui: missing -->",
    "<!-- genui: -->",
    "<!-- genui: chart --><!-- genui: three -->",
    "<!-- genui: ../bad -->",
  ]) {
    expect(checkApp(source).ok).toBe(false);
  }
  expect(checkApp('<script src="https://example.com/d3.js"></script>').ok).toBe(false);
  expect(checkApp("<script>genui.setModelState({x:1})</script>").report).toContain("handler");
});

it("only bundles allowlisted local libraries, shares work and preserves them in offline downloads", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "genui" });
  onTestFinished(() => harness.lifecycle.dispose());
  await plugin(bb);
  await expect(harness.behavior.callRpc("app_library", { name: "other" })).rejects.toThrow();
  const config = { theme: {}, storage: {}, motionOff: true };
  for (const name of APP_LIBRARIES) {
    const pending = appLibrary(name);
    expect(appLibrary(name)).toBe(pending);
    const script = await pending;
    expect(script).toContain("Permission is hereby granted");
    expect(script).not.toMatch(/<\/script/i);
    expect(await harness.behavior.callRpc("app_library", { name })).toEqual(script);
    const html = `<!-- genui: ${name} --><script>run()</script>`;
    const page = buildSrcdoc(html, { ...config, standalone: true, scripts: [script] });
    expect(page.indexOf(script)).toBeGreaterThan(page.indexOf("Content-Security-Policy"));
    expect(page.indexOf(script)).toBeLessThan(page.indexOf("run()"));
    expect(buildPreviewSrcdoc(config)).not.toContain(script);
    expect(buildSrcdoc(html, config)).not.toContain(script);
  }
});
