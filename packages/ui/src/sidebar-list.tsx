/**
 * bb's sidebar list: the look and the keys of the main sidebar, for any plugin
 * that lists things in the left column.
 *
 * ```tsx
 * <SidebarSlot>
 *   <SidebarList aria-label="Recipes">
 *     <SidebarSection label="Mine" open={open} onToggle={toggle} level={1}>
 *       <SidebarItem icon={<Icon name="Explore" />} label="Soup" target={<a href="…" />} selected />
 *       <SidebarBranch icon={…} label="Bread" target={<a href="…" />} open={…} onToggle={…}>
 *         {() => <SidebarItem label="Rye" target={<a href="…" />} />}
 *       </SidebarBranch>
 *     </SidebarSection>
 *   </SidebarList>
 * </SidebarSlot>
 * ```
 *
 * - The list owns no state: what is open and selected comes from the caller.
 * - `target` is the row's own link or button. It gets the row's name, size, focus
 *   ring and place in the arrow keys. A branch without one folds on a click.
 *   A row that can't be used now takes `aria-disabled`, not `disabled`, so keys
 *   and a tooltip still reach it.
 * - Rows at `level` 1 and deeper have a chevron column before the icon. A list
 *   whose rows never open keeps level 0. A branch without an icon has its
 *   chevron where the icon would be.
 * - `SidebarRow` is the row alone, for a list that places or measures its own.
 * - An ARIA tree puts `role="tree"` around `<SidebarRows tree>`, and gives each
 *   `target` its `treeitem` role, level and tab stop. `dense` fits more rows.
 */
import { Slot } from "@radix-ui/react-slot";
import {
  createContext,
  useContext,
  useId,
  useMemo,
  useRef,
  type ComponentProps,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
import { CompactButton } from "./button";
import { FadingText } from "./fading-text";
import { useIsCompactViewport } from "./hooks/use-compact-viewport";
import { usePointerCoarse } from "./hooks/use-pointer-coarse";
import { Icon } from "./icon";
import { OverlayScrollbar } from "./overlay-scrollbar";
import { moveInSidebar } from "./sidebar-keys";
import "./sidebar-list.css";
import { styles } from "./sidebar-list-styles";
import { sidebarSizes, sidebarSizeVars } from "./sidebar-sizes";
import { Skeleton } from "./skeleton";
import { SlidingDisclosure } from "./sliding-disclosure";
import { cn } from "./utils";

export interface SidebarListProps extends Omit<ComponentProps<"nav">, "onKeyDown"> {
  /**
   * `sidebar` scrolls itself, under a thin thumb that shows on hover. `page` is
   * a list on a page that already scrolls, on that page's ground.
   */
  within?: "sidebar" | "page";
  /** Lower rows, closer together, for a tree of many files. */
  dense?: boolean;
}

export function SidebarList({
  within = "sidebar",
  dense = false,
  className,
  style,
  children,
  ...props
}: SidebarListProps) {
  const compact = useIsCompactViewport();
  const coarse = usePointerCoarse();
  const scroller = useRef<HTMLDivElement>(null);
  const vars = useMemo(
    () => sidebarSizeVars(sidebarSizes(compact, coarse, dense)),
    [compact, coarse, dense],
  );
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- keys from the links and buttons inside.
    <nav
      {...props}
      data-bb-sidebar-list=""
      data-within={within}
      data-compact={compact ? "" : undefined}
      data-touch={compact || coarse ? "" : undefined}
      className={cn(styles.list, className)}
      style={{ ...vars, ...style }}
      onKeyDown={moveInSidebar}
    >
      {within === "page" ? (
        children
      ) : (
        <>
          <div ref={scroller} className={cn(styles.scroll, "overflow-y-auto")}>
            {/* One box to observe: the thumb follows its height. */}
            <div className={styles.content}>{children}</div>
          </div>
          {!compact && <OverlayScrollbar scrollRef={scroller} />}
        </>
      )}
    </nav>
  );
}

const Rows = createContext({ level: 0, tree: false });
/** Past this, deeper rows line up, so their names keep some room. */
const DEEPEST = 8;

