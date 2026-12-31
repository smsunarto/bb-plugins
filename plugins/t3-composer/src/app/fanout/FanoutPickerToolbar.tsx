import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";

export function FanoutPickerToolbar({
  multiMode,
  selectedCount,
  sheet,
  onToggleMultiMode,
  onClear,
}: {
  multiMode: boolean;
  selectedCount: number;
  sheet: boolean;
  onToggleMultiMode: () => void;
  onClear: () => void;
}) {
  return (
    <div
      data-t3-fanout-picker-bar=""
      className="flex min-w-0 shrink-0 items-center justify-between gap-2 border-t border-border px-2.5 py-1.5"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <Button
          type="button"
          variant={multiMode || selectedCount >= 2 ? "secondary" : "ghost"}
          size="sm"
          aria-pressed={multiMode}
          data-t3-fanout-mode-toggle={multiMode ? "on" : "off"}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onToggleMultiMode}
          className={cn(
            "h-6 shrink-0 gap-1 px-2 text-xs pointer-coarse:min-h-11 max-md:min-h-11",
            (multiMode || selectedCount >= 2) && "text-foreground",
          )}
        >
          <Icon name="Copy" aria-hidden className="size-3 shrink-0" />
          <span className="truncate">
            {selectedCount >= 2 ? `Multi (${selectedCount})` : "Multi"}
          </span>
        </Button>
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          {multiMode || sheet ? "Tap models to compare" : "Shift+click to compare"}
        </span>
      </div>
      {selectedCount >= 2 ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-t3-fanout-clear=""
          onMouseDown={(event) => event.preventDefault()}
          onClick={onClear}
          className="h-6 shrink-0 px-1.5 text-xs text-muted-foreground hover:text-foreground pointer-coarse:min-h-11 pointer-coarse:min-w-11 max-md:min-h-11 max-md:min-w-11"
        >
          Clear
        </Button>
      ) : null}
    </div>
  );
}
