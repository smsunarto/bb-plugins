/**
 * Deterministic classification of changed files into review categories so large
 * diffs surface hand-written code first, keep tests expanded right after code,
 * and fold generated output, test data, and unchanged renames by default.
 */
import { z } from "zod";

export const FILE_CATEGORIES = ["code", "test", "docs", "testdata", "generated"] as const;
export type FileCategory = (typeof FILE_CATEGORIES)[number];

export const FILE_CATEGORY_LABEL: Record<FileCategory, string> = {
  code: "Code",
  test: "Tests",
  docs: "Docs",
  testdata: "Test data",
  generated: "Generated",
};

export const FILE_CATEGORY_GROUP_TITLE: Record<FileCategory, string> = {
  code: "Code",
  test: "Tests",
  docs: "Docs",
  testdata: "Test data",
  generated: "Generated files and lockfiles",
};

export type ClassifiableFile = {
  path: string;
  kind?: string;
  additions?: number;
  deletions?: number;
  /** From `.gitattributes` `linguist-generated`: true forces generated, false overrides heuristics. */
  generated?: boolean;
};

export type SizedClassifiableFile = ClassifiableFile & {
  additions: number;
  deletions: number;
};

export const categoryStatSchema = z
  .object({
    files: z.number().int().nonnegative(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  })
  .strict();
export type CategoryStat = z.infer<typeof categoryStatSchema>;

export const categoryCountsSchema = z
  .object({
    code: categoryStatSchema,
    test: categoryStatSchema,
    docs: categoryStatSchema,
    testdata: categoryStatSchema,
    generated: categoryStatSchema,
  })
  .strict();
export type CategoryCounts = z.infer<typeof categoryCountsSchema>;

const LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "Gemfile.lock",
  "poetry.lock",
  "uv.lock",
  "composer.lock",
  "go.sum",
  "flake.lock",
  "packages.lock.json",
  "Podfile.lock",
  "Package.resolved",
]);

const GENERATED_PATTERNS = [
  /\.min\.(js|mjs|cjs|css)$/i,
  /\.generated\./i,
  /\.gen\.[^/]+$/i,
  /\.pb\.[^/]+$/i,
  /\.grpc\.[^/]+$/i,
  /_pb2\.py$/i,
  /\.g\.cs$/i,
  /\.designer\.cs$/i,
  /(^|\/)(dist|vendor|__generated__|generated|proto\/gen|gen\/proto)\//i,
  /\.map$/i,
];

const TESTDATA_PATTERNS = [
  /(^|\/)(testdata|__snapshots__|__fixtures__|fixtures|goldens|corpus)\//i,
  /\.(snap|golden)$/i,
];

const TEST_PATTERNS = [
  /_test\.go$/,
  /(^|\/)test_[^/]+\.py$/,
  /_test\.py$/,
  /\.(test|spec)\.[^/]+$/i,
  /(Test|Tests|Spec)\.(cs|java|kt|scala|swift|cpp|cc|cxx|rs|rb|php)$/i,
  /(^|\/)(__tests__|tests|test)\//i,
  /(^|\/)[^/]+\.(Tests|Test)\//i,
];

const DOCS_PATTERNS = [
  /\.(md|mdx|rst|adoc)$/i,
  /(^|\/)(README|CHANGELOG|LICENSE|CONTRIBUTING)(\.[^/]+)?$/i,
];

export function matchesGeneratedPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return LOCKFILES.has(name) || GENERATED_PATTERNS.some((pattern) => pattern.test(path));
}

export function matchesTestDataPath(path: string): boolean {
  return TESTDATA_PATTERNS.some((pattern) => pattern.test(path));
}

export function matchesTestPath(path: string): boolean {
  return TEST_PATTERNS.some((pattern) => pattern.test(path));
}

export function matchesDocsPath(path: string): boolean {
  return DOCS_PATTERNS.some((pattern) => pattern.test(path));
}

