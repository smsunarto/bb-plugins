import { describe, expect, it } from "vite-plus/test";
import { ASSET_READ_AHEAD, inlineLocalAssets, MAX_INLINED_ASSETS, type LocalAsset } from "./assets";

const PNG: LocalAsset = { bytes: Buffer.from("png"), mimeType: "image/png" };
const PNG_URL = `data:image/png;base64,${Buffer.from("png").toString("base64")}`;

function workspace(files: Record<string, LocalAsset | string>) {
  const reads: string[] = [];
  return {
    reads,
    read: async (file: string) => {
      reads.push(file);
      const entry = files[file];
      if (entry === undefined) return null;
      return typeof entry === "string"
        ? { bytes: Buffer.from(entry, "utf8"), mimeType: "text/plain" }
        : entry;
    },
  };
}

function decodeDataUrl(url: string): string {
  return Buffer.from(url.slice(url.indexOf(",") + 1), "base64").toString("utf8");
}

describe("inlineLocalAssets", () => {
  it("inlines media, scripts and srcset candidates relative to the page", async () => {
    const files = workspace({
      "demo/shot.png": PNG,
      "demo/shot@2x.png": PNG,
      "demo/clip.mp4": { bytes: Buffer.from("mp4"), mimeType: "video/mp4" },
      "demo/poster.png": PNG,
      "shared/app.js": "run()",
    });
    const html = [
      '<img src="shot.png" srcset="shot.png 1x, shot@2x.png 2x">',
      "<video src='./clip.mp4' poster=poster.png controls></video>",
      '<script src="../shared/app.js"></script>',
    ].join("");

    const output = await inlineLocalAssets(html, {
      file: "demo/index.html",
      read: files.read,
    });

    expect(output).toBe(
      [
        `<img src="${PNG_URL}" srcset="${PNG_URL} 1x, ${PNG_URL} 2x">`,
        `<video src="data:video/mp4;base64,${Buffer.from("mp4").toString("base64")}" poster="${PNG_URL}" controls></video>`,
        `<script src="data:text/javascript;base64,${Buffer.from("run()").toString("base64")}"></script>`,
      ].join(""),
    );
    expect(files.reads.filter((file) => file === "demo/shot.png")).toHaveLength(1);
  });

  it("inlines stylesheets with their own references resolved from the stylesheet", async () => {
    const files = workspace({
      "demo/css/site.css": '@import "base.css";\n.panel{background:url("../img/bg.png")}',
      "demo/css/base.css": "body{background:url(dot.png)}",
      "demo/css/dot.png": PNG,
      "demo/img/bg.png": PNG,
      "demo/hero.png": PNG,
    });
    const html =
      '<link rel="stylesheet" href="css/site.css"><style>.hero{background-image:url(\'hero.png\')}</style><div style="background:url(hero.png)"></div>';

    const output = await inlineLocalAssets(html, {
      file: "demo/index.html",
      read: files.read,
    });

    const href = /href="([^"]+)"/.exec(output)?.[1] ?? "";
    expect(href).toMatch(/^data:text\/css;charset=utf-8;base64,/);
    const site = decodeDataUrl(href);
    expect(site).toContain(`.panel{background:url(${PNG_URL})}`);
    const imported = /@import url\(([^)]+)\)/.exec(site)?.[1] ?? "";
    expect(decodeDataUrl(imported)).toBe(`body{background:url(${PNG_URL})}`);
    expect(output).toContain(`.hero{background-image:url(${PNG_URL})}`);
    expect(output).toContain(`<div style="background:url(${PNG_URL})">`);
  });

  it("leaves remote, absolute, escaping and non-asset references alone", async () => {
    const files = workspace({ "shot.png": PNG, "secret.png": PNG });
    const html = [
      '<img src="https://example.com/a.png">',
      '<img src="/api/v1/x.png">',
      '<img src="data:image/gif;base64,R0lGOD">',
      '<img src="../../secret.png">',
      '<a href="shot.png">open</a>',
      '<link rel="icon" href="shot.png">',
      '<script>const img = "<img src=\\"shot.png\\">";</script>',
      '<!-- <img src="shot.png"> -->',
      '<textarea><img src="shot.png"></textarea>',
    ].join("");

    const output = await inlineLocalAssets(html, {
      file: "demo/index.html",
      read: files.read,
    });

    expect(output).toBe(html);
    expect(files.reads).toEqual([]);
  });

  it("decodes entity and percent escapes before reading the file", async () => {
    const files = workspace({ "demo/my shot&1.png": PNG });

    const output = await inlineLocalAssets('<img src="my%20shot&amp;1.png?v=2" alt="x">', {
      file: "demo/index.html",
      read: files.read,
    });

    expect(output).toBe(`<img src="${PNG_URL}" alt="x">`);
  });

  it("shares one read and byte charge across references to the same source", async () => {
    const files = workspace({ "one.css": "a{}" });
    const html = '<link href="one.css" rel="stylesheet"><img src="one.css">';
    const output = await inlineLocalAssets(html, {
      file: "index.html",
      read: files.read,
      maxBytes: 3,
    });
    expect(files.reads).toEqual(["one.css"]);
    expect(output).toContain('href="data:text/css;');
    expect(output).toContain('src="data:text/plain;');
  });

  it("includes nested imports in the physical read limit and drains every speculative read", async () => {
    const html = Array.from(
      { length: MAX_INLINED_ASSETS },
      (_, i) => `<link rel="stylesheet" href="s${i}.css">`,
    ).join("");
    const reads: string[] = [];
    let active = 0;
    let peak = 0;
    const output = await inlineLocalAssets(html, {
      file: "page.html",
      maxBytes: 300,
      read: async (file) => {
        reads.push(file);
        peak = Math.max(peak, ++active);
        await new Promise<void>((resolve) => setImmediate(resolve));
        active--;
        const css = file.startsWith("s") ? `@import "child-${file}";` : "a{}";
        return { bytes: Buffer.from(css), mimeType: "text/css" };
      },
    });
    expect(active).toBe(0);
    expect(peak).toBeLessThanOrEqual(ASSET_READ_AHEAD + 1);
    expect(reads).toHaveLength(MAX_INLINED_ASSETS);
    expect(new Set(reads).size).toBe(reads.length);
    expect(reads).toContain("child-s0.css");
    expect(output).toContain('href="s255.css"');
  });
});
