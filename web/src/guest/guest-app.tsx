import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, ConnectionError } from "../shared/api.ts";
import {
  type AttemptView,
  type GuestApi,
  guestApi,
  type InviteView,
  type OptionId,
} from "./api.ts";
import { readKeysChoice, saveKeysChoice } from "./answer-keys-choice.ts";
import { Loading, type Problem, ProblemScreen } from "./problem-screen.tsx";
import { QuestionScreen } from "./question-screen.tsx";
import { ResultScreen } from "./result-screen.tsx";
import { ReviewScreen } from "./review-screen.tsx";
import { RuleNotice } from "./rule-notice.tsx";
import { RulesScreen } from "./rules-screen.tsx";
import { StartScreen } from "./start-screen.tsx";
import {
  leaveOldViews,
  leaveView,
  openView,
  pushView,
  replaceView,
  resumeView,
  type View,
} from "./view.ts";

type Page =
  | { name: "loading" }
  | { name: "problem"; problem: Problem }
  | { name: "quiz"; invite: InviteView; attempt: AttemptView | null; view: View };

export function GuestApp({ token }: { token: string | null }) {
  const api = useMemo(() => guestApi(token ?? ""), [token]);
  const [page, setPage] = useState<Page>({ name: "loading" });
  const [areKeysOn, setAreKeysOn] = useState(readKeysChoice);
  // The selected options that are not saved. The house rules can take the place of the question, so
  // the question screen cannot keep them.
  const [draft, setDraft] = useState<{ question: string; optionIds: OptionId[] } | null>(null);
  // The back button of the browser can open another screen while a request runs. The link to the
  // house rules can do this too.
  const backCount = useRef(0);

  const hasResult = page.name === "quiz" && page.attempt !== null && "result" in page.attempt;

  useEffect(() => {
    void loadPage(api, token).then(setPage);
  }, [api, token]);

  useEffect(() => {
    const onBack = ({ state }: PopStateEvent) => {
      const view = (state as { view?: View } | null)?.view;
      const count = ++backCount.current;
      // The review must show the answers of the server. Another tab can change them. A result is
      // final, so the step back from the house rules needs no request and also works offline.
      if (view?.name === "review" && !hasResult) {
        void loadPage(api, token).then((next) => {
          if (backCount.current === count) setPage(next);
        });
      } else if (view) setPage((old) => (old.name === "quiz" ? { ...old, view } : old));
    };
    window.addEventListener("popstate", onBack);
    return () => window.removeEventListener("popstate", onBack);
  }, [api, token, hasResult]);

  async function reload(): Promise<void> {
    setPage({ name: "loading" });
    setDraft(null);
    setPage(await loadPage(api, token));
  }

  if (page.name === "loading") return <Loading />;
  if (page.name === "problem") {
    return <ProblemScreen problem={page.problem} onRetry={() => void reload()} />;
  }

  const { invite, attempt } = page;
  // Each path to a question ends here: a button, a link, the browser history and a reload.
  const view = openView(attempt, page.view);

  function go(next: View): void {
    pushView(next);
    if (next.name !== "rules") setDraft(null);
    setPage((old) => (old.name === "quiz" ? { ...old, view: next } : old));
  }

  function setInvite(change: Partial<InviteView>): void {
    setPage((old) =>
      old.name === "quiz" ? { ...old, invite: { ...old.invite, ...change } } : old,
    );
  }

  function setAttempt(next: AttemptView): void {
    setPage((old) => (old.name === "quiz" ? { ...old, attempt: next } : old));
  }

  function keepAnswer(position: number, selectedOptionIds: OptionId[]): void {
    setPage((old) => {
      if (old.name !== "quiz" || !old.attempt) return old;
      const { questions } = old.attempt;
      const saved = { ...questions[position]!, selectedOptionIds };
      return { ...old, attempt: { ...old.attempt, questions: questions.with(position, saved) } };
    });
  }

  /** Another tab can change or close the attempt, so the server has the true state. */
  async function refresh(attemptId: string, next: View): Promise<void> {
    const startCount = backCount.current;
    try {
      const [newInvite, newAttempt] = await Promise.all([api.invite(), api.attempt(attemptId)]);
      // A closed attempt has no other screen, so the guest sees it also after a step back.
      if (backCount.current !== startCount && newAttempt.status === "in_progress") return;
      const { status } = newAttempt;
      if (status === "expired" || status === "void") {
        setPage({ name: "problem", problem: `attempt_${status}` });
      } else setPage({ name: "quiz", invite: newInvite, attempt: newAttempt, view: next });
    } catch (error) {
      setPage({ name: "problem", problem: problemOf(error) });
    }
  }

  /**
   * Handles an error that the current screen cannot repair, and returns null. For the other
   * errors, it returns the message that the screen shows next to its button.
   */
  function describe(error: unknown): string | null {
    if (error instanceof ConnectionError) return "Check your internet connection and try again.";
    if (!(error instanceof ApiError)) throw error;
    if (error.code === "retake_not_ready") {
      return "Without the questions you got right, we do not have enough for another quiz now. Your result stays the same.";
    }
    if (error.code === "bank_too_small") {
      return "This building does not have enough questions for another quiz now. Your result stays the same.";
    }
    if (error.code === "attempt_closed") {
      // The guest sent the quiz in another tab, or its time ran out.
      void refresh(attempt!.id, view);
      return null;
    }
    if (error.code === "quiz_not_ready" && attempt === null) {
      setInvite({ ready: false });
      return null;
    }
    if (["quiz_not_ready", "attempt_void"].includes(error.code) || error.status === 401) {
      setPage({ name: "problem", problem: problemOf(error) });
      return null;
    }
    if (error.status === 409 || error.code === "missing_answers") {
      void reload();
      return null;
    }
    return "The problem is on our side. Wait a moment and try again.";
  }

  async function start(retake: boolean): Promise<void> {
    const created = await api.start(retake);
    setAttempt(created);
    go(resumeView(created));
  }

  const isInQuiz =
    attempt !== null && !hasResult && (view.name === "question" || view.name === "review");
  function openRules(): void {
    backCount.current += 1;
    go({ name: "rules", fromQuiz: isInQuiz });
  }

  if (view.name === "rules") {
    return (
      <RulesScreen
        building={invite.building.name}
        backLabel={
          hasResult ? "Back to my result" : view.fromQuiz ? "Back to the quiz" : "Back to the start"
        }
        onBack={leaveView}
        onLoad={api.rules}
        describe={describe}
      />
    );
  }
  const { ruleChanges } = invite;
  const notice = ruleChanges ? (
    <RuleNotice
      // Another list is a new notice: it starts again at its title and with its first changes.
      key={ruleChanges.fingerprint}
      ruleChanges={ruleChanges}
      onSee={() => api.seeRuleChanges(ruleChanges.fingerprint)}
      onChange={(next) => setInvite({ ruleChanges: next })}
      onOpenRules={openRules}
      describe={describe}
    />
  ) : null;
  if (attempt && "result" in attempt) {
    return (
      <ResultScreen
        attempt={attempt}
        attemptsRemaining={invite.attemptsRemaining}
        onRetake={() => start(true)}
        onOpenRules={openRules}
        describe={describe}
      />
    );
  }
  const question = view.name === "question" ? attempt?.questions[view.position] : undefined;
  if (attempt && view.name === "question" && question) {
    const { position } = question;
    const key = `${attempt.id}/${position}`;
    const counted = attempt.questions.filter(({ isVoid }) => !isVoid);
    const previous = counted.findLast((other) => other.position < position);
    const following = counted.find((other) => other.position > position);
    const toReview = !following || view.fromReview === true;
    return (
      <QuestionScreen
        key={key}
        building={attempt.building.name}
        question={question}
        selected={draft?.question === key ? draft.optionIds : (question.selectedOptionIds ?? [])}
        total={attempt.questions.length}
        backLabel={previous ? "Previous question" : "Back to the start"}
        nextLabel={toReview ? "Review my answers" : "Next question"}
        areKeysOn={areKeysOn}
        onKeysChange={(areOn) => {
          setAreKeysOn(areOn);
          saveKeysChoice(areOn);
        }}
        onSelect={(optionIds) => setDraft({ question: key, optionIds })}
        onBack={() =>
          go(previous ? { name: "question", position: previous.position } : { name: "start" })
        }
        onNext={async (optionIds: OptionId[]) => {
          const startCount = backCount.current;
          if (question.selectedOptionIds?.join() !== optionIds.join()) {
            await api.saveAnswer(attempt.id, position, optionIds);
            keepAnswer(position, optionIds);
          }
          // The guest can already select an answer of another question.
          setDraft((old) => (old?.question === key ? null : old));
          if (backCount.current !== startCount) return;
          if (!toReview) return go({ name: "question", position: following.position });
          pushView({ name: "review" });
          await refresh(attempt.id, { name: "review" });
        }}
        describe={describe}
      />
    );
  }
  if (attempt && view.name === "review") {
    return (
      <ReviewScreen
        attempt={attempt}
        onOpen={go}
        onSubmit={async () => {
          await api.submit(attempt.id);
          await refresh(attempt.id, view);
          leaveOldViews();
        }}
        describe={describe}
      />
    );
  }
  if (attempt === null && !invite.ready) {
    return <ProblemScreen problem="quiz_not_ready" notice={notice} onRetry={() => void reload()} />;
  }
  return (
    <StartScreen
      invite={invite}
      isInProgress={attempt !== null}
      notice={notice}
      onStart={async () => (attempt ? go(resumeView(attempt)) : start(false))}
      onOpenRules={openRules}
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
    case "attempt_void":
      return error.code;
    default:
      return "server_problem";
  }
}
