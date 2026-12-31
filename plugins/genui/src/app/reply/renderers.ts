import { withPortalMotion } from "./portal-motion";
import { SlotFence } from "./SlotFence";
import { UiDirective } from "./UiDirective";

export const Fence = withPortalMotion(SlotFence);
export const Directive = withPortalMotion(UiDirective);
