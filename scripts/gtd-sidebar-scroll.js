// On a disposable desktop with enough threads to scroll:
// agent-browser --session <id> eval "$(cat scripts/gtd-sidebar-scroll.js)"
(async () => {
  const list = document.querySelector('[data-gtd-thread-scroll="desktop"]');
  const content = list?.querySelector("[data-gtd-thread-content]");
  const track = list?.parentElement.querySelector(".gtd-scrollbar");
  const thumb = track?.querySelector(".gtd-scrollbar-thumb");
  const host = list?.closest('[data-sidebar="content"]');
  if (!content || !thumb || !host || list.scrollHeight <= list.clientHeight)
    throw new Error("Open an overflowing desktop GTD list");

  // Allow ResizeObserver and the thumb's scheduled animation frame to run.
  async function settle() {
    for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
  }
  function checkScrollers(expected) {
    const scrollers = [];
    for (let node = content.parentElement; node; node = node.parentElement) {
      if (
        /^(auto|scroll)$/.test(getComputedStyle(node).overflowY) &&
        node.scrollHeight > node.clientHeight
      )
        scrollers.push(node);
    }
    if (
      host.scrollHeight !== host.clientHeight ||
      scrollers.length !== expected ||
      (expected && scrollers[0] !== list)
    )
      throw new Error(
        `Expected ${expected} list scrollers, got ${scrollers.length}. Host height ${host.scrollHeight}/${host.clientHeight}`,
      );
  }
  function checkCollapsed() {
    checkScrollers(0);
    if (
      thumb.offsetHeight ||
      thumb.getBoundingClientRect().top !== track.getBoundingClientRect().top
    )
      throw new Error("Collapsed thumb retained its height or offset");
  }

  const top = list.scrollTop;
  const display = content.style.display;
  const container = host.parentElement;
  const height = host.clientHeight;
  const maxHeight = container.style.maxHeight;
  try {
    list.scrollTop = list.scrollHeight;
    await settle();
    checkScrollers(1);
    if (
      !thumb.offsetHeight ||
      thumb.getBoundingClientRect().top <= track.getBoundingClientRect().top
    )
      throw new Error("Expected a visible thumb below the track start");

    // Remove all rows from layout without mutating the user's threads.
    content.style.display = "none";
    await settle();
    checkCollapsed();
    container.style.maxHeight = Math.floor(height / 2) + "px";
    await settle();
    if (host.clientHeight >= height) throw new Error("Sidebar did not shrink");
    checkCollapsed();
    content.style.display = display;
    await settle();
    checkScrollers(1);
    if (!thumb.offsetHeight) throw new Error("Thumb did not recover");
    // Before the next draw the old thumb still extends to the previous bottom.
    list.scrollTop = list.scrollHeight;
    await settle();
    container.style.maxHeight = Math.floor(height / 3) + "px";
    checkScrollers(1);
    return "Passed bottom, collapse, resize and restore";
  } finally {
    container.style.maxHeight = maxHeight;
    content.style.display = display;
    list.scrollTop = top;
  }
})();
