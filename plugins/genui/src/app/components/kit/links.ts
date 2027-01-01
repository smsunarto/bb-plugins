import { useUiRuntime } from "../../block/runtime";

/** Opens `href` through the runtime's OpenUrl action, which owns the scheme check and the user's browser choice. */
export function useOpenUrl(): (href: string) => void {
  const { run } = useUiRuntime();
  return (href) => void run([{ kind: "action", type: "openUrl", url: href }]);
}
