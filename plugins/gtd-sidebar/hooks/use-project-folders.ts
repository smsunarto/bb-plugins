import { experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { gtdSidebarRpcContract } from "../lib/rpc-contract";
import { readState, useTimedRead } from "./use-list-gate";

const NO_INPUT = {};

/** Every project's folder, by bb's records. Menus read one answer, refreshed as they open. */
export function useProjectFolders() {
  const { data, error, refetch } = useRpcQuery({
    contract: gtdSidebarRpcContract,
    method: "listProjectFolders",
    input: NO_INPUT,
  });
  const read = useTimedRead({
    name: "the folder",
    state: readState(data, error),
    retry: refetch,
  });
  return { folders: data?.folders, read };
}

/** Reads the folders with the list, apart from it, so a menu opens on its final rows. */
export function ProjectFoldersPreload() {
  useProjectFolders();
  return null;
}
