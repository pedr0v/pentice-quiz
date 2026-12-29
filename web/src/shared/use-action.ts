import { useRef, useState } from "react";

/**
 * Runs one action at a time and keeps its error message for the screen.
 * A second click during the first request does nothing.
 */
export function useAction(describe: (error: unknown) => string | null) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isRunning = useRef(false);

  async function run(action: () => Promise<void>): Promise<void> {
    if (isRunning.current) return;
    isRunning.current = true;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (failure) {
      setError(describe(failure));
    } finally {
      isRunning.current = false;
      setBusy(false);
    }
  }
  return { busy, error, setError, run };
}
