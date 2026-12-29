import { experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { gtdSidebarRpcContract } from "../lib/rpc-contract";
import { readState, useTimedRead } from "./use-list-gate";

const FOLDERS = {
  contract: gtdSidebarRpcContract,
  method: "listProjectFolders",
  input: {},
} as const;

/** Every project's folder, by bb's records, for an open menu: bb reads them again as it mounts. */
export function useProjectFolders() {
  const { data, error, refetch } = useRpcQuery(FOLDERS);
  const read = useTimedRead({
    name: "the folder",
    state: readState(data, error),
    retry: refetch,
  });
  return { folders: data?.folders, read };
}

/** Reads the folders with the list, apart from it, so a menu opens on its final rows. */
export function ProjectFoldersPreload() {
  useRpcQuery(FOLDERS);
  return null;
}
