// Browser fixture for overlay-scroll.test.ts: each overlay of the kit, closed, along the edge the
// test picks, with the menu in the right corner. `?rows=` sets how long its list is, `?class=` and
// `?padding=` what the caller puts on its content.
import { createRoot } from "react-dom/client";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../../src/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../../src/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "../../src/popover";
import { Select, SelectContent, SelectItem, SelectTrigger } from "../../src/select";

const query = new URLSearchParams(location.search);
const className = query.get("class") ?? undefined;
const padding = query.get("padding");
const content = {
  className,
  "data-content": "",
  ...(padding === null ? {} : { collisionPadding: Number(padding) }),
};
const names = Array.from({ length: Number(query.get("rows")) }, (_, index) => `Row ${index + 1}`);

createRoot(document.getElementById("root")!).render(
  <div
    style={{
      position: "fixed",
      left: 0,
      right: 0,
      display: "flex",
      gap: 40,
      flexWrap: "wrap",
      ...place(),
    }}
  >
    <ContextMenu>
      <ContextMenuTrigger>right-click menu</ContextMenuTrigger>
      <ContextMenuContent {...content}>
        {names.map((name) => (
          <ContextMenuItem key={name}>{name}</ContextMenuItem>
        ))}
      </ContextMenuContent>
    </ContextMenu>
    <DropdownMenu>
      <DropdownMenuTrigger>submenu</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
          <DropdownMenuSubContent {...content}>
            {names.map((name) => (
              <DropdownMenuItem key={name}>{name}</DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
    <Popover>
      <PopoverTrigger>popover</PopoverTrigger>
      <PopoverContent {...content}>
        {names.map((name) => (
          <button key={name} type="button" className="block h-8">
            {name}
          </button>
        ))}
      </PopoverContent>
    </Popover>
    <Select>
      <SelectTrigger aria-label="select" className="w-24">
        select
      </SelectTrigger>
      <SelectContent {...content}>
        {names.map((name) => (
          <SelectItem key={name} value={name}>
            {name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
    <DropdownMenu>
      <DropdownMenuTrigger style={{ marginLeft: "auto" }}>menu</DropdownMenuTrigger>
      <DropdownMenuContent align="start" {...content}>
        {names.map((name) => (
          <DropdownMenuItem key={name}>{name}</DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  </div>,
);

function place() {
  const at = query.get("at");
  return at === "bottom" ? { bottom: 0 } : { top: at === "middle" ? 100 : 0 };
}
