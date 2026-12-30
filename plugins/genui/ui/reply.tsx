import type {
  ExperimentalCodeFenceRendererProps,
  PluginMessageDirectiveProps,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useEffect, useState } from "react";
import { useMotionScope } from "./components/motionSetting";
import { DirectiveSkeleton } from "./DirectiveSkeleton";
import { fenceStateKey, loadingHeight } from "./reservedHeight";

type Renderers = typeof import("./renderers");
type Reply =
  | { fence: ExperimentalCodeFenceRendererProps }
  | { directive: PluginMessageDirectiveProps };

// BB warms the gallery after startup. Live replies may get there first.
// Keep the resolved module for synchronous virtualized remounts.
let ready: Renderers | undefined;
let pending: Promise<Renderers> | undefined;
export function loadRenderers() {
  return (pending ??= import("./renderers").then(
    (views) => (ready = views),
    (error: unknown) => {
      pending = undefined;
      throw error;
    },
  ));
}

// Unlike a page, a fence lives inside the scrolling conversation. Hold the
// last height while its code arrives, just as we do while its data loads.
function ReplyBlock(props: Reply) {
  const motion = useMotionScope();
  const [views, setViews] = useState<Renderers | "loading" | "failed">(() => ready ?? "loading");
  useEffect(() => {
    if (views !== "loading") return;
    let live = true;
    void loadRenderers().then(
      (result) => (live ? setViews(result) : undefined),
      () => (live ? setViews("failed") : undefined),
    );
    return () => {
      live = false;
    };
  }, [views]);

  if (views === "failed") {
    return (
      <div className="flex min-w-0 items-center gap-2 py-2">
        <p role="alert" className="min-w-0 text-sm text-muted-foreground">
          Couldn’t load this block.
        </p>
        <Button
          type="button"
          variant="outline"
          className="max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          onClick={() => setViews("loading")}
        >
          Retry
        </Button>
      </div>
    );
  }
  if (views === "loading") {
    if ("directive" in props)
      return (
        <DirectiveSkeleton
          {...motion}
          attributes={props.directive.attributes}
          message={props.directive.message}
        />
      );
    const { message, language, index } = props.fence;
    const height = loadingHeight(fenceStateKey(message.id, language, index), language);
    return (
      <Skeleton
        {...motion}
        aria-label="Loading block"
        aria-busy="true"
        className="w-full motion-reduce:animate-none"
        style={{ height }}
      />
    );
  }
  return "fence" in props ? (
    <views.Fence {...props.fence} />
  ) : (
    <views.Directive {...props.directive} />
  );
}

export function ReplyFence(props: ExperimentalCodeFenceRendererProps) {
  if (props.language === "app" && props.status === "unclosed") return <props.Original />;
  return <ReplyBlock fence={props} />;
}

export function ReplyDirective(props: PluginMessageDirectiveProps) {
  return <ReplyBlock directive={props} />;
}
