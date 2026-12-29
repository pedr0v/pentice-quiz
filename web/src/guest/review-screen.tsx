import { useAction } from "../shared/use-action.ts";
import type { AttemptView } from "./api.ts";
import { BackBar, type Describe, Heading, MainAction, useTitle } from "./parts.tsx";

export function ReviewScreen({
  attempt: { questions },
  onOpen,
  onSubmit,
  describe,
}: {
  attempt: AttemptView;
  onOpen: (position: number, fromReview: boolean) => void;
  onSubmit: () => Promise<void>;
  describe: Describe;
}) {
  const { busy, error, run } = useAction((failure) => {
    const message = describe(failure);
    return message && `Your answers are not sent. ${message}`;
  });
  useTitle("Check your answers");
  const missing = questions.filter(({ selectedOptionIds }) => selectedOptionIds === null);
  const firstMissing = missing[0];
  const last = questions.length - 1;
  return (
    <main className="screen">
      <BackBar
        label={`Back to question ${last + 1}`}
        onBack={() => onOpen(last, false)}
        busy={busy}
      >
        {questions.length - missing.length} of {questions.length} answered
      </BackBar>
      <div className="intro review-intro">
        <Heading className="title-medium">Check your answers.</Heading>
        <p className="lead small">
          You can change any of them now. After you send, they are final.
        </p>
      </div>
      <ol className="answers">
        {questions.map(({ position, prompt, options, selectedOptionIds }) => (
          <li key={position}>
            <div className="answer-number">{position + 1}</div>
            <div className="answer-text">
              <div className="answer-prompt">{prompt}</div>
              {selectedOptionIds === null && <div className="answer-value">No answer yet</div>}
              {options
                .filter(({ id }) => selectedOptionIds?.includes(id))
                .map(({ id, text }) => (
                  <div key={id} className="answer-value">
                    {text}
                  </div>
                ))}
            </div>
            <button
              type="button"
              className="text-button"
              aria-label={`Change answer ${position + 1}`}
              aria-disabled={busy}
              onClick={busy ? undefined : () => onOpen(position, true)}
            >
              Change
            </button>
          </li>
        ))}
      </ol>
      <div className="space" />
      <MainAction
        label={firstMissing ? `Answer question ${firstMissing.position + 1}` : "Send my answers"}
        busyLabel="Sending…"
        busy={busy}
        error={error}
        onClick={() => (firstMissing ? onOpen(firstMissing.position, true) : void run(onSubmit))}
      />
    </main>
  );
}
