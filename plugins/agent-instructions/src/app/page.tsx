import { experimental_Icon as Icon, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@bb-plugins/ui/input-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import type { UseQueryResult } from "@tanstack/react-query";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
} from "react";
import { cn } from "@bb-plugins/ui/utils";
import { askToLeave } from "./drafts.ts";
import { hrefOf, PANEL_PATH, subPathOf, type Route } from "./routes.ts";

/** Raises a control the plugin sizes itself to a 44px touch target. */
export const TOUCH =
  "max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11";
/** Scrolls without a native bar over the content. */
export const SCROLL =
  "overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

export type Go = (route: Route, options?: { replace?: boolean }) => void;
const GoContext = createContext<Go>(() => {});
export const useGo = (): Go => useContext(GoContext);

/** Navigation for one tree at `page`: it asks first when that page has unsaved edits. */
export function GoProvider({ page, children }: { page: string; children: ReactNode }) {
  const navigate = useBbNavigate();
  const go = useMemo<Go>(
    () => (route, options) => {
      const subPath = subPathOf(route);
      const open = () => navigate.toPluginPanel(PANEL_PATH, { subPath, ...options });
      if (subPath === page) return;
      askToLeave(page, open);
    },
    [navigate, page],
  );
  return <GoContext.Provider value={go}>{children}</GoContext.Provider>;
}

/** A real link to a page of this plugin, so it opens in a new tab like any other. */
export function RouteLink({
  route,
  children,
  onClick,
  ...props
}: { route: Route } & ComponentProps<"a">) {
  const go = useGo();
  const follow = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    go(route);
  };
  return (
    <a {...props} href={hrefOf(route)} onClick={follow}>
      {children}
    </a>
  );
}

/** A `RouteLink` with a page's focus ring. */
export function PageLink({
  route,
  label,
  current,
  className,
  children,
}: {
  route: Route;
  label?: string;
  current?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <RouteLink
      route={route}
      aria-label={label}
      aria-current={current === true ? "page" : undefined}
      className={cn("outline-none focus-visible:ring-2 focus-visible:ring-ring", className)}
    >
      {children}
    </RouteLink>
  );
}

export const AddButton = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <Button
    type="button"
    size="sm"
    className={TOUCH}
    onClick={(event) => {
      // Safari leaves the focus where it was, and a form hands it back to what had it.
      event.currentTarget.focus();
      onClick();
    }}
  >
    <Icon name="Plus" className="size-3.5" aria-hidden />
    {label}
  </Button>
);

/** The scroll area of a page that holds one item, with its text in a readable column. */
export function Column({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", SCROLL)}>
      <div
        className={cn(
          "mx-auto flex w-full max-w-[56rem] flex-none flex-col gap-4 px-4 pt-6 pb-20 max-md:gap-3 max-md:pt-4",
          className,
        )}
      >
        {children}
      </div>
    </div>
  );
}

/** An item's name. A phone's title bar already shows it, and has no room for tags. */
export function Heading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex min-h-8 min-w-0 items-center gap-3 max-md:sr-only">
      <h1
        title={title}
        className="min-w-0 truncate text-2xl leading-8 font-semibold tracking-tight"
      >
        {title}
      </h1>
      {children}
    </div>
  );
}

export function Toolbar({ children }: { children: ReactNode }) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 px-5 py-3 max-md:px-4">
      {children}
    </div>
  );
}

export function Search({
  label,
  value,
  onChange,
  className,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
}) {
  return (
    <InputGroup className={cn("h-8 min-w-40 flex-1", className)}>
      <InputGroupAddon>
        <Icon name="Search" className="size-3.5" aria-hidden />
      </InputGroupAddon>
      <InputGroupInput
        type="search"
        // bb Monokai frames bare fields labelled "Search…"; this one sits in its group's frame.
        data-bb-control=""
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="[&::-webkit-search-cancel-button]:hidden"
      />
    </InputGroup>
  );
}

export interface Option {
  value: string;
  label: string;
  icon?: ReactNode;
  /** Quieter text after the label, such as a folder. */
  note?: string;
}

/** An outlined select that says its value, never its field name. */
export function Pick({
  label,
  value,
  options,
  onChange,
  quiet = false,
  className,
}: {
  label: string;
  value: string;
  options: readonly Option[];
  onChange: (value: string) => void;
  /** Dims a choice that narrows nothing, such as "Any model". */
  quiet?: boolean;
  className?: string;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger
        aria-label={label}
        className={cn(
          "h-8 w-auto max-w-64 min-w-0 gap-2",
          quiet && "text-muted-foreground",
          className,
        )}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            <span className="flex min-w-0 items-center gap-2 [&>svg]:shrink-0">
              {option.icon}
              <span className={cn("truncate", option.note !== undefined && "max-w-40 shrink-0")}>
                {option.label}
              </span>
              {option.note !== undefined && (
                <span className="truncate font-mono text-xs text-muted-foreground">
                  {option.note}
                </span>
              )}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const BANNERS = {
  info: "border-primary/40 bg-primary/10 [--banner-icon:var(--primary)]",
  warning: "border-warning/40 bg-warning/10 [--banner-icon:var(--warning)]",
  error: "border-destructive/40 bg-destructive/10 [--banner-icon:var(--destructive)]",
  plain: "border-border bg-muted/40 [--banner-icon:var(--muted-foreground)]",
} as const;

/** One line about the page's state, with what to do about it on the right. */
export function Banner({
  tone,
  icon = "AlertTriangle",
  children,
  actions,
  className,
}: {
  tone: keyof typeof BANNERS;
  icon?: string;
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "flex min-h-12 min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-2",
        BANNERS[tone],
        className,
      )}
    >
      <Icon name={icon} className="size-4 shrink-0 text-(--banner-icon)" aria-hidden />
      <div className="flex min-w-0 flex-1 basis-40 items-center gap-2">{children}</div>
      {actions !== undefined && (
        <div className="flex max-w-full flex-wrap items-center gap-2 max-md:w-full max-md:justify-end">
          {actions}
        </div>
      )}
    </div>
  );
}

