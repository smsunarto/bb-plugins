// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/TitleText.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// A task title as it reads in lists, cards and the calendar: its links drawn as short chips (see shared/titleLinks).
// With `links`, a chip opens its link in the browser and keeps the click from the row; without, it's only a label.
import { Fragment, type ReactElement } from "react";
import { titleParts } from "../../shared/titleLinks";
import { openExternal } from "./integrationsData";

export function TitleText({
  title,
  links = false,
}: {
  title: string;
  links?: boolean;
}): ReactElement {
  return (
    <>
      {titleParts(title).map((p, i) =>
        "url" in p ? (
          links ? (
            <a
              key={i}
              className="lchip"
              href={p.url}
              title={p.url}
              draggable={false}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                openExternal(p.url);
              }}
            >
              {p.label}
            </a>
          ) : (
            <a key={i} className="lchip" title={p.url}>
              {p.label}
            </a>
          )
        ) : (
          <Fragment key={i}>{p.text}</Fragment>
        ),
      )}
    </>
  );
}
