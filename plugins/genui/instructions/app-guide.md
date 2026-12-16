## ```app: a self-contained HTML page
Apps run offline. Inline CSS and JavaScript. Use SVG, canvas or data URLs for images. No remote URLs or CDN scripts.

## Local libraries
Add one comment as the first line, listing only the libraries you use. The runtime loads them before your scripts and embeds them in downloads.

```app
<!-- genui: chart -->
<div style="height:220px"><canvas id="trend" aria-label="Example weekly trend"></canvas></div>
<script>
const ink = getComputedStyle(document.documentElement).getPropertyValue("--foreground");
Chart.defaults.color = ink;
new Chart(document.getElementById("trend"), {
  type: "line", data: {labels: ["Mon", "Tue", "Wed"], datasets: [{label: "Requests", data: [3, 8, 6], borderColor: ink}]},
  options: {responsive: true, maintainAspectRatio: false, animation: !genui.reducedMotion}
});
</script>
```

- `chart` provides Chart.js 4 as `Chart` with built-in charts registered.
- `konva` provides Konva 10 as `Konva` for interactive 2D canvas layers.
- `three` provides Three.js r187 as `THREE` for 3D scenes. Detect WebGL2 support and show a usable fallback.
- Combine names with commas, e.g. `<!-- genui: konva, three -->`. No import, script URL or extra add-ons.

## Selection context
In a click, key or change handler, `genui.setModelState({region: "west", days: 30})` replaces this block’s shared filters for `ui_state`. Pass null to clear. Keep private inputs in localStorage. Never include free text, credentials, approvals or personal data. Use up to 16 simple keys and scalar values or lists of up to 32 scalars. Each string can have 256 characters, the JSON up to 2048. This never starts a turn or submits an answer. Sharing can be off.

## Sandbox
Before your HTML runs, the page has:
- localStorage: works and is saved with the block, restored when the reply is shown again (256 KB; past that setItem throws QuotaExceededError). sessionStorage: while the app is on screen. No indexedDB.
- No dialogs: alert, confirm, prompt and window.open show nothing (they return undefined, false, null, null). Draw messages, questions and inputs in the page.
- Forms: submit handlers run; the page never navigates.
- genui.reducedMotion (boolean, live): true when the system asks for less motion or the user turned animations off (then CSS animations and transitions are off and prefers-reduced-motion matches).
- genui.answer(text), only in a click, key or change handler: puts text (trimmed, up to 2000 chars) in the user's message box as this app's answer, replacing its previous one; genui.answer(null) takes it back. Nothing is sent until the user sends. Returns true when accepted. Label the button for what it does ("Add the score to the message").
- Links: an <a href="https://…"> click, or genui.openLink(url) in a click handler, opens the page in BB; "#part" links move within the app; others (http, relative) open nothing.
- Styles: transparent background, BB's font, styled buttons, inputs, selects and textareas, accent-coloured range and checkbox, a focus ring. Theme variables, live in light and dark: --background --foreground --muted --muted-foreground --subtle-foreground --border --card --primary --primary-foreground --success --warning --warning-text --destructive --accent --font-sans --font-mono.
- SVG kit, inside <svg>: text classes t (14px), ts (12px muted), th (14px medium); shapes box (muted fill, border stroke), arr (a connector: stroke, no fill), leader (thin dashed annotation); tone-good tone-warn tone-bad tone-info tone-accent on a shape or a <g> tint it and its text; marker-end="url(#genui-arrow)" is an arrowhead in the line's colour.
- Height: the frame grows to fit the page, up to 1400px. Never height: 100vh.
Make it work for the reader:
- Every input has a <label for>; buttons are <button type="button">; everything works from the keyboard.
- Read numbers with valueAsNumber, then check Number.isFinite and the domain bounds (min and max don't stop typing). On bad input say what's allowed and clear the result: never show NaN, Infinity or a stale answer. Show units and assumptions by the result; label sample data as sample.
- A Reset restores inputs and results together.
- Strings from data or the user go in with textContent, never innerHTML.
- Motion: one requestAnimationFrame loop, never a second, and a Pause. When genui.reducedMotion is true nothing starts moving by itself and decoration (flashes, easing, parallax) is off: show the end state, or let the reader step or press Play.
- Canvas: size it to its container (ResizeObserver) times devicePixelRatio, read colours with getComputedStyle(document.documentElement).getPropertyValue("--foreground"), and say in text what it shows.
- SVG: a viewBox with width="100%", sentence-case labels, two or three tones that mean something, a <title>.
- Classic scripts have no top-level await or import. Run check_ui with language "app", then preview_ui to inspect layout and runtime errors before replying.
