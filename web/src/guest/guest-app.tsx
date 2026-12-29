import { useEffect, useMemo, useState } from "react";
import { ApiError, ConnectionError } from "../shared/api.ts";
import {
  type AttemptView,
  type GuestApi,
  guestApi,
  type InviteView,
  type OptionId,
} from "./api.ts";
import { Loading, type Problem, ProblemScreen } from "./problem-screen.tsx";
import { QuestionScreen } from "./question-screen.tsx";
import { ResultScreen } from "./result-screen.tsx";
import { ReviewScreen } from "./review-screen.tsx";
import { StartScreen } from "./start-screen.tsx";
import { leaveOldViews, pushView, replaceView, resumeView, type View } from "./view.ts";

type Page =
  | { name: "loading" }
  | { name: "problem"; problem: Problem }
  | { name: "quiz"; invite: InviteView; attempt: AttemptView | null; view: View };

export function GuestApp({ token }: { token: string | null }) {
  const api = useMemo(() => guestApi(token ?? ""), [token]);
  const [page, setPage] = useState<Page>({ name: "loading" });

  useEffect(() => {
    void loadPage(api, token).then(setPage);
    const onBack = ({ state }: PopStateEvent) => {
      const view = (state as { view?: View } | null)?.view;
      if (view) setPage((old) => (old.name === "quiz" ? { ...old, view } : old));
    };
    window.addEventListener("popstate", onBack);
    return () => window.removeEventListener("popstate", onBack);
  }, [api, token]);

  async function reload(): Promise<void> {
    setPage({ name: "loading" });
    setPage(await loadPage(api, token));
  }

  if (page.name === "loading") return <Loading />;
  if (page.name === "problem") {
    return <ProblemScreen problem={page.problem} onRetry={() => void reload()} />;
  }

  const { invite, attempt, view } = page;

  function go(next: View): void {
    pushView(next);
    setPage((old) => (old.name === "quiz" ? { ...old, view: next } : old));
  }

  function setAttempt(next: AttemptView): void {
    setPage((old) => (old.name === "quiz" ? { ...old, attempt: next } : old));
  }

  /**
   * Handles an error that the current screen cannot repair, and returns null. For the other
   * errors, it returns the message that the screen shows next to its button.
   */
  function describe(error: unknown): string | null {
    if (error instanceof ConnectionError) return "Check your internet connection and try again.";
    if (!(error instanceof ApiError)) throw error;
    if (error.code === "retake_not_ready") {
      return "There are not enough new questions for you yet. Try again in a few minutes. Your result stays the same.";
    }
    if (error.code === "attempt_closed") {
      void showClosedAttempt();
      return null;
    }
    if (error.status === 401 || error.code === "quiz_not_ready") {
      setPage({ name: "problem", problem: problemOf(error) });
      return null;
    }
    if (error.status === 409 || error.code === "missing_answers") {
      void reload();
      return null;
    }
    return "The problem is on our side. Wait a moment and try again.";
  }

  /** The guest sent the quiz in another tab, or its time ran out. */
  async function showClosedAttempt(): Promise<void> {
    try {
      const closed = await api.attempt(attempt!.id);
      if (closed.status === "expired") setPage({ name: "problem", problem: "attempt_expired" });
      else setAttempt(closed);
    } catch (error) {
      setPage({ name: "problem", problem: problemOf(error) });
    }
  }

  async function start(retake: boolean): Promise<void> {
    const created = await api.start(retake);
    setAttempt(created);
    go(resumeView(created));
  }

  if (attempt && "result" in attempt) {
    return (
      <ResultScreen
        attempt={attempt}
        attemptsRemaining={invite.attemptsRemaining}
        onRetake={() => start(true)}
        describe={describe}
      />
    );
  }
  const question = view.name === "question" ? attempt?.questions[view.position] : undefined;
  if (attempt && view.name === "question" && question) {
    const { position } = question;
    const isLast = position === attempt.questions.length - 1;
    const toReview = isLast || view.fromReview === true;
    return (
      <QuestionScreen
        key={`${attempt.id}/${position}`}
        question={question}
        total={attempt.questions.length}
        nextLabel={toReview ? "Review my answers" : "Next question"}
        onBack={() =>
          go(position === 0 ? { name: "start" } : { name: "question", position: position - 1 })
        }
        onNext={async (optionIds: OptionId[]) => {
          if (question.selectedOptionIds?.join() !== optionIds.join()) {
            await api.saveAnswer(attempt.id, position, optionIds);
            const saved = { ...question, selectedOptionIds: optionIds };
            setAttempt({ ...attempt, questions: attempt.questions.with(position, saved) });
          }
          go(toReview ? { name: "review" } : { name: "question", position: position + 1 });
        }}
        describe={describe}
      />
    );
  }
  if (attempt && view.name === "review") {
    return (
      <ReviewScreen
        attempt={attempt}
        onOpen={(position, fromReview) => go({ name: "question", position, fromReview })}
        onSubmit={async () => {
          const submitted = await api.submit(attempt.id);
          // The number of tries that remain changes with the submit.
          const updated = { ...invite, attemptsRemaining: invite.attemptsRemaining - 1 };
          setPage({ name: "quiz", invite: updated, attempt: submitted, view });
          leaveOldViews();
        }}
        describe={describe}
      />
    );
  }
  return (
    <StartScreen
      invite={invite}
      isInProgress={attempt !== null}
      onStart={async () => (attempt ? go(resumeView(attempt)) : start(false))}
      describe={describe}
    />
  );
}

/** Reads the state of the invite and gives the right screen for it. */
async function loadPage(api: GuestApi, token: string | null): Promise<Page> {
  if (token === null) return { name: "problem", problem: "invalid_invite" };
  try {
    const invite = await api.invite();
    const attempt = invite.currentAttempt ? await api.attempt(invite.currentAttempt.id) : null;
    if (attempt === null && !invite.ready) return { name: "problem", problem: "quiz_not_ready" };
    const view = resumeView(attempt);
    replaceView(view);
    return { name: "quiz", invite, attempt, view };
  } catch (error) {
    return { name: "problem", problem: problemOf(error) };
  }
}

function problemOf(error: unknown): Problem {
  if (error instanceof ConnectionError) return "no_connection";
  if (!(error instanceof ApiError)) throw error;
  switch (error.code) {
    case "invalid_invite":
    case "invite_expired":
    case "invite_revoked":
    case "quiz_not_ready":
      return error.code;
    default:
      return "server_problem";
  }
}
