import { build } from "vite-plus";

interface BrowserOptions {
  alias?: Record<string, string>;
  define?: Record<string, string>;
  format?: "iife" | "es";
  minify?: boolean;
  stub?: { specifier: string; source: string };
}

/** Bundle a Playwright page without writing files under the plugin. */
export async function browserFixture(entry: string, options: BrowserOptions = {}) {
  const { stub } = options;
  const result = await build({
    configFile: false,
    resolve: { alias: options.alias },
    // Vitest sets NODE_ENV=test. Production React does not export jsxDEV.
    oxc: {
      jsx: {
        development:
          options.define?.["process.env.NODE_ENV"] === '"test"' ||
          options.define?.["process.env.NODE_ENV"] === '"development"',
      },
    },
    logLevel: "error",
    define: { "process.env.NODE_ENV": '"production"', ...options.define },
    plugins: stub
      ? [
          {
            name: "fixture-stub",
            enforce: "pre",
            resolveId(source) {
              if (source === stub.specifier) return entry + ".stub.js";
            },
            load(id) {
              if (id === entry + ".stub.js") return stub.source;
            },
          },
        ]
      : [],
    build: {
      lib: { entry, name: "Fixture", formats: [options.format ?? "iife"] },
      write: false,
      minify: options.minify ?? false,
      rolldownOptions: { output: { codeSplitting: false } },
    },
  });
  for (const bundle of Array.isArray(result) ? result : [result]) {
    if (!("output" in bundle)) continue;
    const chunk = bundle.output.find((item) => item.type === "chunk" && item.isEntry);
    if (chunk?.type !== "chunk") continue;
    const css = bundle.output
      .flatMap((file) =>
        file.type === "asset" && file.fileName.endsWith(".css")
          ? [typeof file.source === "string" ? file.source : new TextDecoder().decode(file.source)]
          : [],
      )
      .join("\n");
    return { script: chunk.code, css };
  }
  throw new Error("Missing browser fixture entry: " + entry);
}

/** One self-contained script for Playwright's addScriptTag or a script in page markup. */
export async function browserScript(entry: string, options: BrowserOptions = {}): Promise<string> {
  return (await browserFixture(entry, options)).script;
}
