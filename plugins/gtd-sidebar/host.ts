// Runs on each machine, on demand: the server calls it to show a project's folder there.
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { folderHostContract, openFolder } from "./lib/open-folder.ts";

export default experimental_defineHostEntry({
  contract: folderHostContract,
  handlers: {
    openFolder: async ({ path }) => ({ result: await openFolder(path) }),
  },
});