/** Rows at one level. Without `level` they are one step inside the row that holds them. */
export function SidebarRows({
  level,
  tree,
  children,
}: {
  level?: number;
  /** The rows are an ARIA tree's items. Rows inside them follow. */
  tree?: boolean;
  children: ReactNode;
}) {
  const outer = useContext(Rows);
  const nested = level === undefined;
  const own = useMemo(
    () => ({
      level: level ?? Math.min(outer.level + 1, DEEPEST),
      tree: tree ?? outer.tree,
    }),
    [level, tree, outer],
  );
  return (
    <Rows value={own}>
      <ul
        role={own.tree ? (nested ? "group" : "none") : undefined}
        className={styles.rows}
        data-guides={nested ? "" : undefined}
        style={{ "--sb-level": own.level } as CSSProperties}
      >
        {children}
      </ul>
    </Rows>
  );
}

/** What holds a row in its list. A tree's items are the rows' targets instead. */
const Entry = (props: ComponentProps<"li">) => (
  <li role={useContext(Rows).tree ? "none" : undefined} className={styles.item} {...props} />
);

/** One down arrow that turns to point at the row while it is closed. */
function Chevron({ open }: { open: boolean }) {
  return (
    <span className={styles.chevron} data-closed={open ? undefined : ""}>
      <Icon name="ChevronDown" aria-hidden />
    </span>
  );
}

export interface SidebarSectionProps {
  label: string;
  open: boolean;
  onToggle: () => void;
  /** Controls at the header's end. */
  actions?: ReactNode;
  /** The rows' level. */
  level?: number;
  children: ReactNode;
}

/** A named group of rows. Its header folds it, and stays at the top while its rows scroll. */
export function SidebarSection({
  label,
  open,
  onToggle,
  actions,
  level = 0,
  children,
}: SidebarSectionProps) {
  const panel = useId();
  return (
    <section aria-label={label} className={styles.section}>
      <div className={styles.header}>
        <h2 className={styles["header-title"]}>
          <button
            type="button"
            data-sidebar-stop=""
            aria-expanded={open}
            aria-controls={panel}
            onClick={onToggle}
            // A header the next section pushes out fades (sidebar-list.css), and
            // the browser's own focus scroll stops short of its padding. Pointer
            // focus skips this, or the list would move under the press.
            onFocus={(event) => {
              if (!event.currentTarget.matches(":focus-visible")) return;
              event.currentTarget
                .closest(`.${styles.header}`)
                ?.scrollIntoView?.({ block: "nearest" });
            }}
            className={styles["header-button"]}
          >
            <span title={label} className={cn(styles["header-label"], "truncate")}>
              {label}
            </span>
          </button>
        </h2>
        {actions ? <div className={styles["header-actions"]}>{actions}</div> : null}
      </div>
      <SlidingDisclosure id={panel} open={open} appear={false}>
        <SidebarRows level={level}>{children}</SidebarRows>
      </SlidingDisclosure>
    </section>
  );
}

/**
 * An icon button or link on a header or at a row's end. Pass the element, with its glyph. The
 * rest of the props go to it too, so a tooltip or menu trigger can wrap the action. `reveal`
 * shows it only while its row is hovered or holds focus, and always on a touch screen.
 */
export function SidebarAction({
  label,
  reveal = false,
  className,
  children,
  ...props
}: { label: string; reveal?: boolean; children: ReactElement } & Omit<
  ComponentProps<typeof Slot>,
  "children"
>) {
  return (
    <Slot
      {...props}
      aria-label={label}
      className={cn(styles.action, reveal && styles.reveal, className)}
    >
      {children}
    </Slot>
  );
}

export interface SidebarRowProps {
  label: string;
  /** A tooltip in place of the one a cut label gets. Say the label in it if it can be cut. */
  title?: string;
  icon?: ReactNode;
  /** The row's link or button. Leave it out of a branch that only folds. */
  target?: ReactElement;
  selected?: boolean;
  /** A step back from the rows around it, such as "4 more". */
  quiet?: boolean;
  /** At the row's end. Give a part that takes the pointer `pointer-events-auto`. */
  end?: ReactNode;
  /**
   * Makes the row a branch: whether it is open, how to fold it, and its panel's id. Without
   * `onToggle` the target folds it, and the arrow is part of the target.
   */
  fold?: { open: boolean; onToggle?: (() => void) | undefined; panel: string };
  ref?: Ref<HTMLDivElement>;
}

