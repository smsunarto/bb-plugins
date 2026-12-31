import { createRoot } from "react-dom/client";
import { Switch } from "../../src/switch";

createRoot(document.getElementById("root")!).render(
  <>
    {(["sm", "default"] as const).flatMap((size) =>
      [false, true].map((checked) => (
        <p key={`${size}${checked}`}>
          <Switch aria-label={`${size} ${checked ? "on" : "off"}`} size={size} checked={checked} />
        </p>
      )),
    )}
  </>,
);
