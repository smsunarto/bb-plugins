import {
  experimental_copyToClipboard as copyToClipboard,
  experimental_Icon as RegistryIcon,
  experimental_useRpcMutation as useRpcMutation,
} from "@get-bb/plugin-sdk/app";
import { ContextMenuItem } from "@bb-plugins/ui/context-menu";
import { DropdownMenuItem } from "@bb-plugins/ui/dropdown-menu";
import { haptic } from "@bb-plugins/ui/lib/native-shell";
import { toast } from "sonner";
import { useProjectFolders } from "../../hooks/use-project-folders";
import { gtdSidebarRpcContract, type ProjectFolder } from "../../lib/rpc-contract";
import { MenuSeparator } from "./menu-surface";
import { MENU_ICON_CLASS, UnreadChoices } from "./thread-menu-actions";

const OPEN_LABELS = { finder: "Open in Finder", other: "Open folder" };

/**
 * A project's actions, for its right-click menu and the phone's sheet. First
 * its folder: open it on the user's machine, then copy its path. A folder only
 * on another machine can't be shown from here, since bb has no folder view, so
 * it gets Copy path alone. Then its place in the list.
 */
export function ProjectMenuItems({
  projectId,
  canOpen,
  sheet,
  onMoveUp,
  onMoveDown,
}: {
  projectId: string;
  /** False on a touch screen: the folder would open on a computer elsewhere. */
  canOpen: boolean;
  /** Drawn in the phone's sheet, whose kit item is another component. */
  sheet: boolean;
  /** Move handlers, absent where the move cannot run. */
  onMoveUp?: () => void;
  onMoveDown?: () => void;
}) {
  const { folders, read } = useProjectFolders();
  const { mutate: open } = useRpcMutation({
    contract: gtdSidebarRpcContract,
    method: "openProjectFolder",
  });
  const folder = folders?.find((entry) => entry.projectId === projectId);

  const MenuItem = sheet ? DropdownMenuItem : ContextMenuItem;
  // Only bb's core icons: it loads the others late, which would leave a gap at first.
  const item = (
    label: string,
    icon: "Folder" | "Copy" | "ChevronDown",
    run: () => void,
    turn = "",
  ) => (
    <MenuItem
      onSelect={() => {
        if (sheet) haptic("selection");
        run();
      }}
    >
      <span className={MENU_ICON_CLASS}>
        <RegistryIcon name={icon} aria-hidden className={`size-full ${turn}`} />
      </span>
      <span className="truncate">{label}</span>
    </MenuItem>
  );
  const openFolder = async () => {
    const { failure } = await open({ projectId }).catch(() => ({
      failure: "Couldn’t open the folder.",
    }));
    if (failure) toast.error(failure);
  };

  return (
    <>
      {folders === undefined ? (
        <UnreadChoices
          read={read}
          rows={canOpen ? 2 : 1}
          retry={
            <MenuItem
              onSelect={(event: Event) => {
                event.preventDefault();
                read.retry();
              }}
            >
              Retry
            </MenuItem>
          }
        />
      ) : null}
      {canOpen && folder?.opensIn ? item(OPEN_LABELS[folder.opensIn], "Folder", openFolder) : null}
      {folder ? item("Copy path", "Copy", () => copyPath(folder)) : null}
      {/* bb's personal project has none. The sheet always has New thread to show. */}
      {folders && !folder && !sheet ? <ContextMenuItem disabled>No folder</ContextMenuItem> : null}
      {!sheet && (onMoveUp ?? onMoveDown) ? <MenuSeparator /> : null}
      {onMoveUp ? item("Move up", "ChevronDown", onMoveUp, "rotate-180") : null}
      {onMoveDown ? item("Move down", "ChevronDown", onMoveDown) : null}
    </>
  );
}

async function copyPath({ path, machine, opensIn }: ProjectFolder) {
  if (!(await copyToClipboard({ text: path }))) toast.error("Couldn’t copy the path.");
  // A path from another machine says whose it is.
  else toast.success(opensIn === null ? `Path on ${machine} copied` : "Path copied");
}