export function SidebarRow({
  label,
  title,
  icon,
  target,
  selected = false,
  quiet = false,
  end,
  fold,
  ref,
}: SidebarRowProps) {
  const expands = fold && { "aria-expanded": fold.open, "aria-controls": fold.panel };
  /** The arrow has a button of its own beside a target that does something else. */
  const beside = target !== undefined && fold?.onToggle !== undefined;
  return (
    <div
      ref={ref}
      data-sidebar-row=""
      data-selected={selected ? "" : undefined}
      data-quiet={quiet ? "" : undefined}
      data-bare={icon ? undefined : ""}
      className={styles.row}
    >
      {target === undefined ? (
        <button
          type="button"
          data-sidebar-stop=""
          aria-label={label}
          title={title}
          {...expands}
          onClick={fold?.onToggle}
          className={styles.target}
        />
      ) : (
        <Slot
          data-sidebar-stop=""
          aria-label={label}
          title={title}
          aria-current={selected ? "page" : undefined}
          {...(beside ? {} : expands)}
          className={styles.target}
        >
          {target}
        </Slot>
      )}
      {fold === undefined ? null : !beside ? (
        <span className={styles.toggle}>
          <Chevron open={fold.open} />
        </span>
      ) : (
        <button
          type="button"
          data-sidebar-toggle=""
          aria-label={`${fold.open ? "Close" : "Open"} ${label}`}
          {...expands}
          onClick={fold.onToggle}
          className={styles.toggle}
        >
          <Chevron open={fold.open} />
        </button>
      )}
      {icon ? <span className={styles.icon}>{icon}</span> : null}
      <FadingText text={label} titled={title !== undefined} className={styles.label} />
      {end ? <span className={styles.end}>{end}</span> : null}
    </div>
  );
}

/** A row in `SidebarRows`. */
export function SidebarItem(
  props: Omit<SidebarRowProps, "fold" | "ref" | "target"> & { target: ReactElement },
) {
  return (
    <Entry>
      <SidebarRow {...props} />
    </Entry>
  );
}

/** A row that slides open to show the rows it holds, one level in. */
export function SidebarBranch({
  open,
  onToggle,
  animate = true,
  children,
  ...row
}: Omit<SidebarRowProps, "fold" | "ref"> & {
  open: boolean;
  /** False folds at once: no click asked for it, or its row is out of sight. */
  animate?: boolean;
  /** Leave it out when the target folds the branch. */
  onToggle?: () => void;
  /** Called only while the branch is open. */
  children: () => ReactNode;
}) {
  const panel = useId();
  return (
    <Entry>
      <SidebarRow {...row} fold={{ open, onToggle, panel }} />
      <SlidingDisclosure id={panel} open={open} appear={false} animate={animate}>
        {open ? <SidebarRows>{children()}</SidebarRows> : null}
      </SlidingDisclosure>
    </Entry>
  );
}

/** A line that says something instead of a row, such as "No files yet". */
export function SidebarNote({ children }: { children: string }) {
  return (
    <Entry>
      <div className={styles.note}>
        <span className="min-w-0 truncate" title={children}>
          {children}
        </span>
      </div>
    </Entry>
  );
}

/** Rows that are still loading, said once. */
export function SidebarLoading({
  label = "Loading",
  rows = 1,
  className = "w-3/5",
}: {
  label?: string;
  rows?: number;
  className?: string;
}) {
  return (
    <Entry aria-busy="true" aria-label={label}>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className={styles.note}>
          <Skeleton className={cn("h-3 motion-reduce:animate-none", className)} />
        </div>
      ))}
    </Entry>
  );
}

/** What could not be read, with Retry. */
export function SidebarFailed({ children, onRetry }: { children: string; onRetry: () => void }) {
  return (
    <Entry>
      {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- polite live region */}
      <div role="status" className={styles.note}>
        <span className="min-w-0 flex-1 truncate" title={children}>
          {children}
        </span>
        <CompactButton
          type="button"
          variant="ghost"
          size="sm"
          data-sidebar-stop=""
          className={cn("shrink-0", styles.retry)}
          onClick={onRetry}
        >
          Retry
        </CompactButton>
      </div>
    </Entry>
  );
}
