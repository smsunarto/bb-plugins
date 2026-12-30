import { expect, test } from "vite-plus/test";
import { reconcileDotenv } from "../src/shared/dotenv.ts";

test("rewrites in place, keeps export and trailing comments, appends new names", () => {
  const before = "export A=\"old\" # keep me\nB=x#not-a-comment\nC='q # inside'\n";
  const result = reconcileDotenv(before, { A: "new", B: "y", D: "it's" });
  expect(result.content).toBe("export A='new' # keep me\nB='y'\nC='q # inside'\nD=\"it's\"\n");
  expect(result).toMatchObject({ added: 1, updated: 2, unchanged: 0 });
});

test("keeps the comment gap on an empty assignment and leaves literal hashes alone", () => {
  const content = "A=  # keep\r\n  export B =   # next\r\nC=\t# tab\r\nD=#literal";
  const values = { A: "one", B: "two", C: "three", D: "four" };
  const result = reconcileDotenv(content, values);
  expect(result.content).toBe(
    "A='one'  # keep\r\n  export B = 'two'  # next\r\nC='three'\t# tab\r\nD='four'",
  );
  expect(reconcileDotenv(result.content, values)).toEqual({
    content: result.content,
    added: 0,
    updated: 0,
    unchanged: 4,
  });
});

test("refuses duplicates and multiline quoted values", () => {
  expect(() => reconcileDotenv("A=1\nA=2\n", { A: "x" })).toThrow("duplicate");
  expect(() => reconcileDotenv('A="line\n', { A: "x" })).toThrow("multiline");
});
