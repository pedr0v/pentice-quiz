const KEY = "pentice.answer-keys";

/** The guest can turn the answer keys off. They are on if the browser has no other choice. */
export function readKeysChoice(): boolean {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}

/** Keeps the choice for a later visit. A browser can refuse the storage: then it is for this visit. */
export function saveKeysChoice(isOn: boolean): void {
  try {
    if (isOn) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, "off");
  } catch {
    // The page still has the choice in its state.
  }
}
