import type { ReactNode } from "react";
import { GuestHeader, Heading, useTitle } from "./parts.tsx";

type Text = { title: string; text: string; action?: string };

const PROBLEMS = {
  invalid_invite: {
    title: "This link does not work.",
    text: "Open the quiz from the link in your message again. If it still does not open, ask the front desk for a new link.",
  },
  invite_expired: {
    title: "This link has expired.",
    text: "Ask the front desk for a new link. If you already sent your answers, the front desk has them.",
  },
  invite_revoked: {
    title: "This link is turned off.",
    text: "The front desk turned it off. Ask them for the link that replaces it.",
  },
  quiz_not_ready: {
    title: "The quiz is not ready yet.",
    text: "There are not enough questions for this building yet. Try again later. If the quiz still does not open, tell the front desk.",
    action: "Try again",
  },
  attempt_expired: {
    title: "Your quiz ran out of time.",
    text: "It was open for too long, so your answers were not sent. You can start again. This does not use up one of your tries.",
    action: "Start again",
  },
  attempt_void: {
    title: "This quiz cannot be scored.",
    text: "We found a problem with each of its questions and removed them. You can start again. This does not use up one of your tries.",
    action: "Start again",
  },
  no_connection: {
    title: "We cannot reach the quiz.",
    text: "Check your internet connection, then try again. The answers that you saved are safe.",
    action: "Try again",
  },
  server_problem: {
    title: "Something went wrong.",
    text: "The problem is on our side. Wait a moment, then try again. The answers that you saved are safe.",
    action: "Try again",
  },
} satisfies Record<string, Text>;

export type Problem = keyof typeof PROBLEMS;

/** A state in which the guest cannot continue. The text says what to do. */
export function ProblemScreen({
  problem,
  notice = null,
  onRetry,
}: {
  problem: Problem;
  /** The notice of the changed house rules. It is above the heading. */
  notice?: ReactNode;
  onRetry: () => void;
}) {
  const { title, text, action }: Text = PROBLEMS[problem];
  useTitle(title);
  return (
    <>
      <GuestHeader />
      <main className="screen wide-top problem">
        {notice}
        <div className="intro start-intro">
          <Heading className="title-medium" isBelowNotice={notice !== null}>
            {title}
          </Heading>
          <p className="lead">{text}</p>
        </div>
        <div className="space" />
        {action && (
          <button type="button" className="action primary" onClick={onRetry}>
            {action}
          </button>
        )}
      </main>
    </>
  );
}

export function Loading() {
  return (
    <>
      <GuestHeader />
      <main className="screen wide-top problem">
        <p className="lead start-intro" role="status">
          Opening your quiz…
        </p>
      </main>
    </>
  );
}
