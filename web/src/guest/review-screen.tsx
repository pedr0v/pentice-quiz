import type { ReactNode } from "react";
import { useAction } from "../shared/use-action.ts";
import type { AttemptView } from "./api.ts";
import {
  BackAction,
  BackBar,
  type Describe,
  GuestHeader,
  Heading,
  MainAction,
  useMovingFocus,
  useTitle,
} from "./parts.tsx";
import { useMedia, WIDE } from "./use-media.ts";
import { needsAnswer, type View } from "./view.ts";

export function ReviewScreen({
  attempt: { building, questions },
  notice,
  onOpen,
  onSubmit,
  describe,
}: {
  attempt: AttemptView;
  /** The notice of the changed house rules, or null. */
  notice: ReactNode;
  onOpen: (view: View) => void;
  onSubmit: () => Promise<void>;
  describe: Describe;
}) {
  const { busy, error, errorCount, run } = useAction((failure) => {
    const message = describe(failure);
    return message && `Your answers are not sent. ${message}`;
  });
  useTitle("Check your answers");
  const isWide = useMedia(WIDE);
  const backRef = useMovingFocus();
  const counted = questions.filter(({ isVoid }) => !isVoid);
  const missing = questions.filter(needsAnswer);
  const firstMissing = missing[0];
  const last = counted.at(-1);
  const edit = (position: number) => onOpen({ name: "question", position, fromReview: true });
  const step = (
    <>
      {counted.length - missing.length} of {counted.length} answered
    </>
  );
  const backLabel = last ? `Back to question ${last.position + 1}` : "Back to the start";
  const onBack = () =>
    onOpen(last ? { name: "question", position: last.position } : { name: "start" });
  return (
    <>
      {isWide && <GuestHeader building={building.name} />}
      <main className="screen column">
        {isWide ? (
          <p className="step">{step}</p>
        ) : (
          <BackBar label={backLabel} onBack={onBack} busy={busy} buttonRef={backRef}>
            {step}
          </BackBar>
        )}
        {notice}
        <div className="intro review-intro">
          <Heading className="title-medium">Check your answers.</Heading>
          <p className="lead small">
            You can change any of them now. After you send, they are final.
          </p>
        </div>
        <ol className="answers">
          {questions.map(({ position, prompt, options, selectedOptionIds, isVoid }) => (
            <li key={position}>
              <div className="answer-number">{position + 1}</div>
              <div className="answer-text">
                <div className="answer-prompt">{prompt}</div>
                {isVoid && (
                  <div className="answer-value">We removed this one. It does not count.</div>
                )}
                {!isVoid && selectedOptionIds === null && (
                  <div className="answer-value">No answer yet</div>
                )}
                {options
                  .filter(({ id }) => !isVoid && selectedOptionIds?.includes(id))
                  .map(({ id, text }) => (
                    <div key={id} className="answer-value">
                      {text}
                    </div>
                  ))}
              </div>
              {!isVoid && (
                <button
                  type="button"
                  className="text-button"
                  aria-label={`Change answer ${position + 1}`}
                  aria-disabled={busy}
                  onClick={busy ? undefined : () => edit(position)}
                >
                  Change
                </button>
              )}
            </li>
          ))}
        </ol>
        <div className="space" />
        <MainAction
          label={firstMissing ? `Answer question ${firstMissing.position + 1}` : "Send my answers"}
          busyLabel="Sending…"
          busy={busy}
          error={error}
          errorCount={errorCount}
          back={
            isWide && (
              <BackAction label={backLabel} onBack={onBack} busy={busy} buttonRef={backRef} />
            )
          }
          onClick={() => (firstMissing ? edit(firstMissing.position) : void run(onSubmit))}
        />
      </main>
    </>
  );
}
