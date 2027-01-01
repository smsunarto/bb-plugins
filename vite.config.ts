import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import { cachedLibraries, tests } from "./vite.package.config.ts";

import { BROWSER_TESTS, testProjects } from "./scripts/test-projects.ts";

const packageBoundaries = [
  {
    regex: "^@bb-plugins/ui$|^@bb-plugins/[^/]+/(src|dist)(/|$)|^(\\.\\./)+packages/",
    message: "Use the library's public subpath, such as @bb-plugins/ui/button.",
  },
  {
    regex: "^@smsunarto/bb-plugin-|^(\\.\\./)+plugins/",
    message:
      "Use a shared library or the BB SDK between plugins. Direct plugin imports belong only in tests.",
  },
];
const testsOnly = [
  "**/*.test.{ts,tsx,js,mjs}",
  "**/*.spec.{ts,tsx}",
  "**/{test,tests,__tests__}/**",
];

const selected = await testProjects(import.meta.dirname);

export default defineConfig({
  run: {
    cache: { scripts: false },
    tasks: {
      "test:cached": {
        dependsOn: cachedLibraries.map((name) => "@bb-plugins/" + name + "#test:unit"),
        command:
          "vp test run " + cachedLibraries.map((name) => "--project '!" + name + "'").join(" "),
        cache: false,
      },
      "link-ui": { command: "bun scripts/link-ui-package.ts", cache: false },
    },
  },
  test: {
    ...tests,
    projects: [
      ...(selected
        ? [...selected].filter((id) => id !== "repository")
        : ["plugins/*/vite.config.ts", "packages/*/vite.config.ts", "vite.browser.config.ts"]),
      ...(!selected || selected.has("repository")
        ? [
            {
              extends: true as const,
              test: {
                name: "repository",
                include: ["scripts/*.test.ts"],
                exclude: [BROWSER_TESTS],
              },
            },
          ]
        : []),
    ],
  },
  staged: {
    "*.{js,jsx,ts,tsx}": "vp lint --no-error-on-unmatched-pattern",
    "*.{css,html,js,json,jsonc,jsx,md,mdx,toml,ts,tsx,yaml,yml}":
      "vp fmt --check --no-error-on-unmatched-pattern",
  },
  lint: {
    plugins: ["typescript", "oxc", "unicorn", "import", "promise", "react", "jsx-a11y"],
    jsPlugins: [
      "oxlint-plugin-complexity",
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
    categories: {
      correctness: "error",
      perf: "error",
      suspicious: "warn",
      pedantic: "off",
      style: "off",
      restriction: "off",
    },
    env: {
      builtin: true,
      es2024: true,
      node: true,
      browser: true,
    },
    ignorePatterns: [
      "**/dist/**",
      "**/node_modules/**",
      "**/vendor/**",
      "**/generated/**",
      // Code examples shown in the gallery, including intentionally incomplete snippets.
      "plugins/genui/gallery/data/retry.ts",
      "plugins/genui/gallery/data/src/mapMath.ts",
      "**/*.d.ts",
    ],
    rules: {
      "complexity/complexity": [
        "warn",
        {
          cyclomatic: 18,
          cognitive: 20,
        },
      ],
      "no-console": "off",
      "typescript/no-explicit-any": "off",
      "react/react-in-jsx-scope": "off",
      "react/no-array-index-key": "warn",
      "no-await-in-loop": "off",
      "no-underscore-dangle": "off",
      "no-shadow": "off",
      "unicorn/consistent-function-scoping": "off",
      "unicorn/no-array-sort": "off",
      "unicorn/no-array-reverse": "off",
      "import/no-unassigned-import": "off",
      "unicorn/prefer-node-protocol": "error",
      "import/no-duplicates": "error",
      "promise/no-return-wrap": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
      // The previous gate ran without type information. Report the new type-aware
      // findings as warnings while retaining blocking compiler diagnostics.
      "typescript/await-thenable": "warn",
      "typescript/no-base-to-string": "warn",
      "typescript/no-floating-promises": "warn",
      "typescript/no-implied-eval": "warn",
      "typescript/no-meaningless-void-operator": "warn",
      "typescript/no-misused-spread": "warn",
      "typescript/no-redundant-type-constituents": "warn",
      "typescript/no-useless-default-assignment": "warn",
      "typescript/require-array-sort-compare": "warn",
      "typescript/restrict-template-expressions": "warn",
      "typescript/unbound-method": "warn",
    },
    overrides: [
      // Existing React compiler findings after the Oxlint upgrade.
      {
        files: [
          "plugins/captain/src/app/item-text.tsx",
          "plugins/source-control/src/app/page/files-view.tsx",
          "packages/markdown-editor/src/editor.tsx",
        ],
        rules: {
          "react/immutability": "warn",
          "react/refs": "warn",
          "react/set-state-in-effect": "warn",
          "react/preserve-manual-memoization": "warn",
        },
      },
      {
        files: ["**/*.test.ts", "**/*.test.tsx", "**/test/**"],
        rules: {
          "typescript/no-non-null-assertion": "off",
          "require-yield": "off",
        },
      },
      {
        files: ["packages/ui/src/**"],
        rules: {
          "jsx-a11y/prefer-tag-over-role": "off",
          "jsx-a11y/interactive-supports-focus": "off",
          "react/refs": "off",
          "react/no-object-type-as-default-prop": "off",
        },
      },
      {
        files: ["plugins/scott-tasks/**"],
        rules: {
          "no-control-regex": "off",
          "jsx-a11y/click-events-have-key-events": "off",
          "jsx-a11y/control-has-associated-label": "off",
          "jsx-a11y/no-autofocus": "off",
          "jsx-a11y/no-noninteractive-element-interactions": "off",
          "jsx-a11y/no-noninteractive-element-to-interactive-role": "off",
          "jsx-a11y/no-static-element-interactions": "off",
          "jsx-a11y/prefer-tag-over-role": "off",
          "oxc/no-map-spread": "off",
          "typescript/no-non-null-asserted-optional-chain": "off",
          "unicorn/no-new-array": "off",
        },
      },
      {
        files: [
          "plugins/genui/gallery/data/src/mapMath.ts",
          "plugins/genui/scripts/scroll-jitter.mjs",
        ],
        rules: {
          "jsx-a11y/aria-role": "warn",
          "jsx-a11y/click-events-have-key-events": "warn",
          "jsx-a11y/control-has-associated-label": "warn",
          "jsx-a11y/interactive-supports-focus": "warn",
          "jsx-a11y/media-has-caption": "warn",
          "jsx-a11y/no-autofocus": "warn",
          "jsx-a11y/no-noninteractive-element-interactions": "warn",
          "jsx-a11y/no-noninteractive-tabindex": "warn",
          "jsx-a11y/no-static-element-interactions": "warn",
          "jsx-a11y/prefer-tag-over-role": "warn",
          "jsx-a11y/role-supports-aria-props": "warn",
          "no-control-regex": "warn",
          "no-unsafe-optional-chaining": "warn",
          "no-unused-vars": "warn",
          "oxc/erasing-op": "warn",
          "oxc/no-map-spread": "warn",
          "promise/no-callback-in-promise": "warn",
          "react-hooks/exhaustive-deps": "warn",
          "react/globals": "warn",
          "react/immutability": "warn",
          "react/jsx-key": "warn",
          "react/jsx-no-constructed-context-values": "warn",
          "react/no-did-update-set-state": "warn",
          "react/no-object-type-as-default-prop": "warn",
          "react/preserve-manual-memoization": "warn",
          "react/purity": "warn",
          "react/refs": "warn",
          "react/set-state-in-effect": "warn",
          "unicorn/no-new-array": "warn",
          "unicorn/no-thenable": "warn",
          "unicorn/no-useless-spread": "warn",
          "unicorn/prefer-array-find": "warn",
          "unicorn/prefer-string-starts-ends-with": "warn",
        },
      },
      {
        files: ["plugins/gtd-sidebar/app/**"],
        rules: {
          "jsx-a11y/click-events-have-key-events": "off",
          "jsx-a11y/control-has-associated-label": "off",
          "jsx-a11y/no-autofocus": "off",
          "jsx-a11y/no-noninteractive-element-interactions": "off",
          "jsx-a11y/no-static-element-interactions": "off",
          "jsx-a11y/prefer-tag-over-role": "off",
          "jsx-a11y/anchor-is-valid": "off",
          "oxc/no-map-spread": "off",
          "react/immutability": "off",
          "react/jsx-no-constructed-context-values": "off",
          "react/no-object-type-as-default-prop": "off",
          "react/refs": "off",
          "react/set-state-in-effect": "off",
          "unicorn/no-useless-spread": "off",
          "eslint/no-unused-vars": "off",
        },
      },
      {
        files: ["plugins/**", "packages/**"],
        excludeFiles: testsOnly,
        rules: { "eslint/no-restricted-imports": ["error", { patterns: packageBoundaries }] },
      },
      {
        files: [
          "plugins/*/{app,host,src/app,src/host}.{ts,tsx,js,jsx}",
          "plugins/*/{app,host,ui,src/app,src/host,src/ui}/**",
          "packages/{ui,header-bar,markdown-editor,video-player}/src/**",
        ],
        excludeFiles: testsOnly,
        rules: {
          "eslint/no-restricted-imports": [
            "error",
            {
              patterns: [
                ...packageBoundaries,
                {
                  group: ["effect", "effect/*", "@bb-plugins/effect-bridge"],
                  message:
                    "Effect belongs in the plugin server. Keep the app and host independent.",
                },
              ],
            },
          ],
        },
      },
    ],
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  fmt: {
    printWidth: 100,
    sortPackageJson: false,
    ignorePatterns: [
      "**/dist/**",
      "**/vendor/**",
      ".agents/skills/shadcn/**",
      "**/*.d.ts",
      "**/*.template.css",
      "**/generated/**",
      "packages/video-player/src/player.ts",
      "plugins/slopcop/skills/slopcop/references/appendix.md",
      "plugins/slopcop/skills/slopcop/references/review_profile.md",
      "plugins/monokai/themes/**",
      "plugins/gtd-sidebar/CHANGELOG.md",
      "plugins/monokai/CHANGELOG.md",
      "plugins/genui/docs/architecture.md",
      "plugins/genui/gallery/app/cache.html",
      "plugins/genui/gallery/app/catch.html",
      "plugins/genui/gallery/data/acceptance/coil-gate.json",
      "plugins/genui/gallery/data/acceptance/coil/viewport-lifecycle.json",
      "plugins/genui/gallery/data/activity.json",
      "plugins/genui/gallery/data/deploys.json",
      "plugins/genui/gallery/data/github-release.json",
      "plugins/genui/gallery/data/hyperfine-startup.json",
      "plugins/genui/gallery/data/python-org-trace.json",
      "plugins/genui/gallery/data/python-org.har",
      "plugins/genui/gallery/data/src/mapMath.ts",
      "plugins/genui/gallery/data/vitest-bench.json",
      "plugins/genui/gallery/data/vitest-report.json",
      "plugins/genui/scripts/gallery-shot.mjs",
      "plugins/genui/scripts/readme-media.mjs",
      "plugins/genui/scripts/scroll-jitter.mjs",
      "plugins/genui/test-setup.ts",
      "plugins/genui/tsconfig.json",
      "plugins/genui/instructions/app-guide.md",
      "plugins/genui/instructions/code-work.md",
      "plugins/genui/instructions/inline-ui.md",
      "plugins/genui/instructions/tools/check_ui.md",
    ],
  },
});
