/** A change with many files, to scroll and drive in a real browser (file-tree-layout.test.tsx). */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { FileTree } from "../src/app/page/file-tree.tsx";
import { JumpList } from "../src/app/page/jump-list.tsx";
import { makeChangeFile } from "./builders.ts";

const count = Number(document.body.dataset.files);
/** 100 to a package, a third of them one folder further in, and one beside the packages. */
const files = Array.from({ length: count }, (_, index) =>
  makeChangeFile(
    `packages/p${String(Math.floor(index / 100)).padStart(2, "0")}/src/${index % 3 ? "" : "parts/"}file-${String(index).padStart(4, "0")}.ts`,
  ),
).concat(makeChangeFile("README.md"));

function Fixture() {
  const [current, setCurrent] = useState<string | null>(files[1]!.path);
  return (
    <>
      <FileTree files={files} current={current} onSelect={setCurrent} />
      <button type="button" onClick={() => setCurrent(files.at(-2)!.path)}>
        Read a far file
      </button>
    </>
  );
}

/** The file picker's list, which shrinks as one types. */
function Picker() {
  const [query, setQuery] = useState("");
  return (
    <div style={{ display: "flex", flexDirection: "column", width: 384, height: 416 }}>
      <JumpList
        rows={files.filter(({ path }) => path.includes(query))}
        label="Go to file"
        placeholder="Go to file"
        listLabel="Files to go to"
        empty="No files match"
        rowKey={({ path }) => path}
        title={({ path }) => path}
        onSearch={setQuery}
        onPick={() => {}}
      >
        {({ path }) => path}
      </JumpList>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  document.body.dataset.view === "picker" ? <Picker /> : <Fixture />,
);
