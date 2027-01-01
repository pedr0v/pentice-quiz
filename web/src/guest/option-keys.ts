import { type RefObject, useEffect } from "react";

/** The key of each option, in the order of the screen. The digits 1 to 4 have the same order. */
export const OPTION_KEYS = ["A", "B", "C", "D"];

const CONTROLS = "a, button, input, select, textarea, [contenteditable]";
const TEXT_CONTROLS =
  "input:not([type=radio], [type=checkbox]), select, textarea, [contenteditable]";

/** The option that a key chooses, or -1. */
function optionIndex({ key, code, shiftKey }: KeyboardEvent): number {
  // Shift stops a letter. The French layout needs it for a digit.
  if (shiftKey && !/^[1-4]$/.test(key)) return -1;
  // The key at the place of A gives another character on a Cyrillic or a Greek layout, for example.
  const name = /^[a-z0-9]$/i.test(key) ? key : code.replace(/^(Key|Digit)(?=.$)/, "");
  if (name.length !== 1) return -1;
  const letter = OPTION_KEYS.indexOf(name.toUpperCase());
  return letter === -1 ? ["1", "2", "3", "4"].indexOf(name) : letter;
}

/**
 * The keys of the question screen. Enter submits the form. With `hasAnswerKeys`, A to D and 1 to 4
 * click an option. The native keys continue to work: the arrows and Space on an option, Enter on a
 * control.
 */
export function useOptionKeys(
  form: RefObject<HTMLFormElement | null>,
  { isOn, hasAnswerKeys }: { isOn: boolean; hasAnswerKeys: boolean },
): void {
  useEffect(() => {
    if (!isOn) return;
    function onKeyDown(event: KeyboardEvent): void {
      const { key, target } = event;
      const isIn = (selector: string) => target instanceof Element && !!target.closest(selector);
      const hasModifier = event.ctrlKey || event.metaKey || event.altKey;
      if (key === "Enter" && (hasModifier || event.shiftKey)) {
        // The browser submits the form also for Enter with a modifier key.
        if (isIn("fieldset")) event.preventDefault();
        return;
      }
      // A key that the guest holds down must not answer the next question.
      if (hasModifier || event.repeat || event.isComposing || event.defaultPrevented) return;

      // The guest reads the changed house rules there, so a key must not answer the question.
      if (isIn(".rule-notice")) return;
      if (key === "Enter") {
        // On a control, the browser already submits the form or clicks the button.
        if (isIn(CONTROLS)) return;
        event.preventDefault();
        form.current?.requestSubmit();
        return;
      }
      if (!hasAnswerKeys || isIn(TEXT_CONTROLS)) return;
      const options = form.current?.querySelectorAll<HTMLInputElement>("fieldset input");
      const option = options?.[optionIndex(event)];
      if (!option) return;
      event.preventDefault();
      // The focus makes a screen reader say the option and its new state.
      option.focus();
      option.click();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [form, isOn, hasAnswerKeys]);
}