/** A rename with zero line changes: folded by default so bulk moves do not bury real edits. */
export function isPureRename(file: ClassifiableFile): boolean {
  return file.kind === "renamed" && file.additions === 0 && file.deletions === 0;
}

/**
 * Classifies one file into its review category.
 *
 * Precedence:
 * 1. Explicit `.gitattributes` `linguist-generated=true` -> `generated`
 * 2. Test data fixtures/goldens/snapshots -> `testdata`
 * 3. Generated path heuristics (skipped when `linguist-generated=false`) -> `generated`
 * 4. Tests -> `test`
 * 5. Docs -> `docs`
 * 6. Everything else -> `code`
 */
export function classifyFile(fileOrPath: string | ClassifiableFile): FileCategory {
  if (typeof fileOrPath === "string") return classifyFile({ path: fileOrPath });
  if (fileOrPath.generated === true) return "generated";
  if (matchesTestDataPath(fileOrPath.path)) return "testdata";
  if (fileOrPath.generated !== false && matchesGeneratedPath(fileOrPath.path)) return "generated";
  if (matchesTestPath(fileOrPath.path)) return "test";
  if (matchesDocsPath(fileOrPath.path)) return "docs";
  return "code";
}

/** Nonempty categories in reading order, preserving input order within each. */
export function groupByCategory<F extends ClassifiableFile>(files: readonly F[]) {
  const buckets = new Map<FileCategory, F[]>();
  for (const file of files) {
    const category = classifyFile(file);
    let list = buckets.get(category);
    if (!list) {
      list = [];
      buckets.set(category, list);
    }
    list.push(file);
  }
  return FILE_CATEGORIES.flatMap((category) => {
    const list = buckets.get(category);
    return list ? [{ category, files: list }] : [];
  });
}

/**
 * Generated files, test data, and pure zero-diff renames start folded.
 * Code, Tests, and Docs with line changes start expanded.
 */
export function startsCollapsedFile(fileOrPath: string | ClassifiableFile): boolean {
  const category = classifyFile(fileOrPath);
  if (category === "generated" || category === "testdata") return true;
  return typeof fileOrPath !== "string" && isPureRename(fileOrPath);
}

/** Reviewable files are those that start expanded (code, tests, docs, excluding pure renames). */
export function isReviewableFile(file: ClassifiableFile): boolean {
  return !startsCollapsedFile(file);
}

/** Hand-written production code files excluding pure zero-diff renames. */
export function isCodeFile(file: ClassifiableFile): boolean {
  return classifyFile(file) === "code" && !isPureRename(file);
}

export function emptyCategoryCounts(): CategoryCounts {
  return {
    code: { files: 0, additions: 0, deletions: 0 },
    test: { files: 0, additions: 0, deletions: 0 },
    docs: { files: 0, additions: 0, deletions: 0 },
    testdata: { files: 0, additions: 0, deletions: 0 },
    generated: { files: 0, additions: 0, deletions: 0 },
  };
}

export function summarizeFilesByCategory(files: readonly SizedClassifiableFile[]): CategoryCounts {
  const counts = emptyCategoryCounts();
  for (const file of files) {
    const stat = counts[classifyFile(file)];
    stat.files += 1;
    stat.additions += file.additions;
    stat.deletions += file.deletions;
  }
  return counts;
}

export function addCategoryCounts(a: CategoryCounts, b: CategoryCounts): CategoryCounts {
  const out = emptyCategoryCounts();
  for (const cat of FILE_CATEGORIES) {
    out[cat] = {
      files: a[cat].files + b[cat].files,
      additions: a[cat].additions + b[cat].additions,
      deletions: a[cat].deletions + b[cat].deletions,
    };
  }
  return out;
}

/** Reason a file starts folded, for compact badges on collapsed cards. */
export function collapsedReason(file: ClassifiableFile): string | null {
  const category = classifyFile(file);
  if (category === "generated") return "Generated";
  if (category === "testdata") return "Test data";
  if (isPureRename(file)) return "Renamed";
  return null;
}
