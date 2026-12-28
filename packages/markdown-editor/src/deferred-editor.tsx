import { useEffect, useState, type ComponentType } from "react";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Button } from "@bb-plugins/ui/button";
import { cn } from "@bb-plugins/ui/utils";

/** Cache successful loads across mounts; failed loads can be retried without losing drafts. */
export function deferredEditor<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  let ready: ComponentType<Props> | undefined;
  let pending: Promise<ComponentType<Props>> | undefined;
  function request() {
    return (pending ??= load().then(
      (component) => (ready = component),
      (error: unknown) => {
        pending = undefined;
        throw error;
      },
    ));
  }
  return function DeferredEditor(props: Props) {
    const [Editor, setEditor] = useState(() => ready);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
      if (Editor) return;
      let active = true;
      void request().then(
        (component) => {
          if (active) setEditor(() => component);
          return;
        },
        () => {
          if (active) setFailed(true);
        },
      );
      return () => {
        active = false;
      };
    }, [Editor, attempt]);
    if (Editor) return <Editor {...props} />;
    // The editor's own classes hold the height its caller gave it. The inner minimum is
    // the editor's own: its toolbar above six lines of text.
    const { className } = props as { className?: string };
    return (
      <div className={cn("relative flex flex-1 overflow-hidden", className)} aria-busy={!failed}>
        {!failed && (
          <Skeleton
            aria-hidden="true"
            className="absolute inset-0 rounded-none motion-reduce:animate-none"
          />
        )}
        <div className="relative flex min-h-32 min-w-0 flex-1 items-center justify-center gap-3 p-4">
          <output className={failed ? "truncate text-sm text-muted-foreground" : "sr-only"}>
            {failed ? "Could not load editor." : "Loading editor…"}
          </output>
          {failed && (
            <Button
              type="button"
              className="min-h-11 min-w-11"
              variant="outline"
              onClick={() => {
                setFailed(false);
                setAttempt((value) => value + 1);
              }}
            >
              Retry
            </Button>
          )}
        </div>
      </div>
    );
  };
}
