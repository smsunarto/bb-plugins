import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// The package check decides whether a tarball can be installed at all, so the
// checks that matter get a test each — most of all the one that reads the
// manifest's bb.* paths back out of the packed file list.
import { describe, expect, test } from "vite-plus/test";
import {
  sourceClosureProblems,
  bundledDependencyRoots,
  ALLOWED_LICENSES,
  bbTargets,
  nonRegistryProtocol,
  packedFrontendProblems,
  pluginPackageProblems,
} from "./package-check";
import type { PluginManifest } from "./plugin-package";

/** A manifest and a packed file list that the gate accepts. */
function healthy(): { manifest: PluginManifest; paths: string[] } {
  return {
    manifest: {
      name: "@smsunarto/bb-plugin-example",
      version: "1.0.0",
      description: "An example plugin.",
      repository: { type: "git", url: "git+https://example.invalid/x.git" },
      author: "Example Developer",
      license: "MIT",
      publishConfig: { access: "public" },
      files: ["dist/", "assets/", "skills/", "LICENSE"],
      bb: {
        server: "./dist/server.js",
        host: "./dist/host.js",
        app: "./dist/app.js",
        skills: ["skills"],
        branding: {
          icon: "./assets/icon.svg",
          logo: { light: "./assets/logo.svg", dark: "./assets/logo-dark.svg" },
        },
      },
    },
    paths: [
      "LICENSE",
      "README.md",
      "package.json",
      "assets/icon.svg",
      "assets/logo.svg",
      "assets/logo-dark.svg",
      "dist/server.js",
      "dist/server.meta.json",
      "dist/host.js",
      "dist/host.meta.json",
      "dist/app.js",
      "dist/app.meta.json",
      "skills/example/SKILL.md",
    ],
  };
}

