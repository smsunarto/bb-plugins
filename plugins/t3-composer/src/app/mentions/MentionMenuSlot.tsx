import { Skeleton } from "@bb-plugins/ui/skeleton";
import type { ComponentProps } from "react";
import { ChunkFailure } from "../composer/ChunkFailure";
import { loadMentionMenu } from "../composer/chunks";
import { useChunk } from "../composer/useChunk";
import type { MentionMenu } from "./MentionMenu";
import { MENU_FRAME_CLASS, MENU_LIST_CLASS } from "./menu-frame";

const ROW_WIDTHS = ["w-2/5", "w-3/5", "w-1/3", "w-1/2", "w-1/4"];

/** The suggestion menu, with rows standing in for it until its code has loaded. */
export function MentionMenuSlot(props: ComponentProps<typeof MentionMenu>) {
  const { chunk, isFailed, retry } = useChunk(loadMentionMenu, true);
  if (chunk) return <chunk.MentionMenu {...props} />;
  return (
    <div className={MENU_FRAME_CLASS}>
      <div className={MENU_LIST_CLASS}>
        {isFailed ? (
          <ChunkFailure
            message="Could not show the suggestions"
            onRetry={retry}
            className="px-3 py-2"
          />
        ) : (
          <div aria-hidden className="flex flex-col px-1 pt-7 pointer-coarse:pt-11">
            {ROW_WIDTHS.map((width) => (
              <div
                key={width}
                className="flex min-h-7 items-center px-2 max-md:min-h-11 pointer-coarse:min-h-11"
              >
                <Skeleton className={`h-3 ${width}`} />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
