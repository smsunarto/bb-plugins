import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";
import {
  experimental_Diff as HostDiff,
  experimental_SourceCode as HostSourceCode,
} from "@get-bb/plugin-sdk/app";
import { useMemo, useRef, type ReactNode } from "react";
import { toast } from "sonner";
import type { PropsOf } from "../../../core/language/types";
import { useCodeHeight } from "../../block/codeHeight";
import { useUiRuntime } from "../../block/runtime";
import { ShareActionButton } from "../../block/share";
import { optionalText, text, type Props } from "../../block/values";
import { ErrorLine } from "../content/display";
import { IconButton } from "../kit/iconButton";

/** Language names models write → the file extension BB detects languages by. */
const EXTENSIONS: Readonly<Record<string, string>> = {
  typescript: "ts",
  javascript: "js",
  python: "py",
  ruby: "rb",
  rust: "rs",
  golang: "go",
  shell: "sh",
  bash: "sh",
  zsh: "sh",
  console: "sh",
  kotlin: "kt",
  csharp: "cs",
  "c#": "cs",
  "c++": "cpp",
  markdown: "md",
  yaml: "yml",
  text: "txt",
  plaintext: "txt",
};

/**
 * A bordered code surface with a quiet caption bar. With `lines` (Code and
 * Snippet; null while unknown) the body holds the height BB's viewer will
 * draw that many lines at while it loads (codeHeight.ts).
 */
function CodeFrame({
  caption,
  actions,
  lines,
  children,
}: {
  caption: ReactNode;
  actions: ReactNode;
  lines?: number | null;
  children: ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  const { holdHeight } = useUiRuntime();
  useCodeHeight(body, lines ?? null, holdHeight);
  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-background">
      <div
        className={cn(
          "flex h-8 items-center justify-between gap-3 border-b border-border bg-surface-recessed pl-3 pr-1 text-[11px] text-muted-foreground",
          actions != null && "max-md:h-14 pointer-coarse:h-14",
        )}
      >
        <span className="flex min-w-0 items-center gap-2 font-mono">{caption}</span>
        {actions}
      </div>
      <div ref={body} className="max-h-96 overflow-auto text-xs">
        {children}
      </div>
    </div>
  );
}

// The frame clips its contents. Give each action its own space inside the bar.
const CODE_ACTION = "max-md:size-11 pointer-coarse:size-11";

function CopyButton({ code }: { code: string }) {
  const { run } = useUiRuntime();
  return (
    <IconButton
      label="Copy code"
      className={CODE_ACTION}
      onClick={() => run([{ kind: "action", type: "copy", text: code }])}
    >
      <Icon name="Copy" className="size-3.5" />
    </IconButton>
  );
}

export function Code({ props }: { props: Props }) {
  const code = text(props.code);
  const language = optionalText(props.language)?.trim().toLowerCase() || null;
  const extension =
    language === null
      ? "txt"
      : (EXTENSIONS[language] ?? language.replace(/[^a-z0-9]/g, "")) || "txt";
  const sharePayload = useMemo(() => ({ title: language ?? "code", text: code }), [language, code]);
  return (
    <CodeFrame
      caption={
        <span className="truncate" title={language ?? "code"}>
          {language ?? "code"}
        </span>
      }
      actions={
        <span className="flex shrink-0 items-center gap-1">
          <ShareActionButton
            label="Share code"
            tooltip="Share code"
            className={CODE_ACTION}
            payload={sharePayload}
          />
          <CopyButton code={code} />
        </span>
      }
      lines={code.split("\n").length}
    >
      <HostSourceCode content={code} path={`snippet.${extension}`} overflow="scroll" />
    </CodeFrame>
  );
}

/**
 * Lines of a workspace file, read by reference (a placeholder while the file
 * loads). BB's viewer numbers the lines it is given from 1, so the caption
 * carries the file's real line range.
 */