/** A button with an icon and a word. */
export function Act({ icon, children, ...props }: { icon: string } & Parameters<typeof Button>[0]) {
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      {...props}
      className={cn(TOUCH, props.className)}
    >
      <Icon name={icon} className="size-3.5" aria-hidden />
      {children}
    </Button>
  );
}

/** Something that did not load, and the way to try again. */
export function Failed({ error, retry }: { error: string; retry?: () => void }) {
  return (
    <Banner
      tone="error"
      {...(retry === undefined
        ? {}
        : {
            actions: (
              <Act icon="ai/revert" onClick={retry}>
                Try again
              </Act>
            ),
          })}
    >
      <p className="min-w-0 break-words">{error}</p>
    </Banner>
  );
}

const WIDTHS = ["w-3/5", "w-4/5", "w-2/5", "w-3/4", "w-1/2", "w-2/3"];

/** Text's place while it loads. */
export function TextSkeleton({ lines = 6 }: { lines?: number }) {
  return (
    <div className="flex flex-col gap-4" aria-busy="true" aria-label="Loading">
      {WIDTHS.slice(0, lines).map((width) => (
        <Skeleton key={width} className={cn("h-4", width)} />
      ))}
    </div>
  );
}

/**
 * One item's place while it loads: its name, a box of `facts` about it, then its text. On a phone
 * the title bar has the name, unless the page edits it (`fields`); fields are taller there too.
 */
export function ItemSkeleton({ facts = 0, fields = false }: { facts?: number; fields?: boolean }) {
  return (
    <Column>
      <Skeleton className={cn("h-8 w-64 max-w-full", fields ? "max-md:h-11" : "max-md:hidden")} />
      {facts > 0 && (
        <div className="flex flex-col rounded-lg border border-border px-3.5 max-md:rounded-none max-md:border-0 max-md:px-0">
          {WIDTHS.slice(0, facts).map((width) => (
            <div
              key={width}
              className={cn(
                "flex min-h-10.5 items-center gap-3 border-b border-border last:border-b-0",
                fields ? "max-md:box-content max-md:min-h-14" : "max-md:min-h-12",
              )}
            >
              <Skeleton className="h-3.5 w-16 shrink-0" />
              <Skeleton className="h-3.5 w-40" />
            </div>
          ))}
        </div>
      )}
      <TextSkeleton />
    </Column>
  );
}

/** What a list the open item belongs to knows about itself. */
type ListRead = Pick<
  UseQueryResult<unknown, Error>,
  "data" | "error" | "isError" | "isFetching" | "isFetchedAfterMount" | "refetch"
>;

/**
 * Stands for an item its list does not hold. A list kept from an earlier visit can miss one made
 * since, however recent it is, so this reads the list again and says that the item is gone
 * (`children`) only once that agrees.
 */
export function Missing({
  list,
  loading,
  children,
}: {
  list: ListRead;
  loading?: ReactNode;
  children: string;
}) {
  const { isFetchedAfterMount, refetch } = list;
  useEffect(() => {
    // Joins a read that is already running.
    if (!isFetchedAfterMount) void refetch({ cancelRefetch: false });
  }, [isFetchedAfterMount, refetch]);
  const looking =
    list.data === undefined
      ? !list.isError
      : !isFetchedAfterMount || (list.isError && list.isFetching);
  if (looking) return loading ?? <ItemSkeleton />;
  if (!list.isError) return <Nothing>{children}</Nothing>;
  return (
    <Column>
      <Failed error={list.error?.message ?? ""} retry={() => void refetch()} />
    </Column>
  );
}

export function RowSkeletons({ rows = 8, className }: { rows?: number; className?: string }) {
  return (
    <div aria-busy="true" aria-label="Loading" className="flex flex-col">
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className={cn("flex h-10 items-center gap-4 border-b border-border px-5", className)}
        >
          <Skeleton className="size-4 shrink-0" />
          <Skeleton className={cn("h-3.5", WIDTHS[index % WIDTHS.length])} />
        </div>
      ))}
    </div>
  );
}

export function Nothing({ children }: { children: ReactNode }) {
  return <p className="px-5 py-10 text-center text-muted-foreground max-md:px-4">{children}</p>;
}
