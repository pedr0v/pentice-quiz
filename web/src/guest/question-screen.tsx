import { type FormEvent, type ReactNode, useRef } from "react";
import { useAction } from "../shared/use-action.ts";
import type { AttemptView, OptionId } from "./api.ts";
import { OPTION_KEYS, useOptionKeys } from "./option-keys.ts";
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
import { KEYBOARD, useMedia, WIDE } from "./use-media.ts";

export function QuestionScreen({
  building,
  question,
  selected,
  total,
  notice,
  backLabel,
  nextLabel,
  areKeysOn,
  onKeysChange,
  onSelect,
  onBack,
  onNext,
  describe,
}: {
  building: string;
  question: AttemptView["questions"][number];
  /** The options that the guest selected. They can be different from the saved answer. */
  selected: OptionId[];
  total: number;
  /** The notice of the changed house rules, or null. */
  notice: ReactNode;
  backLabel: string;
  nextLabel: string;
  /** The guest can turn the answer keys off, because speech input can press a letter by accident. */
  areKeysOn: boolean;
  onKeysChange: (areOn: boolean) => void;
  onSelect: (optionIds: OptionId[]) => void;
  onBack: () => void;
  /** Saves the answer and opens the next screen. */
  onNext: (optionIds: OptionId[]) => Promise<void>;
  describe: Describe;
}) {
  const { position, section, prompt, options, multiple, selectedOptionIds } = question;
  const { busy, error, errorCount, showError, run } = useAction((failure) => {
    const message = describe(failure);
    return message && `Your answer is not saved. ${message}`;
  });
  const isWide = useMedia(WIDE);
  const hasKeyboard = useMedia(KEYBOARD);
  const hasAnswerKeys = hasKeyboard && areKeysOn;
  const backRef = useMovingFocus();
  const form = useRef<HTMLFormElement>(null);
  useOptionKeys(form, { isOn: hasKeyboard && !busy, hasAnswerKeys });
  const number = position + 1;
  const title = `Question ${number} of ${total}`;
  useTitle(title);

  function select(id: OptionId, isOn: boolean): void {
    // The options have `aria-disabled` and not `disabled`, which drops the focus of the guest.
    if (busy) return;
    showError(null);
    if (multiple) {
      onSelect(isOn ? [...selected, id].toSorted() : selected.filter((other) => other !== id));
    } else onSelect([id]);
  }

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (selected.length === 0) return showError("Choose an answer to continue.");
    void run(() => onNext(selected));
  }

  const isSaved = selected.length > 0 && selected.join() === selectedOptionIds?.join();
  // Separate text nodes: one string has another kerning, and the phone layout must not change.
  const step = (
    <>
      Question {number} of {total}
    </>
  );
  return (
    <>
      {isWide && <GuestHeader building={building} />}
      <main className="screen column">
        {isWide ? (
          <p className="step">{step}</p>
        ) : (
          <BackBar label={backLabel} onBack={onBack} busy={busy} buttonRef={backRef}>
            {step}
          </BackBar>
        )}
        <div className="progress" role="img" aria-label={title}>
          {Array.from({ length: total }, (_, index) => (
            <div
              key={index}
              className={index < position ? "done" : index === position ? "current" : "open"}
            />
          ))}
        </div>
        {notice}
        <form ref={form} className="question" onSubmit={submit}>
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
            aria-disabled={busy}
            aria-labelledby="heading"
            aria-describedby="hint"
          >
            {options.map(({ id, text }, index) => (
              <label key={id} className="option">
                <input
                  type={multiple ? "checkbox" : "radio"}
                  name={`question-${position}`}
                  checked={selected.includes(id)}
                  aria-keyshortcuts={
                    hasAnswerKeys ? `${OPTION_KEYS[index]} ${index + 1}` : undefined
                  }
                  onChange={(event) => select(id, event.target.checked)}
                />
                <span>{text}</span>
                {hasAnswerKeys && (
                  <kbd className="option-key" aria-hidden="true">
                    {OPTION_KEYS[index]}
                  </kbd>
                )}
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
            errorCount={errorCount}
            back={
              isWide && (
                <BackAction label={backLabel} onBack={onBack} busy={busy} buttonRef={backRef} />
              )
            }
          />
          <p className="footnote">
            {isSaved
              ? "Your answer is saved. You can close this page and come back."
              : "Your answer is saved when you continue. You can close this page and come back."}
          </p>
          {hasKeyboard && (
            <div className="keys-note">
              <span role="status">
                {areKeysOn
                  ? "Keys A to D or 1 to 4 choose an answer. Enter continues."
                  : "The answer keys are off. Enter continues."}
              </span>
              <button type="button" onClick={() => onKeysChange(!areKeysOn)}>
                {areKeysOn ? "Turn off answer keys" : "Turn on answer keys"}
              </button>
            </div>
          )}
        </form>
      </main>
    </>
  );
}
