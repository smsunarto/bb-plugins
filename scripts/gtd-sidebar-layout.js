// Run in a test instance with an expanded Pinned project and a Captain with
// expanded crew, with the pointer off the list (so timestamps are visible).
// agent-browser --session <id> eval "$(cat scripts/gtd-sidebar-layout.js)"
(() => {
  const project = document.querySelector('section[aria-label="Pinned"] [data-project-id]');
  const captains = document.querySelector('section[aria-label="Captains"]');
  const name = project?.querySelector(".gtd-project-group-name");
  if (!name || !captains) throw new Error("Show a pinned project and the Captains shelf");
  const projectX = name.getBoundingClientRect().left;
  const headerX = (section) =>
    section.querySelector(".gtd-shelf-label").getBoundingClientRect().left;
  const pinned = project.closest("section");
  if (headerX(captains) !== headerX(pinned)) throw new Error("Captains header is indented");
  let trailing;
  function checkRows(container, depth, rootX, required = true) {
    const rows = Array.from(container.querySelectorAll(".gtd-thread-title")).filter(
      (title) =>
        title.getClientRects().length &&
        title.closest('[style*="--gtd-depth:"]')?.style.getPropertyValue("--gtd-depth") ===
          String(depth),
    );
    if (required && !rows.length) throw new Error(`No visible rows at depth ${depth}`);
    for (const title of rows) {
      const x = title.getBoundingClientRect().left;
      const expected = rootX + 16 * depth;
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
    threads: checkRows(project, 0, projectX + 16),
    captains: checkRows(captains, 0, projectX),
    crew: checkRows(captains, 1, projectX),
    grandchildren: checkRows(captains, 2, projectX, false),
    trailing,
  };
})();