test("a split frontend ships every startup and deferred chunk and needs BB 0.51+", () => {
  const root = mkdtempSync(join(tmpdir(), "bb-chunks-pack-"));
  try {
    const { manifest } = healthy();
    const dist = join(root, "dist");
    mkdirSync(join(dist, "chunks"), { recursive: true });
    const metadata = (meta: object) =>
      writeFileSync(join(dist, "app.meta.json"), JSON.stringify(meta));
    manifest.engines = { bb: ">=0.47.0 <1.0.0" };
    metadata({ artifactFormatVersion: 1 });
    expect(packedFrontendProblems(root, manifest)).toEqual([]);
    metadata({ artifactFormatVersion: 2 });
    expect(packedFrontendProblems(root, manifest).join()).toContain("engines.bb");

    const chunks = ["chunks/shared.js", "chunks/page.js"];
    metadata({ artifactFormatVersion: 2, entryChunks: [chunks[0]], chunks });
    manifest.engines.bb = ">=0.51.0 <1.0.0";
    const missing = packedFrontendProblems(root, manifest);
    expect(missing).toHaveLength(2);
    for (const chunk of chunks) {
      expect(missing.join()).toContain(chunk);
      writeFileSync(join(dist, chunk), "export {}");
    }
    expect(packedFrontendProblems(root, manifest)).toEqual([]);
    metadata({ chunks });
    manifest.engines.bb = ">=0.51.0 <1.0.0 || >=1.0.0";
    expect(packedFrontendProblems(root, manifest)).toEqual([]);
    manifest.engines.bb = ">=0.50.99";
    expect(packedFrontendProblems(root, manifest).join()).toContain("engines.bb");
    manifest.engines.bb = ">=0.52.1 <1.0.0 || >=0.50.0";
    expect(packedFrontendProblems(root, manifest).join()).toContain("engines.bb");
    delete manifest.engines;
    expect(packedFrontendProblems(root, manifest).join()).toContain("engines.bb");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("pluginPackageProblems", () => {
  test("accepts a package whose bb.* paths all survive into the tarball", () => {
    const { manifest, paths } = healthy();
    expect(pluginPackageProblems(manifest, paths)).toEqual([]);
  });

  // The bug this gate exists for: `bb.server` pointed at a source file the
  // `files` allowlist never shipped, so every tarball packed clean and
  // installed nowhere.
  test("rejects a bb.server that the files allowlist leaves out", () => {
    const { manifest, paths } = healthy();
    manifest.bb!.server = "./server.ts";

    const problems = pluginPackageProblems(manifest, paths);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("bb.server");
    expect(problems[0]).toContain("./server.ts");
    expect(problems[0]).toContain("files");
  });

  test("rejects a bb.host and its fixed artifacts when the tarball leaves them out", () => {
    const { manifest, paths } = healthy();
    manifest.bb!.host = "./host/host.ts";

    const problems = pluginPackageProblems(
      manifest,
      paths.filter((path) => !path.startsWith("dist/host")),
    );
    expect(problems).toHaveLength(3);
    expect(problems.join("\n")).toContain("bb.host");
    expect(problems.join("\n")).toContain("dist/host.js");
    expect(problems.join("\n")).toContain("dist/host.meta.json");
  });

  test("rejects missing branding, theme, and skills targets", () => {
    const { manifest, paths } = healthy();
    manifest.bb!.themes = [{ id: "example", css: "./themes/example.css" }];

    const problems = pluginPackageProblems(
      manifest,
      paths.filter((path) => path !== "assets/logo-dark.svg" && !path.startsWith("skills/")),
    );

    expect(problems).toHaveLength(3);
    expect(problems.join("\n")).toContain("bb.branding.logo.dark");
    expect(problems.join("\n")).toContain('bb.themes["example"].css');
    expect(problems.join("\n")).toContain("bb.skills");
  });

  test("accepts a host icon name, which is not a path in the package", () => {
    const { manifest, paths } = healthy();
    manifest.bb!.branding!.icon = "Bell";
    expect(pluginPackageProblems(manifest, paths)).toEqual([]);
  });

  test("requires the fixed dist files an npm install reads", () => {
    const { manifest, paths } = healthy();
    const problems = pluginPackageProblems(
      manifest,
      paths.filter((path) => path !== "dist/app.meta.json"),
    );
    expect(problems).toEqual([
      "the tarball has no dist/app.meta.json, which bb requires of an npm plugin",
    ]);
  });

  test("rejects dependencies the registry cannot serve", () => {
    const { manifest, paths } = healthy();
    manifest.dependencies = {
      good: "^1.2.3",
      aliased: "npm:other@^1",
      linked: "workspace:*",
      local: "file:../thing",
      cloned: "git+https://example.invalid/x.git",
      shorthand: "owner/repo#main",
    };
    manifest.peerDependencies = { peer: "link:../peer" };
    // devDependencies never reach an installer, so they are not checked.
    manifest.devDependencies = { tooling: "workspace:*" };

    const problems = pluginPackageProblems(manifest, paths);
    expect(problems).toHaveLength(5);
    expect(problems.join("\n")).not.toContain("dependencies.good");
    expect(problems.join("\n")).not.toContain("dependencies.aliased");
    expect(problems.join("\n")).not.toContain("devDependencies");
    expect(problems.join("\n")).toContain("peerDependencies.peer");
  });

  test("rejects a private manifest and missing publish metadata", () => {
    const { manifest, paths } = healthy();
    manifest.private = true;
    delete manifest.description;
    delete manifest.repository;
    delete manifest.author;
    delete manifest.publishConfig;

    const problems = pluginPackageProblems(manifest, paths).join("\n");
    expect(problems).toContain('"private": true');
    expect(problems).toContain("no description");
    expect(problems).toContain("no repository");
    expect(problems).toContain("no author");
    expect(problems).toContain("publishConfig.access");
  });

  test("accepts the allowlisted licence expressions and nothing else", () => {
    const { manifest, paths } = healthy();
    for (const license of ALLOWED_LICENSES) {
      manifest.license = license;
      expect(pluginPackageProblems(manifest, [...paths, "THIRD_PARTY_NOTICES.md"])).toEqual([]);
    }
    manifest.license = "BSD-3-Clause";
    expect(pluginPackageProblems(manifest, paths).join("\n")).toContain("BSD-3-Clause");
  });

  test("accepts a standalone Apache license without compound-license notices", () => {
    const { manifest, paths } = healthy();
    manifest.license = "Apache-2.0";
    expect(pluginPackageProblems(manifest, paths)).toEqual([]);
  });

  test("a licence beyond MIT has to ship the terms it adds", () => {
    const { manifest, paths } = healthy();
    manifest.license = "MIT AND PolyForm-Shield-1.0.0";
    expect(pluginPackageProblems(manifest, paths)).toEqual([
      'licence "MIT AND PolyForm-Shield-1.0.0" adds terms beyond MIT, but the tarball carries no THIRD_PARTY_NOTICES.md stating them',
    ]);
  });

  test("keeps rejecting forbidden paths and a tarball with no LICENSE", () => {
    const { manifest, paths } = healthy();
    const problems = pluginPackageProblems(manifest, [
      ...paths.filter((path) => path !== "LICENSE"),
      "assets/font.woff2",
      "dist/app.js.map",
      "skills/.env",
      "skills/x/__pycache__/y.pyc",
      "node_modules/dep/index.js",
    ]).join("\n");
    expect(problems).toContain("assets/font.woff2");
    expect(problems).toContain("dist/app.js.map");
    expect(problems).toContain("skills/.env");
    expect(problems).toContain("__pycache__");
    expect(problems).toContain("node_modules");
    expect(problems).toContain("no LICENSE");
  });
});

describe("bbTargets", () => {
  test("strips a trailing /* from a skills root the way bb does", () => {
    const targets = bbTargets({
      name: "@smsunarto/bb-plugin-example",
      bb: { server: "./dist/server.js", skills: ["skills/*"] },
    });
    expect(targets).toContainEqual({
      label: "bb.skills",
      entry: "skills/*",
      tree: true,
    });
    // Explicitly: the "/*" must not be looked for as a literal file name.
    expect(
      pluginPackageProblems(
        {
          name: "@smsunarto/bb-plugin-example",
          license: "MIT",
          files: ["dist/"],
          description: "x",
          repository: "x",
          author: "x",
          publishConfig: { access: "public" },
          bb: { server: "./dist/server.js", skills: ["skills/*"] },
        },
        ["LICENSE", "dist/server.js", "dist/server.meta.json", "skills/a/SKILL.md"],
      ),
    ).toEqual([]);
  });
});

describe("nonRegistryProtocol", () => {
  test("names the protocol of a spec npm cannot resolve from the registry", () => {
    expect(nonRegistryProtocol("^1.2.3")).toBeNull();
    expect(nonRegistryProtocol("latest")).toBeNull();
    expect(nonRegistryProtocol(">=1.0.0 <2.0.0")).toBeNull();
    expect(nonRegistryProtocol("npm:other@^1")).toBeNull();
    expect(nonRegistryProtocol("workspace:*")).toBe("workspace");
    expect(nonRegistryProtocol("catalog:")).toBe("catalog");
    expect(nonRegistryProtocol("file:./vendor/stub")).toBe("file");
    expect(nonRegistryProtocol("link:../peer")).toBe("link");
    expect(nonRegistryProtocol("portal:../peer")).toBe("portal");
    expect(nonRegistryProtocol("git+ssh://git@host/x.git")).toBe("git+ssh");
    expect(nonRegistryProtocol("github:owner/repo")).toBe("github");
    expect(nonRegistryProtocol("../sibling")).toBe("path");
    expect(nonRegistryProtocol("owner/repo")).toBe("github shorthand");
  });
});

test("bundled runtime dependencies must carry their manifest and cannot hide secrets or unrelated packages", () => {
  const { manifest, paths } = healthy();
  manifest.dependencies = { "private-helper": "workspace:*" };
  manifest.bundledDependencies = ["private-helper"];
  expect(
    pluginPackageProblems(manifest, paths).some((problem) =>
      problem.includes("no packed package.json"),
    ),
  ).toBe(true);
  const bundled = [
    ...paths,
    "node_modules/private-helper/package.json",
    "node_modules/private-helper/index.ts",
  ];
  expect(pluginPackageProblems(manifest, bundled)).toEqual([]);
  expect(
    pluginPackageProblems(manifest, [...bundled, "node_modules/unrelated/index.js"]),
  ).not.toEqual([]);
  expect(
    pluginPackageProblems(manifest, [...bundled, "node_modules/private-helper/.env"]),
  ).not.toEqual([]);
});

test("packed dependency traversal verifies exports and follows only shipped runtime dependencies", () => {
  const root = mkdtempSync(join(tmpdir(), "bb-pack-test-"));
  try {
    for (const name of ["helper", "child", "unrelated"])
      mkdirSync(join(root, "node_modules", name), { recursive: true });
    writeFileSync(
      join(root, "node_modules/helper/package.json"),
      JSON.stringify({ name: "helper", exports: "./index.ts", dependencies: { child: "1.0.0" } }),
    );
    writeFileSync(
      join(root, "node_modules/child/package.json"),
      JSON.stringify({ name: "child", exports: "./index.ts" }),
    );
    const manifest = { name: "example", bundledDependencies: ["helper"] };
    expect(() => bundledDependencyRoots(root, manifest)).toThrow("Missing bundled export");
    writeFileSync(join(root, "node_modules/helper/index.ts"), "export {};\n");
    writeFileSync(join(root, "node_modules/child/index.ts"), "export {};\n");
    expect(bundledDependencyRoots(root, manifest).sort()).toEqual([
      "node_modules/child",
      "node_modules/helper",
    ]);
    writeFileSync(
      join(root, "node_modules/child/package.json"),
      JSON.stringify({
        name: "child",
        exports: { ".": { source: "./src/index.ts", default: "./index.ts" } },
      }),
    );
    expect(bundledDependencyRoots(root, manifest)).toContain("node_modules/child");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("packed source fallback rejects an omitted transitive relative import", () => {
  const root = mkdtempSync(join(tmpdir(), "bb-source-pack-"));
  try {
    writeFileSync(join(root, "server.ts"), 'import { helper } from "./helper.js";\n');
    expect(
      sourceClosureProblems(root, { name: "example", bb: { server: "./server.ts" } }, [
        "server.ts",
      ]),
    ).toEqual([
      '"server.ts" imports "./helper.js", which is missing from the packed source closure',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bundled CommonJS main entries support extension resolution and reject omissions", () => {
  const root = mkdtempSync(join(tmpdir(), "bb-main-pack-"));
  try {
    mkdirSync(join(root, "node_modules/helper"), { recursive: true });
    writeFileSync(
      join(root, "node_modules/helper/package.json"),
      JSON.stringify({ name: "helper", main: "./index" }),
    );
    const manifest = { name: "example", bundledDependencies: ["helper"] };
    expect(() => bundledDependencyRoots(root, manifest)).toThrow("Missing bundled main");
    writeFileSync(join(root, "node_modules/helper/index.js"), "module.exports = {};\n");
    expect(bundledDependencyRoots(root, manifest)).toEqual(["node_modules/helper"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
