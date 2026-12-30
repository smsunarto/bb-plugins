import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import {
  annotationMatchesMentionQuery,
  annotationMentionItemId,
  annotationMentionLabel,
  annotationPlaceLabel,
  annotationSourceLabel,
  annotationTargetLabel,
  parseAnnotationMentionItemId,
  threadDisplayTitle,
  threadlessAnnotationMentionIds,
} from "../lib/staging-display.ts";

const mentionAnnotation = {
  id: "1787521014952",
  comment: "  add   button to mention in composer  ",
  element: "list item",
  bb: {
    route: "/projects/proj_1/threads/thr_source",
    routeLabel: "thread thr_source",
    pluginId: "agentation",
    surface: "composerBanner",
    surfaceId: "staged-annotations",
    threadId: "thr_source",
    projectId: "proj_1",
  },
};

test("a thread uses its human title before its generated fallback", () => {
  assert.equal(
    threadDisplayTitle({ title: " Fix the banner ", titleFallback: "New thread" }),
    "Fix the banner",
  );
});

test("an unnamed thread uses its generated fallback", () => {
  assert.equal(
    threadDisplayTitle({ title: null, titleFallback: " Investigate feedback " }),
    "Investigate feedback",
  );
  assert.equal(threadDisplayTitle({ title: null, titleFallback: null }), "Untitled thread");
});

test("a staged annotation shows its resolved thread title instead of the id", () => {
  assert.equal(
    annotationSourceLabel(
      {
        route: "/projects/proj_1/threads/thr_source",
        routeLabel: "thread thr_source",
        threadId: "thr_source",
      },
      { thr_source: "Agentation polish" },
    ),
    "from Agentation polish",
  );
});

test("an unavailable thread still identifies the source type", () => {
  assert.equal(
    annotationSourceLabel(
      {
        route: "/projects/proj_1/threads/thr_missing",
        routeLabel: "thread thr_missing",
        threadId: "thr_missing",
      },
      {},
    ),
    "from unavailable thread",
  );
});

test("a non-thread annotation keeps its route label", () => {
  assert.equal(
    annotationSourceLabel({ route: "/settings", routeLabel: "Settings", threadId: null }, {}),
    "Settings",
  );
});

test("an annotation mention identifies its source and feedback", () => {
  assert.equal(
    annotationMentionLabel(mentionAnnotation, "from Agentation polish"),
    "[from Agentation polish] list item → add button to mention in composer",
  );

  assert.equal(
    annotationMentionLabel(
      {
        ...mentionAnnotation,
        comment: "x".repeat(100),
      },
      "Settings",
    ),
    `[Settings] list item → ${"x".repeat(44)}…`,
  );
  assert.equal(
    annotationMentionLabel(
      {
        ...mentionAnnotation,
        element: "VeryLongReactComponentPath".repeat(3),
      },
      "Settings",
    ),
    "[Settings] VeryLongReactComponentPa… → add button to mention in composer",
  );
  assert.equal(
    annotationMentionLabel(
      {
        ...mentionAnnotation,
        comment: "",
        element: "",
      },
      "",
    ),
    "[unknown location] annotation → 1787521014952",
  );
});

test("annotation mention search covers ids, feedback, owners, and routes", () => {
  assert.equal(annotationMatchesMentionQuery(mentionAnnotation, "178752"), true);
  assert.equal(annotationMatchesMentionQuery(mentionAnnotation, "mention"), true);
  assert.equal(annotationMatchesMentionQuery(mentionAnnotation, "agentation"), true);
  assert.equal(annotationMatchesMentionQuery(mentionAnnotation, "thr_source"), true);
  assert.equal(annotationMatchesMentionQuery(mentionAnnotation, "missing"), false);
});

test("an annotation mention carries its destination thread through resolution", () => {
  const itemId = annotationMentionItemId("ann/1", "thr/target");
  assert.deepEqual(parseAnnotationMentionItemId(itemId), {
    annotationId: "ann/1",
    threadId: "thr/target",
  });
  assert.deepEqual(parseAnnotationMentionItemId("1787554470191"), {
    annotationId: "1787554470191",
    threadId: null,
  });
});

test("a dispatch assigns only this plugin's threadless annotation pills", () => {
  const plugin = (pluginId: string, itemId: string) => ({
    start: 0,
    end: 1,
    resource: { kind: "plugin", pluginId, itemId, label: "pill" },
  });
  const blocks = [
    {
      type: "text",
      text: "fix these",
      mentions: [
        plugin("agentation", "annotation:ann_new"),
        plugin("agentation", `annotation:${annotationMentionItemId("ann_tagged", "thr_1")}`),
        plugin("agentation", "annotation:ann_new"),
        plugin("other", "annotation:ann_foreign"),
        plugin("agentation", "other-provider:ann_other"),
        { start: 0, end: 1, resource: { kind: "thread", threadId: "thr_2" } },
      ],
    },
    { type: "image", url: "https://example.com/a.png" },
  ];

  assert.deepEqual(threadlessAnnotationMentionIds(blocks, "agentation"), ["ann_new"]);
});

test("a target label drops the React component chain the toolbar prefixes", () => {
  assert.equal(
    annotationTargetLabel(
      '<RovingFocusGroupCollectionItemSlot.Slot> <Primitive.span> … button "Dismissed"',
    ),
    'button "Dismissed"',
  );
  assert.equal(annotationTargetLabel('  paragraph:   "hello"  '), 'paragraph: "hello"');
  assert.equal(annotationTargetLabel("<SettingsPanel> <Switch>"), "Switch");
  assert.equal(annotationTargetLabel("   "), "element");
});

test("a place label prefers the thread title and capitalizes route labels", () => {
  const thread = {
    route: "/projects/p/threads/thr_a",
    routeLabel: "thread thr_a",
    threadId: "thr_a",
  };
  assert.equal(annotationPlaceLabel(thread, {}), null);
  assert.equal(annotationPlaceLabel(thread, { thr_a: "Fix the banner" }), "Fix the banner");
  assert.equal(annotationPlaceLabel(thread, { thr_a: null }), "Unavailable thread");
  assert.equal(
    annotationPlaceLabel(
      { route: "/plugins/github", routeLabel: "github panel", threadId: null },
      {},
    ),
    "Github panel",
  );
  assert.equal(
    annotationPlaceLabel({ route: "/x/y", routeLabel: null, threadId: null }, {}),
    "/x/y",
  );
});
