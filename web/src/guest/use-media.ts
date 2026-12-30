import { useSyncExternalStore } from "react";

/** The actions are below the content and not at the bottom of the window. `guest.css` has the same width. */
export const WIDE = "(min-width: 700px)";

/** A screen can have two columns. `guest.css` has the same width. */
export const DESKTOP = "(min-width: 900px)";

/** A desktop with a mouse, so the guest also has a keyboard. */
export const KEYBOARD = `${DESKTOP} and (hover: hover) and (pointer: fine)`;

/**
 * Tells if a media query is true. A screen uses it where the wide layout has another order of
 * elements, because the focus order must agree with the order on the screen.
 */
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    () => window.matchMedia(query).matches,
  );
}
