import type { AttemptView } from "./api.ts";

/**
 * The screens of the page. The result has no view: it depends on the attempt only, and it takes the
 * place of each view except the house rules.
 */
export type View =
  | { name: "start" }
  | { name: "question"; position: number; fromReview?: boolean }
  | { name: "review" }
  | { name: "rules" };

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
 * Goes back to the screen from which the guest opened the current one. The house rules use it, so
 * their entry never stays behind a later screen.
 */
export function leaveView(): void {
  window.history.back();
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

/**
 * The screen that opens for a view. The front desk can remove a question while the guest has a link
 * to it, for example in the browser history. The nearest question that counts then opens, or the
 * review if no question counts. The house rules do not open during a quiz, because the quiz is a
 * check of what the guest knows. The guest then continues the quiz.
 */
export function openView(attempt: AttemptView | null, view: View): View {
  if (attempt === null) return view;
  if (view.name === "rules") return "result" in attempt ? view : resumeView(attempt);
  if (view.name !== "question") return view;
  const distance = ({ position }: Question) => Math.abs(position - view.position);
  const [nearest] = attempt.questions
    .filter(({ isVoid }) => !isVoid)
    .toSorted((a, b) => distance(a) - distance(b));
  return nearest ? { ...view, position: nearest.position } : { name: "review" };
}

/** The first question that needs an answer, or the review if there is none. */
export function resumeView(attempt: AttemptView | null): View {
  if (attempt === null) return { name: "start" };
  const open = attempt.questions.find(needsAnswer);
  return open ? { name: "question", position: open.position } : { name: "review" };
}
