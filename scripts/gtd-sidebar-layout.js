// Run in a test instance with an expanded Pinned project and a Captain with
// expanded crew, with the pointer off the list (so timestamps are visible).
// agent-browser --session <id> eval "$(cat scripts/gtd-sidebar-layout.js)"
(() => {
  const project = document.querySelector('section[aria-label="Pinned"] [data-project-id]');
  const captains = document.querySelector('section[aria-label="Captains"]');
  const name = project?.querySelector(".gtd-project-group-name");
  if (!name || !captains) throw new Error("Show a pinned project and the Captains shelf");
  const projectX = name.getBoundingClientRect().left;
  let trailing;
  function checkRows(container, depth) {
    const rows = Array.from(container.querySelectorAll(".gtd-thread-title")).filter(
      (title) =>
        title.getClientRects().length &&
        title.closest('[style*="--gtd-depth:"]')?.style.getPropertyValue("--gtd-depth") ===
          String(depth),
    );
    if (!rows.length) throw new Error(`No visible rows at depth ${depth}`);
    for (const title of rows) {
      const x = title.getBoundingClientRect().left;
      const expected = projectX + 16 * (depth + 1);
      if (x !== expected) throw new Error(`Depth ${depth} starts at ${x}, expected ${expected}`);
      const signals = title.parentElement.querySelector(".gtd-rest-signals");
      if (!signals?.getClientRects().length) throw new Error("Missing trailing signals");
      const right = signals.getBoundingClientRect().right;
      trailing ??= right;
      if (right !== trailing) throw new Error(`Trailing edge at ${right}, expected ${trailing}`);
    }
    return rows.length;
  }
  return {
    projectX,
    threads: checkRows(project, 0),
    captains: checkRows(captains, 0),
    crew: checkRows(captains, 1),
    trailing,
  };
})();
