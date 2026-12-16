import { definePluginApp } from "@get-bb/plugin-sdk/app";

// The settings schema exposes no control over the native switch's hit
// area. Keep BB's button and expand only its touch target in our section.
const target = '[data-testid="plugin-detail-nanocode"] [role="switch"]';

export default definePluginApp((app) => {
  app.contentScripts.register({
    id: "settings-touch-target",
    mount({ signal }) {
      const style = document.createElement("style");
      style.setAttribute("data-nanocode-settings", "");
      style.textContent = `
        @media (pointer: coarse), (max-width: 767px) {
          ${target} { position: relative }
          ${target}::before {
            content: "";
            position: absolute;
            width: 44px;
            height: 44px;
            left: calc(50% - 22px);
            top: calc(50% - 22px);
          }
        }
      `;
      const dispose = () => style.remove();
      document.head.append(style);
      signal.addEventListener("abort", dispose, { once: true });
      return dispose;
    },
  });
});
