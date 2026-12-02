// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/layers/SettingsLanguage.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Only Rich from yoji's Settings › Language: Workspace has no settings page of its own.
import { Fragment, type ReactElement, type ReactNode } from "react";

/** A translated sentence with React nodes in its {slots}. */
export function Rich({
  text,
  parts,
}: {
  text: string;
  parts: Record<string, ReactNode>;
}): ReactElement {
  return (
    <>
      {text.split(/\{(\w+)\}/).map((piece, i) => (
        <Fragment key={i}>{i % 2 ? (parts[piece] ?? `{${piece}}`) : piece}</Fragment>
      ))}
    </>
  );
}
