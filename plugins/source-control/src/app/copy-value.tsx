import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { toast } from "sonner";
import { copyText } from "./clipboard.ts";
import { cx } from "./format.ts";
import { Hint } from "./ui.tsx";

/** Uses bb's clipboard bridge on both desktop and mobile. */
export function CopyValue({
  value,
  kind,
  className,
}: {
  value: string;
  kind: "file path" | "branch name" | "commit hash";
  className?: string;
}) {
  const label = `Copy ${kind}`;
  const copy = async () => {
    if (await copyText(value)) toast.success(`Copied ${kind}`);
    else toast.error(`Couldn't copy ${kind}.`);
  };
  return (
    <Hint label={label}>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        tone="muted"
        aria-label={label}
        onClick={copy}
        className={cx("shrink-0 max-md:size-11 pointer-coarse:size-11", className)}
      >
        <Icon name="Copy" aria-hidden />
      </Button>
    </Hint>
  );
}
