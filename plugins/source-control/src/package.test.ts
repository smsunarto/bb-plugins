import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";

test("the plugin imports only the public Plugin SDK, zod, Node, Pierre, sonner, Effect and its instructions on the server, smol-toml on the host and its own files", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const scan = await experimental_scanPublicSdkOnly(root, {
    // A public SDK subpath the scanner does not list by default; gitbutler and code-review use it too.
    allow: [
      /^@get-bb\/plugin-sdk\/process$/,
      /^@testing-library\//,
      // Parses the built stylesheet in css.test.ts.
      /^lightningcss$/,
      // Renders the rewritten pull request text as Markdown in guided.test.tsx.
      /^markdown-it$/,
      /^react(\/jsx-runtime)?$/,
      // The vendored responsive overlay flushes a sync render; bb provides react-dom.
      /^react-dom$/,
      // bb's runtime provides Pierre's diff renderer to plugin apps, as for gitbutler.
      /^@pierre\/diffs(\/react)?$/,
      // bb's runtime shims sonner to its own toaster: the merge toast.
      /^sonner$/,
      // The server's Effect runtime; layering.test.ts keeps both out of every other layer.
      /^effect$/,
      /^@bb-plugins\/effect-bridge$/,
      // The review prompts and the findings tool's text, read from instructions/ on the server.
      /^@bb-plugins\/instructions$/,
      // Other plugins' asks to open a pull request's Review (pr-links.ts).
      /^@bb-plugins\/review-request(\/pull-request-url)?$/,
      // Review playbooks' frontmatter, read by `bb review playbook` on the server.
      /^yaml$/,
      // Shared UI kit components, hooks, and helpers from @bb-plugins/ui, plus direct Radix dialog in fix-dialog.tsx.
      /^@bb-plugins\/ui\//,
      /^@radix-ui\/react-dialog$/,
    ],
  });
  // Test-only exceptions, each scoped to its file; production files under src/ stay checked.
  const exempt: Record<string, readonly string[]> = {
    // Shared app test harness.
    "test/review-harness.ts": ["@get-bb/plugin-sdk/testing/app"],
    // The shared check of what a surface shows before its reads answer.
    "src/app/page/unanswered.test.tsx": ["@bb-plugins/testing/unanswered"],
    "src/app/unanswered.test.tsx": ["@bb-plugins/testing/unanswered"],
    "src/app/page/unanswered-files.test.tsx": ["@bb-plugins/testing/unanswered"],
    // Root dev tools: measure layout in Chromium with compiled Tailwind.
    "test/compile-css.ts": ["tailwindcss"],
    "src/app/page/file-tree-layout.test.tsx": ["playwright-core", "@bb-plugins/testing/browser"],
    "test/file-tree-entry.tsx": ["react-dom/client"],
    "src/app/card-size.test.tsx": ["playwright-core"],
    "src/app/composer-strip-hold.test.tsx": ["playwright-core"],
    "src/app/composer-strip-layout.test.tsx": ["playwright-core"],
    "src/app/changes-tab-layout.test.tsx": ["playwright-core"],
  };
  const violations = scan.violations.filter(({ file, reason, specifier }) => {
    const path = file.replaceAll("\\", "/");
    if (
      path === "vite.config.ts" &&
      reason === "outside-package" &&
      specifier === "../../vite.package.config.ts"
    )
      return false;
    if (reason !== "outside-allowlist") return true;
    if (specifier === "vite-plus/test" && (path.includes(".test.") || path.startsWith("test/")))
      return false;
    return !exempt[path]?.includes(specifier);
  });
  expect(violations).toEqual([]);
  expect(scan.privateDependencies).toEqual([]);
});
