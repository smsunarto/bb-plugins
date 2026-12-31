// One chunk for all three surfaces. None of their compiler, catalog, query
// clients or motion setup needs to run just to register the slots.
import { GalleryPanel } from "../gallery/GalleryPanel";
import { withPortalMotion } from "./portal-motion";
import { SlotFence } from "./SlotFence";
import { UiDirective } from "./UiDirective";

export const Gallery = withPortalMotion(GalleryPanel);
export const Fence = withPortalMotion(SlotFence);
export const Directive = withPortalMotion(UiDirective);
