import * as React from "react";

import { canShare, fitSharePayload, share, type SharePayload } from "../../lib/native-shell";
import { Button, type ButtonProps } from "./button";

/**
 * Share glyph matching BB's Hugeicons stroke-rounded icon set (exact paths from
 * Hugeicons `Share03Icon`, strokeWidth 1.5, viewBox 0 0 24 24) because BB's
 * host `Icon` component has no built-in Share glyph yet.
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

/**
 * How long a share may stay unsettled before a tap is accepted again. A bridge
 * request lost while the app was backgrounded would otherwise block Share until
 * the component remounts; an open share sheet covers the button meanwhile.
 */
export const SHARE_PENDING_TIMEOUT_MS = 10_000;

/**
 * Resolve a share handler once per mount and fit `payload` once. Returns `null`
 * when sharing is unavailable or `payload` has neither text nor an http(s) URL.
 * Ignores a second tap while a share request is still pending, for at most
 * `SHARE_PENDING_TIMEOUT_MS`.
 */
export function useShareAction(payload: SharePayload | null | undefined): (() => void) | null {
  const available = React.useMemo(() => canShare(), []);
  // The pending share's token; a late settle from an earlier, timed-out share must not clear it.
  const pendingRef = React.useRef<object | null>(null);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  React.useEffect(() => () => clearTimeout(timerRef.current), []);
  const fitted = React.useMemo(
    () => (available && payload ? fitSharePayload(payload) : null),
    [available, payload],
  );
  return React.useMemo(
    () =>
      fitted === null
        ? null
        : () => {
            if (pendingRef.current !== null) return;
            const token = {};
            const release = () => {
              if (pendingRef.current !== token) return;
              pendingRef.current = null;
              clearTimeout(timerRef.current);
            };
            pendingRef.current = token;
            timerRef.current = setTimeout(release, SHARE_PENDING_TIMEOUT_MS);
            void share(fitted).finally(release);
          },
    [fitted],
  );
}

export interface ShareButtonProps extends Omit<ButtonProps, "asChild"> {
  /** Payload to share; fitted to bridge limits once before rendering. Omitted or empty payloads hide the button. */
  payload: SharePayload | null | undefined;
  /** Accessible name for an icon-only Share button (when `children` is omitted). */
  label?: string;
  /** Classes applied to the Share glyph. */
  iconClassName?: string;
  /** Place the icon before or after `children`. Defaults to `"start"`. */
  iconPosition?: "start" | "end";
}

export const ShareButton = React.forwardRef<HTMLButtonElement, ShareButtonProps>(
  function ShareButton(
    {
      payload,
      label = "Share",
      iconClassName,
      iconPosition = "start",
      variant = "ghost",
      size,
      type = "button",
      className,
      children,
      onClick,
      ...props
    },
    ref,
  ) {
    const onShare = useShareAction(payload);
    if (onShare === null) return null;

    const resolvedSize = size ?? (children === undefined ? "icon" : "sm");
    return (
      <Button
        ref={ref}
        type={type}
        variant={variant}
        size={resolvedSize}
        aria-label={children === undefined ? (props["aria-label"] ?? label) : props["aria-label"]}
        className={className}
        onClick={(event) => {
          onClick?.(event);
          if (!event.defaultPrevented) onShare();
        }}
        {...props}
      >
        {iconPosition === "start" ? <ShareIcon className={iconClassName} /> : null}
        {children}
        {iconPosition === "end" ? <ShareIcon className={iconClassName} /> : null}
      </Button>
    );
  },
);
