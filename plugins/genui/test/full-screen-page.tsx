/** The page of `full-screen.test.ts`: GenUI's blocks that open full screen, in a chat that scrolls. */
import { StrictMode } from "react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { UiRuntimeContext, type UiRuntime } from "../src/app/block/runtime";
import type { Props } from "../src/app/block/values";
import { AppBlock } from "../src/app/app-block/AppBlock";
import { Video } from "../src/app/components/media/Video";
import { VideoReview } from "../src/app/components/media/VideoReview";

const runtime: UiRuntime = {
  setValue() {},
  async run() {},
  openFile: null,
  loadImage: null,
  holdHeight: () => () => {},
  readText: null,
  loadVideo: async (src) => ({ ok: true, url: `/${src}`, expiresAtMs: null, owned: false }),
  superseded: false,
  threadId: "thread",
  blockKey: null,
};
/** An app that is lower in a wide window, and grows by 200px when it is pressed. */
const APP = `<!doctype html><style>body{margin:0} div{height:300px;background:#0f0}
.more{height:500px} @media (min-width: 1000px) { div:not(.more) { height: 90px } }</style>
<div onclick="this.className='more'"></div>`;
const App = () => <AppBlock html={APP} ready stateKey="app" answers={{ kind: "gallery" }} />;
const blocks = { Video, VideoReview, App };

/**
 * Strict, so React attaches every ref twice, as it may when a page comes back.
 * The block is near the end of the chat, where a block that shrinks moves the scroll position.
 * Chromium can hide that by scrolling back, which not every browser does.
 */
function Chat({ block, props }: { block: keyof typeof blocks; props: Props }) {
  const Block = blocks[block];
  return (
    <StrictMode>
      <UiRuntimeContext value={runtime}>
        <div id="chat" style={{ height: "100vh", overflowY: "auto", overflowAnchor: "none" }}>
          <div style={{ maxWidth: 760, margin: "0 auto", padding: "120vh 16px 40px" }}>
            <Block props={props} />
          </div>
        </div>
      </UiRuntimeContext>
    </StrictMode>
  );
}

declare global {
  interface Window {
    mountBlock: (block: keyof typeof blocks, props: Props) => void;
  }
}
let currentSlot: ReturnType<typeof renderSlot> | null = null;
window.mountBlock = (block, props) => {
  currentSlot?.unmount();
  currentSlot = renderSlot(
    { component: Chat },
    { block, props },
    { pluginId: "genui", settings: { animations: true } },
  );
};
