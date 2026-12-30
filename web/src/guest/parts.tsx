import { type ReactNode, useEffect, useRef } from "react";
import { Brand } from "../shared/brand.tsx";
import { Icon } from "../shared/icons.tsx";

export type Describe = (error: unknown) => string | null;

/** The heading of a screen. It gets the focus, so a screen reader starts at the new content. */
export function Heading({ className, children }: { className: string; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    window.scrollTo(0, 0);
    heading.current!.focus({ preventScroll: true });
  }, []);
  return (
    <h1 ref={heading} id="heading" className={className} tabIndex={-1}>
      {children}
    </h1>
  );
}

/** Sets the title of the browser tab. */
export function useTitle(title: string): void {
  useEffect(() => {
    document.title = title;
  }, [title]);
}

export function GuestHeader({ building }: { building?: string }) {
  return (
    <header className="guest-header">
      <Brand />
      {building && <div className="building">{building}</div>}
    </header>
  );
}

/** The back button of a wide screen, next to the main button. */
export function BackAction({
  label,
  onBack,
  busy,
}: {
  label: string;
  onBack: () => void;
  busy: boolean;
}) {
  return (
    <button
      type="button"
      className="back-action"
      aria-disabled={busy}
      onClick={busy ? undefined : onBack}
    >
      {label}
    </button>
  );
}

export function BackBar({
  label,
  onBack,
  busy = false,
  children,
}: {
  label: string;
  onBack: () => void;
  /** A request runs. The button does nothing until its end. */
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="back-bar">
      <button
        type="button"
        className="back"
        aria-label={label}
        aria-disabled={busy}
        onClick={busy ? undefined : onBack}
      >
        <Icon name="back" size={22} />
      </button>
      <div className="back-bar-title">{children}</div>
      <div className="back-bar-end" />
    </div>
  );
}

/** The main button of a screen, with the error of its last request above it. */
export function MainAction({
  label,
  busyLabel,
  busy,
  error,
  type = "button",
  variant = "primary",
  back,
  onClick,
}: {
  label: string;
  busyLabel: string;
  busy: boolean;
  error: string | null;
  type?: "button" | "submit";
  variant?: "primary" | "outline";
  /** The button on the left of the main button. */
  back?: ReactNode;
  onClick?: () => void;
}) {
  const button = (
    <button type={type} className={`action ${variant}`} aria-disabled={busy} onClick={onClick}>
      {busy ? busyLabel : label}
    </button>
  );
  return (
    <>
      {/* The element exists before its text, so a screen reader announces the text. */}
      <div role="alert">{error && <p className="notice">{error}</p>}</div>
      {back ? (
        <div className="action-row">
          {back}
          {button}
        </div>
      ) : (
        button
      )}
    </>
  );
}
