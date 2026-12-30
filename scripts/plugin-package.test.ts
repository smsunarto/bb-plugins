// derivePluginId decides the id bb uses for routes, storage, and settings.
// If these scripts derive it differently from bb, they address
// plugins by a name bb never had — so this suite pins the shared rule and the
// invariant the rest of the repo leans on: directory name == plugin id.
import { describe, expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  derivePluginId,
  isPluginPackageName,
  unscopedPackageName,
  workspacePlugins,
} from "./plugin-package";

const ROOT = join(import.meta.dirname, "..");

describe("derivePluginId", () => {
  test("a scope changes nothing about the id", () => {
    expect(derivePluginId("bb-plugin-notify")).toBe("notify");
    expect(derivePluginId("@smsunarto/bb-plugin-notify")).toBe("notify");
    expect(derivePluginId("@smsunarto/bb-plugin-gh-stack")).toBe("gh-stack");
  });

  test("normalizes the way bb does", () => {
    expect(derivePluginId("@scope/BB-Plugin-Thing")).toBe("bb-plugin-thing");
    expect(derivePluginId("bb-plugin-My_Thing")).toBe("my-thing");
    expect(derivePluginId("plain")).toBe("plain");
    expect(() => derivePluginId("@scope/bb-plugin-")).toThrow();
  });
});

describe("isPluginPackageName", () => {
  test("matches the prefix after the scope, not before it", () => {
    expect(isPluginPackageName("bb-plugin-monokai")).toBe(true);
    expect(isPluginPackageName("@smsunarto/bb-plugin-monokai")).toBe(true);
    expect(isPluginPackageName("@bb-plugin-monokai/tool")).toBe(false);
    expect(isPluginPackageName("bb-plugins")).toBe(false);
    expect(isPluginPackageName(undefined)).toBe(false);
  });

  test("unscopedPackageName keeps an unscoped name whole", () => {
    expect(unscopedPackageName("bb-plugin-monokai")).toBe("bb-plugin-monokai");
    expect(unscopedPackageName("@smsunarto/bb-plugin-monokai")).toBe("bb-plugin-monokai");
  });
});

describe("the workspace", () => {
  const plugins = workspacePlugins(ROOT);

  test("holds plugin packages", () => {
    expect(plugins.length).toBeGreaterThan(0);
  });

  for (const plugin of plugins) {
    // plugin-icons.ts and every path in the docs key off the directory name,
    // while bb keys off the derived id. They have to agree or a rename silently
    // addresses the wrong plugin.
    test(`${plugin.directory} is named for the id bb derives from it`, () => {
      expect(plugin.id).toBe(plugin.directory);
    });

    test(`${plugin.directory} publishes under the @smsunarto scope`, () => {
      expect(plugin.name).toBe(`@smsunarto/bb-plugin-${plugin.directory}`);
    });

    // bb shows bb.name in Settings and the plugin list, and theme names in the
    // theme picker. Panel and slot titles that name the plugin follow it.
    test(`${plugin.directory} names itself in Title Case`, () => {
      const names = [
        plugin.manifest.bb?.name,
        ...(plugin.manifest.bb?.themes ?? []).map((theme) => theme.name),
      ];
      expect(names.filter((name) => !isTitleCase(name))).toEqual([]);
    });
  }
});

// Words that stay lowercase inside a Title Case name. "bb" is the product's
// own lowercase brand and may also lead the name, as in "bb Monokai".
const LOWERCASE_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "by",
  "for",
  "in",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

// Brands keep their own casing wherever they appear: "bb" stays lowercase,
// "GTD" and "UI" stay capitals. A word that matches one case-insensitively
// must match it exactly, so "Slopcop" or "BB Monokai" fails.
const BRANDS = new Map(
  ["bb", "GTD", "SlopCop", "T3", "UI"].map((brand) => [brand.toLowerCase(), brand]),
);

/** A nonblank name whose words are capitalized, minor words and brands aside. */
function isTitleCase(name: string | undefined): boolean {
  if (name === undefined || name.trim() === "") return false;
  return name
    .trim()
    .split(/\s+/)
    .every((word, index) => {
      const bare = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
      const brand = BRANDS.get(bare.toLowerCase());
      if (brand !== undefined) return bare === brand;
      if (bare === "" || /^[\p{Lu}\p{N}]/u.test(bare)) return true;
      return index > 0 && LOWERCASE_WORDS.has(bare);
    });
}

describe("isTitleCase", () => {
  test("accepts Title Case, brands and minor words", () => {
    for (const name of [
      "Agent Instructions",
      "bb Monokai",
      "GTD Sidebar (Capy List)",
      "Example Plugin+",
      "T3 Composer",
      "Plan for the Day",
      "Generative UI",
      "SlopCop",
    ]) {
      expect(isTitleCase(name)).toBe(true);
    }
  });

  test("rejects sentence case, misspelled brands and blank names", () => {
    for (const name of [
      "Agent instructions",
      "GTD Sidebar (inbox)",
      "the Plan",
      "Slopcop",
      "Gtd Sidebar",
      "Generative Ui",
      "BB Monokai",
      "",
      "  ",
      undefined,
    ]) {
      expect(isTitleCase(name)).toBe(false);
    }
  });
});

describe("catalogs", () => {
  test("the collection lists every marketplace plugin", () => {
    const collection = JSON.parse(readFileSync(join(ROOT, ".bb/plugins.json"), "utf8")) as {
      plugins: { name: string; source: string }[];
    };
    const marketplace = JSON.parse(readFileSync(join(ROOT, "marketplace.json"), "utf8")) as {
      plugins: { id: string }[];
    };
    const byName = new Map(collection.plugins.map((entry) => [entry.name, entry]));

    expect(marketplace.plugins.map((entry) => entry.id).filter((id) => !byName.has(id))).toEqual(
      [],
    );
    for (const entry of marketplace.plugins) {
      expect(byName.get(entry.id)?.source).toBe(`./plugins/${entry.id}`);
    }
  });

  test("the marketplace shows each plugin under the name bb shows", () => {
    const marketplace = JSON.parse(readFileSync(join(ROOT, "marketplace.json"), "utf8")) as {
      plugins: { id: string; displayName: string }[];
    };
    const names = new Map(
      workspacePlugins(ROOT).map((plugin) => [plugin.id, plugin.manifest.bb?.name]),
    );
    for (const entry of marketplace.plugins) {
      expect(`${entry.id}: ${entry.displayName}`).toBe(`${entry.id}: ${names.get(entry.id)}`);
    }
  });
});
