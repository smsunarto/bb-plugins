import { HiddenProjects } from "./captain-projects/hidden-projects";
import { OpenComposers } from "./composer/open-composers";
import { FanoutTargets } from "./fanout/fanout-targets";
import { PlaceStore } from "./machine-picker/place-store";
import { AgentSwitches } from "./model-picker/agent-switches";
import { CatalogStore } from "./model-picker/catalog-store";
import { DeviceStars } from "./model-picker/device-stars";
import { Keybindings } from "./model-picker/keybindings";
import { noHandPicks } from "./new-thread/pick-by-hand";
import { PopupPresence } from "./new-thread/popup-presence";
import { PromptLinkInbox } from "./prompt-links/prompt-link-inbox";
import { HostSlot } from "./store";
import { DismissedSuggestions } from "./suggestion/dismissed-suggestions";
import type { TemplatesDialog } from "./templates/draft-templates";
import { TemplateSaves } from "./templates/template-saves";
import { DispatchToasts } from "./toasts/dispatch-toasts";

/**
 * Everything the plugin keeps for as long as the window lives. A store's module does not import
 * this one; the hooks and components that use the store do.
 */
export const createWindow = () => ({
  composers: new OpenComposers(),
  /** Models, providers and permission limits, by machine. */
  catalog: new CatalogStore(),
  /** Projects and machines. */
  places: new PlaceStore(),
  hiddenProjects: new HiddenProjects(),
  deviceStars: new DeviceStars(),
  keybindings: new Keybindings(),
  agentSwitches: new AgentSwitches(),
  popup: new PopupPresence(),
  /** The New thread page has one draft, which outlives the visit. */
  pagePicks: noHandPicks(),
  fanout: new FanoutTargets(),
  toasts: new DispatchToasts(),
  promptLinks: new PromptLinkInbox(),
  dismissedSuggestions: new DismissedSuggestions(),
  templates: { saves: new TemplateSaves(), dialog: new HostSlot<TemplatesDialog>() },
});

/**
 * The window's one set of stores. bb renders the composer, the overlays and the content scripts in
 * separate React roots, so no context spans them and they meet here.
 */
export const shared = createWindow();
