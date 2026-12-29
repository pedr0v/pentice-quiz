import type { AttemptView } from "./api.ts";

/** The screens between the start and the result. The result depends on the attempt only. */
export type View =
  | { name: "start" }
  | { name: "question"; position: number; fromReview?: boolean }
  | { name: "review" };

/** Each screen is one entry of the browser history. `depth` counts the entries of this page. */
type HistoryState = { view: View; depth: number };

const current = () => window.history.state as HistoryState | null;

export function pushView(view: View): void {
  window.history.pushState({ view, depth: (current()?.depth ?? 0) + 1 }, "");
}

export function replaceView(view: View): void {
  window.history.replaceState({ view, depth: current()?.depth ?? 0 }, "");
}

/**
 * Goes back to the first entry of this page. After the submit, the old question screens have
 * no use, and the back button must leave the page.
 */
export function leaveOldViews(): void {
  const depth = current()?.depth ?? 0;
  if (depth > 0) window.history.go(-depth);
}

type Question = AttemptView["questions"][number];

/** A void question needs no answer. */
export const needsAnswer = ({ isVoid, selectedOptionIds }: Question) =>
  !isVoid && selectedOptionIds === null;

/** The first question that needs an answer, or the review if there is none. */
export function resumeView(attempt: AttemptView | null): View {
  if (attempt === null) return { name: "start" };
  const open = attempt.questions.find(needsAnswer);
  return open ? { name: "question", position: open.position } : { name: "review" };
}
