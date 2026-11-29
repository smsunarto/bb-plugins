import {
  MAX_SHARE_TEXT_CODE_POINTS,
  MAX_SHARE_TITLE_CODE_POINTS,
  canShare,
  hasCapability,
  share,
  type SharePayload,
} from "@/lib/native-shell";
import { IconButton, type IconButtonProps } from "./components/iconButton";
import type { AnswerTarget } from "./LiveUi";

export { canShare };

/**
 * Share glyph matching BB's Hugeicons stroke-rounded icon family (`Share03Icon`,
 * strokeWidth 1.5, viewBox 0 0 24 24) because BB's `Icon` component has no built-in
 * Share icon yet. Carries `data-icon-root=""` so button sizing matches neighbouring
 * Copy and Download controls.
 */
export function ShareIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-icon="Share"
      data-icon-root=""
      className={className}
    >
      <path d="M8 7C8 7 10.1958 4.28386 11.4044 3.23889C11.5987 3.0709 11.8169 2.99152 12.0337 3.00072C12.2282 3.00897 12.4215 3.08844 12.5958 3.23912C13.8041 4.28428 16 7 16 7M12.0337 4L12.0337 15" />
      <path d="M8 11C6.59987 11 5.8998 11 5.36502 11.2725C4.89462 11.5122 4.51217 11.8946 4.27248 12.365C4 12.8998 4 13.5999 4 15V16C4 18.357 4 19.5355 4.73223 20.2678C5.46447 21 6.64298 21 9 21H15C17.357 21 18.5355 21 19.2678 20.2678C20 19.5355 20 18.357 20 16V15C20 13.5999 20 12.8998 19.7275 12.365C19.4878 11.8946 19.1054 11.5122 18.635 11.2725C18.1002 11 17.4001 11 16 11" />
    </svg>
  );
}

/** Clip `value` to at most `max` Unicode code points, adding "…" when truncated. */
export function clipCodePoints(value: string, max: number): string {
  if (max <= 0) return "";
  let count = 0;
  let cutIndex = 0;
  for (const ch of value) {
    count += 1;
    if (count < max) cutIndex += ch.length;
    if (count > max) return `${value.slice(0, cutIndex)}…`;
  }
  return value;
}

/**
 * Share content through the mobile shell bridge (fitting title/text to its
 * code-point limits so long blocks still open the native sheet) or `navigator.share`.
 */
export function shareContent(payload: SharePayload): Promise<boolean> {
  if (!hasCapability("share")) return share(payload);
  return share({
    title:
      payload.title !== undefined
        ? clipCodePoints(payload.title, MAX_SHARE_TITLE_CODE_POINTS)
        : undefined,
    text:
      payload.text !== undefined
        ? clipCodePoints(payload.text, MAX_SHARE_TEXT_CODE_POINTS)
        : undefined,
    url: payload.url,
  });
}

/** An http(s) URL pointing to the thread or gallery holding this artifact, when available. */
export function artifactShareUrl(target?: AnswerTarget): string | undefined {
  if (typeof window === "undefined") return undefined;
  const { protocol, origin, pathname } = window.location;
  if (protocol !== "http:" && protocol !== "https:") return undefined;
  if (target?.kind === "thread") {
    const encoded = encodeURIComponent(target.threadId);
    const suffix = `/threads/${encoded}`;
    if (pathname.endsWith(suffix) || pathname.endsWith(`${suffix}/`)) {
      return new URL(pathname, origin).href;
    }
    return new URL(suffix, origin).href;
  }
  return new URL(pathname, origin).href;
}

/**
 * An icon-only Share control styled identically to neighbouring Copy/Download
 * controls (`IconButton`). Hidden when neither the native share bridge nor
 * `navigator.share` is available.
 */
export function ShareActionButton({
  label,
  tooltip = "Share",
  getPayload,
  ...props
}: Omit<IconButtonProps, "children" | "onClick"> & {
  getPayload: () => SharePayload;
}) {
  if (!canShare()) return null;
  return (
    <IconButton
      label={label}
      tooltip={tooltip}
      onClick={() => void shareContent(getPayload())}
      {...props}
    >
      <ShareIcon className="size-3.5" />
    </IconButton>
  );
}
