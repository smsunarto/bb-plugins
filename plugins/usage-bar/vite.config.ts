import { workspace } from "../../vite.package.config.ts";

// BB embeds native helper assets imported with { type: "text" }.
export default workspace(import.meta.dirname, [
  {
    find: /^\.\.\/\.\.\/native\/(.+\.(?:svg|swift))$/,
    replacement: import.meta.dirname + "/native/$1?raw",
  },
]);