export function Snippet({ props }: { props: PropsOf<"Snippet"> }) {
  const { openFile } = useUiRuntime();
  const { path, shown } = props;
  const requestedFrom = props.from ?? null;
  const from = requestedFrom ?? 1;
  const to = props.to ?? null;
  // The range asked for, until the lines on screen (clamped to the file and the line cap) replace it.
  const asked = to !== null ? `L${from}–${to}` : requestedFrom !== null ? `L${from}+` : null;
  const label = asked === null ? path : `${path} ${asked}`;
  const snippetCode = shown.status === "ready" ? shown.code : null;
  const sharePayload = useMemo(
    () => (snippetCode === null ? null : { title: label, text: snippetCode }),
    [label, snippetCode],
  );
  let range = asked;
  /** How many lines the viewer draws, for the height it holds while loading; null while unknown. */
  let lines: number | null = null;
  let body: ReactNode;
  switch (shown.status) {
    case "ready": {
      lines = shown.code.split("\n").length;
      const last = from + lines - 1;
      range = last === from ? `L${from}` : `L${from}–${last}`;
      body = <HostSourceCode content={shown.code} path={path} overflow="scroll" />;
      break;
    }
    case "loading":
      // The range asked for is the best guess at the height.
      lines = to !== null && to >= from ? to - from + 1 : null;
      body = (
        <output aria-label={`Loading ${label}`} className="flex flex-col gap-2 px-3 py-3">
          {["w-3/5", "w-4/5", "w-2/5", "w-1/2"].map((width) => (
            <Skeleton key={width} className={cn("h-3 rounded-sm", width)} />
          ))}
        </output>
      );
      break;
    case "error":
      body = (
        <div className="px-3 py-3">
          <ErrorLine message={`Couldn't show ${label}: ${shown.error}`} />
        </div>
      );
      break;
  }
  return (
    <CodeFrame
      lines={lines}
      caption={
        <>
          <span className="truncate text-foreground" title={path}>
            {path}
          </span>
          {range === null ? null : <span className="shrink-0 tabular-nums">{range}</span>}
        </>
      }
      actions={
        <span className="flex shrink-0 items-center gap-1">
          {openFile === null ? null : (
            <IconButton
              label={`Open ${path}`}
              className={CODE_ACTION}
              onClick={async () => {
                if (!(await openFile(path, from))) toast.error(`Couldn't open ${path}`);
              }}
            >
              <Icon name="FileText" className="size-3.5" />
            </IconButton>
          )}
          {shown.status === "ready" ? (
            <>
              <ShareActionButton
                label={`Share ${label}`}
                tooltip="Share code"
                className={CODE_ACTION}
                payload={sharePayload}
              />
              <CopyButton code={shown.code} />
            </>
          ) : null}
        </span>
      }
    >
      {body}
    </CodeFrame>
  );
}

/** The file a unified patch changes, from its header: the new side, or the old one for a deletion. */
function patchPath(patch: string): string | null {
  // Only before the first hunk: a removed `-- comment` line inside one looks like a header.
  const header = patch.split(/^@@/m)[0]!;
  for (const match of header.matchAll(/^(?:\+\+\+|---) (?:[ab]\/)?(\S.*?)\s*$/gm)) {
    if (match[1] !== "/dev/null") return match[1]!;
  }
  return /^diff --git a\/\S+ b\/(\S+)/m.exec(header)?.[1] ?? null;
}

export function Diff({ props }: { props: Props }) {
  const patch = text(props.patch);
  const path = patchPath(patch);
  const lines = patch.split("\n");
  const added = lines.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length;
  const removed = lines.filter((line) => line.startsWith("-") && !line.startsWith("---")).length;
  return (
    <CodeFrame
      caption={
        <>
          <span className="truncate text-foreground" title={path ?? "diff"}>
            {path ?? "diff"}
          </span>
          <span className="shrink-0 tabular-nums text-success">+{added}</span>
          <span className="shrink-0 tabular-nums text-destructive">−{removed}</span>
        </>
      }
      actions={null}
    >
      {/* Without a header the host completes the patch from `path`. */}
      <HostDiff patch={patch} path={path ?? "file"} overflow="scroll" />
    </CodeFrame>
  );
}
