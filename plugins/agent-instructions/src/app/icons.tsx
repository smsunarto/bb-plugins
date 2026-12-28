import {
  ArrowDataTransferHorizontalIcon,
  Directions01Icon,
  FileDiffIcon,
  Files02Icon,
  FloppyDiskIcon,
  Login01Icon,
  Logout01Icon,
  McpServerIcon,
  PowerOffIcon,
  Undo02Icon,
  Wrench01Icon,
} from "@hugeicons/core-free-icons";
import { createElement } from "react";

type Glyph = typeof Files02Icon;

/** Glyphs bb's icon set has no name for, from the same family. */
const GLYPHS = {
  "ai/rule": Directions01Icon,
  "ai/duplicates": Files02Icon,
  "ai/mcp": McpServerIcon,
  "ai/tool": Wrench01Icon,
  "ai/save": FloppyDiskIcon,
  "ai/revert": Undo02Icon,
  "ai/diff": FileDiffIcon,
  "ai/swap": ArrowDataTransferHorizontalIcon,
  "ai/sign-in": Login01Icon,
  "ai/sign-out": Logout01Icon,
  "ai/off": PowerOffIcon,
} satisfies Record<string, Glyph>;

const draw = (glyph: Glyph) =>
  function Drawn({ className }: { className?: string }) {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        data-icon-root=""
        className={className}
      >
        {glyph.map(([tag, attributes], index) =>
          createElement(tag, { ...attributes, key: attributes["key"] ?? index }),
        )}
      </svg>
    );
  };

export const ICONS = Object.entries(GLYPHS).map(([name, glyph]) => ({
  name,
  component: draw(glyph),
}));

/** Icon names by meaning, so one thing has one icon everywhere. */
export const ICON = {
  preview: "Eye",
  duplicates: "ai/duplicates",
  deleted: "Trash2",
  attention: "AlertTriangle",
  doc: "FileText",
  rule: "ai/rule",
  skill: "Explore",
  project: "Folder",
  plugin: "ElectricPlugs",
  tool: "ai/tool",
  mcp: "ai/mcp",
  everyone: "Globe",
  merge: "GitMerge",
} as const;
