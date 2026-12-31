// Maps evaluated UiNodes onto the catalog components. A component's props
// are what the evaluator built from its catalog entry (PropsOf); content
// inside `any` and `list` params is read as it comes (see values.ts).
import {
  Component,
  createElement,
  lazy,
  Suspense,
  useContext,
  type ComponentType,
  type ReactNode,
} from "react";
import { COMPONENTS, type ComponentName } from "../../core/catalog";
import type { CatalogComponentSpec } from "../../core/components/spec";
import { isSourced, sourceCaption } from "../../core/language/source";
import type { ComponentNode, PropsOf, UiNode } from "../../core/language/types";
import { Acceptance } from "../components/evidence/Acceptance";
import { Agents, Handoff, Retries, Waiting } from "../components/agent/agentWork";
import { CalendarHeatmap } from "../components/data/CalendarHeatmap";
import { Benchmark } from "../components/dev/Benchmark";
import { Chart, Sparkline } from "../components/data/Chart";
import { Changes } from "../components/project/changes";
import { Code, Diagram, Diff, Snippet } from "../components/data/code";
import { Commits } from "../components/project/commits";
import { Compare } from "../components/evidence/Compare";
import { Carousel, FollowUps, OptionCards, Swatches } from "../components/inputs/choose";
import { Decision, Estimate, Plan } from "../components/manage/decisions";
import { Callout, Icon, KeyValue, Timeline, Tree } from "../components/content/content";
import {
  Badge,
  ErrorLine,
  File,
  LoadingPlaceholder,
  Metric,
  Progress,
  Steps,
  Text,
} from "../components/content/display";
import { EditableTable } from "../components/inputs/EditableTable";
import { Findings } from "../components/dev/Findings";
import { Environments } from "../components/manage/environments";
import { Calendar, List, Walkthrough } from "../components/content/explain";
import {
  DateInput,
  ListEditor,
  Radio,
  Rating,
  Stepper,
  TextArea,
} from "../components/inputs/fields";
import { Form } from "../components/inputs/form";
import {
  Button,
  ButtonGroup,
  Checklist,
  Choice,
  Input,
  Select,
  Slider,
  Toggle,
  type GroupedButton,
} from "../components/inputs/inputs";
import { Card, Details, Divider, Grid, Row, Stack, Tabs } from "../components/layout/layout";
import { Json } from "../components/project/Json";
import { MapView } from "../components/media/Map";
import { Gauge, SegmentedBar } from "../components/data/meters";
import { Video } from "../components/media/Video";
import { Image, useHeightHold } from "../components/content/media";
import { Plugins } from "../components/evidence/plugins";
import { Entity, Hotspots, Sources } from "../components/content/references";
import { SourceLine } from "../components/layout/source";
import { Table } from "../components/data/Table";
import { Tests } from "../components/project/Tests";
import { PullRequest } from "../components/project/pullRequest";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Threads } from "../components/project/threads";
import { Board, Roadmap, Status } from "../components/manage/tracking";
import { Waterfall } from "../components/dev/Waterfall";
import { Gallery, ImageSearch } from "../components/media/webMedia";
import { Flashcards, Quiz, Timer } from "../components/widgets/widgets";
import {
  HalfWrittenContext,
  InTableContext,
  isHalfWritten,
  NodeKeyContext,
  OpenCallsContext,
} from "./runtime";

const VideoReview = lazy(async () => ({
  default: (await import("../components/media/VideoReview")).VideoReview,
}));

/** A review's shape while its code loads: its title, recording and controls. */
function VideoReviewPlaceholder() {
  useHeightHold(true);
  return (
    <output aria-label="Loading the video review" className="flex min-w-0 flex-col gap-2">
      <Skeleton className="h-7 w-48 max-w-full max-md:h-11 pointer-coarse:h-11" />
      <Skeleton className="aspect-video max-h-[32rem] w-full rounded-lg" />
      <Skeleton className="h-8 w-full max-md:h-11 pointer-coarse:h-11" />
    </output>
  );
}

/** One renderer per catalog component; a catalog entry without one fails to typecheck. */
const RENDERERS: { readonly [N in ComponentName]: ComponentType<{ props: PropsOf<N> }> } = {
  Card,
  Row,
  Stack,
  Grid,
  Tabs,
  Details,
  Divider,
  Text,
  Callout,
  Metric,
  Badge,
  Icon,
  KeyValue,
  Image,
  Video,
  VideoReview: ({ props }) => (
    <Suspense fallback={<VideoReviewPlaceholder />}>
      <VideoReview props={props} />
    </Suspense>
  ),
  File,
  Table,
  Chart,
  Sparkline,
  Progress,
  Steps,
  Timeline,
  Tree,
  Code,
  Snippet,
  Diff,
  Diagram,
  Slider,
  Stepper,
  Toggle,
  Choice,
  Radio,
  Select,
  Checklist,
  ListEditor,
  Input,
  TextArea,
  DateInput,
  Rating,
  Button,
  Form,
  Timer,
  Quiz,
  Flashcards,
  Carousel,
  OptionCards,
  Swatches,
  EditableTable,
  FollowUps,
  Entity,
  Sources,
  Hotspots,
  Walkthrough,
  List,
  Calendar,
  Gauge,
  CalendarHeatmap,
  SegmentedBar,
  ImageSearch,
  Gallery,
  Map: MapView,
  Changes,
  Commits,
  PullRequest,
  Threads,
  Tests,
  Json,
  Plan,
  Decision,
  Estimate,
  Environments,
  Board,
  Roadmap,
  Status,
  Findings,
  Benchmark,
  Waterfall,
  Compare,
  Plugins,
  Acceptance,
  Handoff,
  Agents,
  Retries,
  Waiting,
};

