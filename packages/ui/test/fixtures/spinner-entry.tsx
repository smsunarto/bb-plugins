/** The kit's Spinner beside a plain icon in each kind of parent that sizes or places its svg (spinner-box.test.ts). */
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Alert, AlertDescription, AlertTitle } from "../../src/alert";
import { Badge } from "../../src/badge";
import { Button, CompactButton } from "../../src/button";
import { Icon } from "../../src/icon";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
} from "../../src/input-group";
import { Item, ItemMedia, ItemTitle } from "../../src/item";
import { Skeleton } from "../../src/skeleton";
import { Spinner } from "../../src/spinner";
import { StatusDot } from "../../src/status-dot";
import { cn } from "../../src/utils";

/** What a loading control shows in the Spinner's place at rest: bb's icon in the same classes. */
const Still = ({ className }: { className?: string }) => (
  <Icon name="Spinner" className={cn("size-3.5 shrink-0", className)} aria-hidden />
);

const CHIP = "h-6 gap-1 rounded-full px-2 [&_svg]:size-3";
const places: Record<string, (Mark: typeof Still) => ReactNode> = {
  alert: (Mark) => (
    <Alert>
      <Mark className="size-4" />
      <AlertTitle className="text-xs">Opening prompt link</AlertTitle>
      <AlertDescription className="text-xs">Waiting for the machine</AlertDescription>
    </Alert>
  ),
  "chip badge": (Mark) => (
    <Badge variant="secondary" className={CHIP}>
      <Mark />
      Draft
    </Badge>
  ),
  "chip button": (Mark) => (
    <Button variant="secondary" size="sm" className={CHIP}>
      <Mark />
      Draft
    </Button>
  ),
  "send button": (Mark) => (
    <Button size="sm" className="relative h-8 gap-2 text-[13px] [&_svg]:size-3.5">
      <Mark />
      Send
    </Button>
  ),
  "plain badge": (Mark) => (
    <Badge>
      <Mark />
      Draft
    </Badge>
  ),
  "small badge": (Mark) => (
    <Badge size="sm">
      <Mark />
      Draft
    </Badge>
  ),
  button: (Mark) => (
    <Button>
      <Mark />
      Save
    </Button>
  ),
  "extra small button": (Mark) => (
    <Button size="xs" variant="outline">
      <Mark />
      Ship
    </Button>
  ),
  "sized in a button": (Mark) => (
    <Button size="sm">
      <Mark className="size-3.5" />
      <span className="truncate">Try again</span>
    </Button>
  ),
  "icon button": (Mark) => (
    <Button size="icon" className="size-6 [&_[data-icon-root]]:size-3.5 [&_svg]:size-3.5">
      <Mark />
    </Button>
  ),
  "compact button": (Mark) => (
    <CompactButton size="sm">
      <Mark />
      Commit
    </CompactButton>
  ),
  "compact icon button": (Mark) => (
    <CompactButton size="icon-2xs" className="max-md:pointer-coarse:size-11">
      <Mark className="max-md:pointer-coarse:size-4" />
    </CompactButton>
  ),
  "over a link's label": (Mark) => (
    <Button variant="link" size="sm" className="relative h-auto p-0 text-xs leading-4">
      <span className="invisible">Retry</span>
      <span className="absolute inset-0 flex items-center justify-center">
        <Mark className="size-3" />
      </span>
    </Button>
  ),
  "text row": (Mark) => (
    <output className="flex items-center gap-2 p-4 text-sm">
      <Mark />
      Building app…
    </output>
  ),
  "row of its own": (Mark) => (
    <output className="flex">
      <Mark className="size-3" />
    </output>
  ),
  block: (Mark) => (
    <div className="text-sm">
      <Mark />
    </div>
  ),
  grid: (Mark) => (
    <div className="grid grid-cols-[auto_1fr] gap-2">
      <Mark />
      <span>Reviewing…</span>
    </div>
  ),
  "direct svg row": (Mark) => (
    <span className="flex min-w-0 items-center gap-2 [&>svg]:shrink-0">
      <Mark />
      <span className="truncate">Any model</span>
    </span>
  ),
  "item media": (Mark) => (
    <Item size="row">
      <ItemMedia variant="icon">
        <Mark />
      </ItemMedia>
      <ItemTitle>Agent</ItemTitle>
    </Item>
  ),
  "item title": (Mark) => (
    <Item size="row">
      <ItemTitle>
        <Mark />
        Agent
      </ItemTitle>
    </Item>
  ),
  "input group addon": (Mark) => (
    <InputGroup>
      <InputGroupAddon>
        <Mark />
      </InputGroupAddon>
    </InputGroup>
  ),
  "input group button": (Mark) => (
    <InputGroup>
      <InputGroupButton>
        <Mark />
        Go
      </InputGroupButton>
    </InputGroup>
  ),
  "input group": (Mark) => (
    <InputGroupText>
      <Mark />
      Search
    </InputGroupText>
  ),
};

createRoot(document.getElementById("root")!).render(
  <>
    {/* Shown by the one test about them, so they add no frames to the others. */}
    <div id="pulses" hidden>
      <Skeleton className="h-4" />
      <StatusDot pulse />
    </div>
    {Object.entries(places).map(([name, place]) => (
      <section key={name} data-place={name}>
        <div data-mark="still">{place(Still)}</div>
        <div data-mark="spinner">{place(Spinner)}</div>
      </section>
    ))}
  </>,
);
