import "./controls.css";
import { styles } from "./styles";

/**
 * For a box that scrolls sideways: a swipe past its edge does not take the browser back a page.
 * Use it instead of containing the overscroll at all times, which also stops a slightly slanted
 * wheel from scrolling the page while there is nothing to scroll sideways.
 */
export const holdSideways = styles["hold-sideways"];
