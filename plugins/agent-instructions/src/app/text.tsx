import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { deferredEditor } from "@bb-plugins/markdown-editor/deferred-editor";
import { Textarea } from "@bb-plugins/ui/textarea";
import { useEffect, useRef, useSyncExternalStore } from "react";
import "./app.css";
import { useGo } from "./page.tsx";
import type { Route } from "./routes.ts";

const PromptEditor = deferredEditor(() =>
  import("./prompt-editor.tsx").then((module) => module.default),
);

/** Rich text or its Markdown, for every editor at once; the "…" menu switches it. */
let source = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const useSourceMode = (): boolean => useSyncExternalStore(subscribe, () => source);
export function setSourceMode(next: boolean): void {
  source = next;
  for (const listener of listeners) listener();
}

export const isMarkdown = (path: string): boolean => /\.(?:md|markdown)$/i.test(path);

/** One item's text, edited in place. */
export function TextBody({
  id,
  label,
  value,
  onChange,
  onSave,
  linkTo,
  markdown = true,
  placeholders = false,
  readOnly = false,
  maxLength,
  placeholder,
}: {
  /** A new id is a new text, so undo never reaches the last one. */
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  /** The page of the file a relative link names, or null when there is none. */
  linkTo?: (href: string) => Route | null | Promise<Route | null>;
  markdown?: boolean;
  placeholders?: boolean;
  readOnly?: boolean;
  maxLength?: number;
  placeholder?: string;
}) {
  const mode = useSourceMode() ? "source" : "rich";
  const navigate = useBbNavigate();
  const go = useGo();
  // Only the last click still counts once its page is known, and only on the page it was made on.
  const clicks = useRef(0);
  useEffect(() => () => void clicks.current++, [id]);
  const openLink = async (href: string, relative: boolean) => {
    const click = ++clicks.current;
    if (!relative) {
      navigate.openUrl(href);
      return;
    }
    const route = await linkTo?.(href);
    if (route && click === clicks.current) go(route);
  };
  if (!markdown)
    return (
      <Textarea
        aria-label={label}
        value={value}
        readOnly={readOnly}
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key === "s") {
            event.preventDefault();
            onSave();
          }
        }}
        className="min-h-[60vh] resize-none border-0 bg-background p-0 font-mono leading-6 shadow-none [field-sizing:content] focus-visible:ring-0"
      />
    );
  return (
    <PromptEditor
      key={id}
      placeholders={placeholders}
      className="ai-text"
      aria-label={label}
      mode={mode}
      value={value}
      onChange={onChange}
      onSave={onSave}
      onOpenLink={(href, relative) => void openLink(href, relative)}
      readOnly={readOnly}
      {...(maxLength === undefined ? {} : { maxLength })}
      {...(placeholder === undefined ? {} : { placeholder })}
    />
  );
}
