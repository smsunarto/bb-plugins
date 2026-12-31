import type {
  ExperimentalCodeFenceRendererProps,
  PluginMessageDirectiveProps,
} from "@get-bb/plugin-sdk/app";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { fenceStateKey, loadingHeight } from "../block/reservedHeight";
import { useSourceChunks } from "../chunks";
import { useMotionScope } from "../components/kit/motionSetting";
import { FromChunk } from "../FromChunk";
import type { FenceLanguage } from "../../core/reply/reply";
import { DirectiveSkeleton } from "./DirectiveSkeleton";

// Unlike a page, a fence lives inside the scrolling conversation. Hold the
// last height while its code arrives, just as we do while its data loads.
function Block(props: ExperimentalCodeFenceRendererProps) {
  const { message, language, index } = props;
  const motion = useMotionScope();
  const whole = useSourceChunks(props.code, language as FenceLanguage);
  const loading = (
    <Skeleton
      {...motion}
      aria-label="Loading block"
      aria-busy="true"
      className="w-full"
      style={{ height: loadingHeight(fenceStateKey(message.id, language, index), language) }}
    />
  );
  return (
    <FromChunk name="reply" loading={loading}>
      {({ Fence }) => (whole ? <Fence {...props} /> : loading)}
    </FromChunk>
  );
}

export function ReplyFence(props: ExperimentalCodeFenceRendererProps) {
  if (props.language === "app" && props.status === "unclosed") return <props.Original />;
  return <Block {...props} />;
}

export function ReplyDirective(props: PluginMessageDirectiveProps) {
  const motion = useMotionScope();
  return (
    <FromChunk
      name="reply"
      loading={
        <DirectiveSkeleton {...motion} attributes={props.attributes} message={props.message} />
      }
    >
      {({ Directive }) => <Directive {...props} />}
    </FromChunk>
  );
}