/**
 * `captioned: false` leaves out the source line, for a parent that shows one
 * for all its children (a stat strip); a component in a table cell never has
 * one, the table's own says it.
 */
export function RenderNode({
  node,
  captioned = true,
}: {
  node: UiNode;
  captioned?: boolean;
}): ReactNode {
  const inTable = useContext(InTableContext);
  const halfWritten = isHalfWritten(useContext(OpenCallsContext), node);
  return (
    <HalfWrittenContext value={halfWritten}>
      {content(node, captioned && !inTable)}
    </HalfWrittenContext>
  );
}

function content(node: UiNode, captioned: boolean): ReactNode {
  if (node.type === "Error") return <ErrorLine message={node.props.message} />;
  if (node.type === "Loading")
    return <LoadingPlaceholder path={node.props.path} component={node.props.component} />;
  return renderComponent(node, captioned);
}

/**
 * Generic over the component name, so `RENDERERS[node.type]` and `node.props`
 * meet as one `PropsOf<N>`; looked up by the whole ComponentName union they
 * would not pair. createElement rather than JSX: React's JSX typing
 * (LibraryManagedAttributes) cannot resolve a component type that is still
 * generic.
 */
function renderComponent<N extends ComponentName>(
  node: ComponentNode<N>,
  captioned: boolean,
): ReactNode {
  const element = createElement(RENDERERS[node.type], { props: node.props });
  if ((COMPONENTS[node.type] as CatalogComponentSpec).keyed === true)
    return <NodeKeyContext value={node.key}>{element}</NodeKeyContext>;
  if (isSourced(node.type)) {
    // Wrapped with or without a caption, so a `source:` arriving as the reply streams never remounts the component.
    const caption = captioned ? sourceCaption(node.props) : null;
    return (
      <div className="flex min-w-0 flex-col gap-2">
        {element}
        {caption === null ? null : <SourceLine caption={caption} />}
      </div>
    );
  }
  return element;
}

/**
 * Siblings in order. Every run of consecutive Buttons renders as one
 * ButtonGroup (a wrapping row), even a run of one, so a run growing while a
 * reply streams keeps its earlier buttons mounted. `isolate` puts each node
 * (and each grouped button) behind its own NodeBoundary, for the roots.
 */
export function RenderNodes({
  nodes,
  isolate = false,
}: {
  nodes: readonly UiNode[];
  isolate?: boolean;
}): ReactNode {
  // A named value used twice under one parent yields the same key twice.
  const seen = new Set<string>();
  const out: ReactNode[] = [];
  let run: GroupedButton[] | null = null;
  nodes.forEach((node, index) => {
    const key = seen.has(node.key) ? `${node.key}@${index}` : node.key;
    seen.add(node.key);
    const element = isolate ? (
      <NodeBoundary key={key} node={node}>
        <RenderNode node={node} />
      </NodeBoundary>
    ) : (
      <RenderNode key={key} node={node} />
    );
    if (node.type !== "Button") {
      run = null;
      out.push(element);
    } else if (run === null) {
      // Keyed by its first button, which stays first as the run grows.
      const buttons: GroupedButton[] = [{ key, props: node.props, element }];
      run = buttons;
      out.push(<ButtonGroup key={`buttons:${key}`} buttons={buttons} />);
    } else {
      run.push({ key, props: node.props, element });
    }
  });
  return out;
}

interface BoundaryProps {
  node: UiNode;
  children: ReactNode;
}

/**
 * Last-resort isolation for one root: a renderer crash shows an Error line
 * for that root only, and the next evaluation (a new node) retries.
 */
export class NodeBoundary extends Component<BoundaryProps, { error: string | null }> {
  override state: { error: string | null } = { error: null };

  static getDerivedStateFromError(cause: unknown): { error: string } {
    return { error: cause instanceof Error ? cause.message : String(cause) };
  }

  override componentDidUpdate(previous: BoundaryProps): void {
    if (this.state.error !== null && previous.node !== this.props.node) {
      // oxlint-disable-next-line react/no-did-update-set-state -- an error boundary can only clear itself after the new node arrived
      this.setState({ error: null });
    }
  }

  override render(): ReactNode {
    return this.state.error === null ? (
      this.props.children
    ) : (
      <ErrorLine message={this.state.error} />
    );
  }
}
