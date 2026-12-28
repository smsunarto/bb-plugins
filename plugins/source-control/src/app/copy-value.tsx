import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { toast } from "sonner";
import { copyText } from "./clipboard.ts";
import { cx } from "./format.ts";
import { Hint } from "./ui.tsx";

type Kind = "file path" | "branch name" | "commit hash";

/** Copies through bb's clipboard bridge, on desktop and mobile, and says so in a toast. */
async function copyValue(value: string, kind: Kind) {
  if (await copyText(value)) toast.success(`Copied ${kind}`);
  else toast.error(`Couldn't copy ${kind}.`);
}

/** A branch's name that a click copies. It keeps the text around it: font, size and one line. */
export function CopyBranch({ branch, className }: { branch: string; className?: string }) {
  return (
    <Hint
      label={
        <span className="flex min-w-0 flex-col">
          <span className="font-mono [overflow-wrap:anywhere]">{branch}</span>
          <span className="text-muted-foreground">Click to copy</span>
        </span>
      }
    >
      <button
        type="button"
        translate="no"
        aria-label={`Copy branch name ${branch}`}
        data-testid="sc-copy-branch"
        onClick={() => void copyValue(branch, "branch name")}
        className={cx(
          "m-0 min-w-0 cursor-pointer truncate rounded-sm border-0 bg-transparent p-0 text-start [font:inherit] tracking-[inherit] outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11",
          className,
        )}
      >
        {branch}
      </button>
    </Hint>
  );
}

/** A copy button beside a value that has another action, or none of its own to click. */
export function CopyValue({
  value,
  kind,
  className,
}: {
  value: string;
  kind: Kind;
  className?: string;
}) {
  const label = `Copy ${kind}`;
  return (
    <Hint label={label}>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        tone="muted"
        aria-label={label}
        onClick={() => void copyValue(value, kind)}
        className={cx("shrink-0 max-md:size-11 pointer-coarse:size-11", className)}
      >
        <Icon name="Copy" aria-hidden />
      </Button>
    </Hint>
  );
}
