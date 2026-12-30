import { type RefObject, useEffect } from "react";

/** The key of each option, in the order of the screen. */
export const OPTION_KEYS = ["A", "B", "C", "D"];

const CONTROLS = "a, button, input, select, textarea, [contenteditable]";
const TEXT_CONTROLS =
  "input:not([type=radio], [type=checkbox]), select, textarea, [contenteditable]";

/**
 * The keys of the question screen. A to D and 1 to 4 click an option, and Enter submits the form.
 * The native keys continue to work: the arrows and Space on an option, Enter on a control.
 */
export function useOptionKeys(form: RefObject<HTMLFormElement | null>, isOn: boolean): void {
  useEffect(() => {
    if (!isOn) return;
    function onKeyDown(event: KeyboardEvent): void {
      const { key, target } = event;
      const isIn = (selector: string) => target instanceof Element && !!target.closest(selector);
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
        // The browser submits the form also for Enter with a modifier key.
        if (key === "Enter" && isIn("fieldset")) event.preventDefault();
        return;
      }
      // A key that the guest holds down must not answer the next question.
      if (event.repeat || event.isComposing || event.defaultPrevented) return;

      if (key === "Enter") {
        // On a control, the browser already submits the form or clicks the button.
        if (isIn(CONTROLS)) return;
        event.preventDefault();
        form.current?.requestSubmit();
        return;
      }
      if (isIn(TEXT_CONTROLS)) return;
      const letter = OPTION_KEYS.indexOf(key.toUpperCase());
      const index = letter === -1 ? ["1", "2", "3", "4"].indexOf(key) : letter;
      const option = form.current?.querySelectorAll<HTMLInputElement>("fieldset input")[index];
      if (!option) return;
      event.preventDefault();
      // The focus makes a screen reader say the option and its new state.
      option.focus();
      option.click();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [form, isOn]);
}
