import { type FormEvent, useState } from "react";
import { useAction } from "../shared/use-action.ts";
import type { AttemptView, OptionId } from "./api.ts";
import { BackBar, type Describe, Heading, MainAction, useTitle } from "./parts.tsx";

export function QuestionScreen({
  question,
  total,
  nextLabel,
  onBack,
  onNext,
  describe,
}: {
  question: AttemptView["questions"][number];
  total: number;
  nextLabel: string;
  onBack: () => void;
  /** Saves the answer and opens the next screen. */
  onNext: (optionIds: OptionId[]) => Promise<void>;
  describe: Describe;
}) {
  const { position, section, prompt, options, multiple, selectedOptionIds } = question;
  const [selected, setSelected] = useState<OptionId[]>(selectedOptionIds ?? []);
  const { busy, error, setError, run } = useAction((failure) => {
    const message = describe(failure);
    return message && `Your answer is not saved. ${message}`;
  });
  const number = position + 1;
  useTitle(`Question ${number} of ${total}`);

  function select(id: OptionId, isOn: boolean): void {
    setError(null);
    if (multiple) {
      setSelected(isOn ? [...selected, id].toSorted() : selected.filter((other) => other !== id));
    } else setSelected([id]);
  }

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (selected.length === 0) return setError("Choose an answer to continue.");
    void run(() => onNext(selected));
  }

  const isSaved = selected.length > 0 && selected.join() === selectedOptionIds?.join();
  return (
    <main className="screen">
      <BackBar
        label={position === 0 ? "Back to the start" : "Previous question"}
        onBack={onBack}
        busy={busy}
      >
        Question {number} of {total}
      </BackBar>
      <div className="progress" role="img" aria-label={`Question ${number} of ${total}`}>
        {Array.from({ length: total }, (_, index) => (
          <div
            key={index}
            className={index < position ? "done" : index === position ? "current" : "open"}
          />
        ))}
      </div>
      <form className="question" onSubmit={submit}>
        <div className="intro question-intro">
          <div className="section-name">{section}</div>
          <Heading className="title-question">{prompt}</Heading>
          <p className="hint" id="hint">
            {multiple
              ? "Select all that apply. A wrong choice takes points away."
              : "Choose one answer."}
          </p>
        </div>
        <fieldset
          className="options"
          disabled={busy}
          aria-labelledby="heading"
          aria-describedby="hint"
        >
          {options.map(({ id, text }) => (
            <label key={id} className="option">
              <input
                type={multiple ? "checkbox" : "radio"}
                name={`question-${position}`}
                checked={selected.includes(id)}
                onChange={(event) => select(id, event.target.checked)}
              />
              <span>{text}</span>
            </label>
          ))}
        </fieldset>
        <div className="space" />
        <MainAction
          type="submit"
          label={error && selected.length > 0 ? "Try again" : nextLabel}
          busyLabel="Saving…"
          busy={busy}
          error={error}
        />
        <p className="footnote">
          {isSaved
            ? "Your answer is saved. You can close this page and come back."
            : "Your answer is saved when you continue. You can close this page and come back."}
        </p>
      </form>
    </main>
  );
}
