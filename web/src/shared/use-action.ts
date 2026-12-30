import { useRef, useState } from "react";

/**
 * Runs one action at a time and keeps its error message for the screen.
 * A second click during the first request does nothing.
 */
export function useAction(describe: (error: unknown) => string | null) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two errors can have the same text, and a screen must see that the second one is new.
  const [errorCount, setErrorCount] = useState(0);
  const isRunning = useRef(false);

  function showError(message: string | null): void {
    setError(message);
    if (message !== null) setErrorCount((count) => count + 1);
  }

  async function run(action: () => Promise<void>): Promise<void> {
    if (isRunning.current) return;
    isRunning.current = true;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (failure) {
      showError(describe(failure));
    } finally {
      isRunning.current = false;
      setBusy(false);
    }
  }
  return { busy, error, errorCount, showError, run };
}
