// A page init script that makes a test browser draw bb's framed macOS window,
// where the sidebar body is a card with a 1px border. bb frames the app when
// the desktop preload reports macOS; this stands in for that preload.
//   agent-browser --session <id> --init-script <this file> open "$URL"
// It proves layout only: nothing native (menus, traffic lights, zoom) works.
{
  const info = { platform: "macos" };
  const known = {
    ...info,
    getInfo: async () => info,
    getWindowState: async () => ({ isFullScreen: false }),
  };
  window.bbDesktop = new Proxy(known, {
    get(target, key) {
      if (key in target) return target[key];
      // Subscriptions return their unsubscribe, setters do nothing, and every
      // other member is absent, as on an older desktop build.
      if (/^on[A-Z]/.test(String(key))) return () => () => {};
      return /^set[A-Z]/.test(String(key)) ? () => {} : undefined;
    },
  });
}
