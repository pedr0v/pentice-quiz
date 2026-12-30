import { type ReactNode, type Ref, useCallback, useEffect, useRef } from "react";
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

/**
 * A ref for a button that has another place in the DOM in each layout. React makes a new button when
 * the window changes its layout, and the new button gets the focus of the old one.
 */
export function useMovingFocus() {
  const hadFocus = useRef(false);
  return useCallback((button: HTMLButtonElement) => {
    if (hadFocus.current) button.focus();
    hadFocus.current = false;
    // React calls this before it removes the button from the page.
    return () => {
      hadFocus.current = document.activeElement === button;
    };
  }, []);
}

export function GuestHeader({ building }: { building?: string }) {
  return (
    <header className="guest-header">
      <Brand />
      {building && <div className="building">{building}</div>}
    </header>
  );
}

/** The quiet link to the house rules. It does nothing while a request of the screen runs. */
export function RulesLink({ onOpen, busy }: { onOpen: () => void; busy: boolean }) {
  return (
    <button
      type="button"
      className="text-button rules-link"
      aria-disabled={busy}
      onClick={busy ? undefined : onOpen}
    >
      Read the house rules
    </button>
  );
}

/** The back button of a wide screen, next to the main button. */
export function BackAction({
  label,
  onBack,
  busy,
  buttonRef,
}: {
  label: string;
  onBack: () => void;
  busy: boolean;
  buttonRef: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={buttonRef}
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
  busy,
  buttonRef,
  children,
}: {
  label: string;
  onBack: () => void;
  /** A request runs. The button does nothing until its end. */
  busy: boolean;
  buttonRef: Ref<HTMLButtonElement>;
  children: ReactNode;
}) {
  return (
    <div className="back-bar">
      <button
        ref={buttonRef}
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
  errorCount,
  type = "button",
  variant = "primary",
  back,
  buttonRef,
  onClick,
}: {
  label: string;
  busyLabel: string;
  busy: boolean;
  error: string | null;
  /** It becomes larger with each error, also if the text stays the same. */
  errorCount: number;
  type?: "button" | "submit";
  variant?: "primary" | "outline";
  /** The button on the left of the main button. */
  back?: ReactNode;
  buttonRef?: Ref<HTMLButtonElement>;
  onClick?: () => void;
}) {
  const actions = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Enter works from each part of the page, so the error can be outside the window.
    if (errorCount > 0) actions.current!.scrollIntoView({ block: "nearest" });
  }, [errorCount]);
  return (
    <div ref={actions} className="actions">
      {/* The element exists before its text, so a screen reader announces the text. */}
      <div role="alert">{error && <p className="notice">{error}</p>}</div>
      <div className="action-row">
        {back}
        <button
          ref={buttonRef}
          type={type}
          className={`action ${variant}`}
          aria-disabled={busy}
          onClick={onClick}
        >
          {busy ? busyLabel : label}
        </button>
      </div>
    </div>
  );
}
