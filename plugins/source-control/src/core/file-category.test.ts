import { describe, expect, test } from "vite-plus/test";
import {
  classifyFile,
  collapsedReason,
  isCodeFile,
  isPureRename,
  isReviewableFile,
  startsCollapsedFile,
  summarizeFilesByCategory,
} from "./file-category.ts";

describe("classifyFile", () => {
  test.each([
    ["pkg/cardinal/world.go", "code"],
    ["clients/csharp/src/WorldEngine.Cardinal/StateMirror.cs", "code"],
    ["clients/golden/client.go", "code"],
    ["pkg/cardinal/world_test.go", "test"],
    ["cli/commands/gen/cmd_internal_test.go", "test"],
    ["clients/csharp/tests/WorldEngine.Cardinal.Tests/AllocationTests.cs", "test"],
    ["clients/csharp/tests/WorldEngine.Cardinal.Tests/FakeShard.cs", "test"],
    ["src/app/page/files-view.test.tsx", "test"],
    ["tests/test_runner.py", "test"],
    ["README.md", "docs"],
    ["cli/DEVELOPER.md", "docs"],
    [".agents/skills/cardinal-migration/SKILL.md", "docs"],
    ["cli/commands/gen/testdata/linked/wire.gen.go", "testdata"],
    ["clients/golden/corpus/rampage.golden", "testdata"],
    ["clients/csharp/tests/WorldEngine.Cardinal.Tests/fullstack-rampage.golden", "testdata"],
    ["src/__snapshots__/card.test.tsx.snap", "testdata"],
    ["proto/gen/csharp/WorldEngine/Proto/Cardinal/V2/Debug.cs", "generated"],
    ["clients/csharp/samples/WorldEngine.Cardinal.Samples/Rampage/Combat.g.cs", "generated"],
    ["pkg/cardinal/wire.gen.go", "generated"],
    ["pkg/proto/cardinal.pb.go", "generated"],
    ["pnpm-lock.yaml", "generated"],
    ["dist/app.min.js", "generated"],
  ] as const)("%s -> %s", (path, expected) => {
    expect(classifyFile(path)).toBe(expected);
  });

  test("honors explicit linguist-generated overrides from .gitattributes", () => {
    expect(classifyFile({ path: "src/handwritten.ts", generated: true })).toBe("generated");
    expect(classifyFile({ path: "pkg/cardinal/wire.gen.go", generated: false })).toBe("code");
    expect(classifyFile({ path: "pkg/cardinal/wire_test.go", generated: true })).toBe("generated");
  });
});

describe("startsCollapsedFile and pure renames", () => {
  test("keeps Code, Tests, and Docs expanded; folds Generated, Test data, and pure renames", () => {
    expect(
      startsCollapsedFile({
        path: "pkg/cardinal/world.go",
        kind: "modified",
        additions: 10,
        deletions: 2,
      }),
    ).toBe(false);
    expect(
      startsCollapsedFile({
        path: "pkg/cardinal/world_test.go",
        kind: "added",
        additions: 50,
        deletions: 0,
      }),
    ).toBe(false);
    expect(
      startsCollapsedFile({ path: "README.md", kind: "modified", additions: 5, deletions: 1 }),
    ).toBe(false);
    expect(
      startsCollapsedFile({
        path: "pkg/cardinal/wire.gen.go",
        kind: "modified",
        additions: 50,
        deletions: 0,
      }),
    ).toBe(true);
    expect(
      startsCollapsedFile({
        path: "clients/golden/corpus/a.golden",
        kind: "added",
        additions: 50,
        deletions: 0,
      }),
    ).toBe(true);
    expect(
      startsCollapsedFile({
        path: "pkg/cardinal/moved.go",
        kind: "renamed",
        additions: 0,
        deletions: 0,
      }),
    ).toBe(true);
    expect(
      startsCollapsedFile({
        path: "pkg/cardinal/moved_and_edited.go",
        kind: "renamed",
        additions: 3,
        deletions: 1,
      }),
    ).toBe(false);
  });

  test("helpers identify pure renames, reviewable files, code files, and collapsed reasons", () => {
    const pureRename = { path: "src/a.ts", kind: "renamed", additions: 0, deletions: 0 };
    const code = { path: "src/b.ts", kind: "modified", additions: 4, deletions: 1 };
    const testFile = { path: "src/b.test.ts", kind: "added", additions: 20, deletions: 0 };
    const gen = { path: "src/b.gen.ts", kind: "modified", additions: 100, deletions: 50 };
    const data = { path: "testdata/sample.json", kind: "added", additions: 200, deletions: 0 };

    expect(isPureRename(pureRename)).toBe(true);
    expect(isReviewableFile(pureRename)).toBe(false);
    expect(isCodeFile(pureRename)).toBe(false);
    expect(collapsedReason(pureRename)).toBe("Renamed");

    expect(isReviewableFile(code)).toBe(true);
    expect(isCodeFile(code)).toBe(true);
    expect(collapsedReason(code)).toBeNull();

    expect(isReviewableFile(testFile)).toBe(true);
    expect(isCodeFile(testFile)).toBe(false);
    expect(collapsedReason(testFile)).toBeNull();

    expect(collapsedReason(gen)).toBe("Generated");
    expect(collapsedReason(data)).toBe("Test data");

    expect(summarizeFilesByCategory([pureRename, code, testFile, gen, data])).toEqual({
      code: { files: 2, additions: 4, deletions: 1 },
      test: { files: 1, additions: 20, deletions: 0 },
      docs: { files: 0, additions: 0, deletions: 0 },
      testdata: { files: 1, additions: 200, deletions: 0 },
      generated: { files: 1, additions: 100, deletions: 50 },
    });
  });
});
