import type { ReactNode } from "react";
import { Icon } from "../shared/icons.tsx";
import { useAction } from "../shared/use-action.ts";
import { capitalize, numberWord, percent, plural } from "../shared/words.ts";
import type { SubmittedAttempt } from "./api.ts";
import {
  type Describe,
  GuestHeader,
  Heading,
  MainAction,
  RulesLink,
  useMovingFocus,
  useTitle,
} from "./parts.tsx";
import { DESKTOP, useMedia } from "./use-media.ts";

type Answered = SubmittedAttempt["questions"][number] &
  SubmittedAttempt["result"]["questions"][number];

export function ResultScreen({
  attempt: { building, questions, result },
  attemptsRemaining,
  notice,
  onRetake,
  onOpenRules,
  describe,
}: {
  attempt: SubmittedAttempt;
  attemptsRemaining: number;
  /** The notice of the changed house rules, or null. It is above the heading. */
  notice: ReactNode;
  onRetake: () => Promise<void>;
  onOpenRules: () => void;
  describe: Describe;
}) {
  const { busy, error, errorCount, run } = useAction(describe);
  const isDesktop = useMedia(DESKTOP);
  const retakeRef = useMovingFocus();
  useTitle(`Your result: ${percent(result.percentage)}`);

  // The result has no entry for a void question.
  const answered: Answered[] = result.questions.map((scored) => ({
    ...questions[scored.position]!,
    ...scored,
  }));
  const removed = questions.filter(({ isVoid }) => isVoid);
  const missed = answered.filter(({ outcome }) => outcome !== "correct");
  const known = answered.filter(({ outcome }) => outcome === "correct");
  const count = (outcome: Answered["outcome"]) =>
    answered.filter((question) => question.outcome === outcome).length;
  const summary = [
    [count("correct"), "right"],
    [count("partial"), "partly right"],
    [count("wrong"), "wrong"],
  ]
    .filter(([value]) => value !== 0)
    .map(([value, word]) => `${value} ${word}`)
    .join(", ");

  const retake = (
    <div className="retake">
      {attemptsRemaining > 0 ? (
        <>
          <MainAction
            variant="outline"
            label="Take the quiz again"
            busyLabel="Starting…"
            busy={busy}
            error={error}
            errorCount={errorCount}
            buttonRef={retakeRef}
            onClick={() => void run(onRetake)}
          />
          <p className="footnote">
            You have {numberWord(attemptsRemaining)} more{" "}
            {plural(attemptsRemaining, "try", "tries")}. A new quiz never repeats a question you got
            right.
          </p>
        </>
      ) : (
        <p className="footnote">
          You have no more tries. If a rule is not clear, ask the front desk at check-in.
        </p>
      )}
    </div>
  );
  return (
    <>
      <GuestHeader building={building.name} />
      <main className="screen result">
        {notice}
        <div className="result-summary">
          <div className="score">
            <div className="score-label">Your score</div>
            <p className="score-value">{percent(result.percentage)}</p>
            <Heading className="title-result" isBelowNotice={notice !== null}>
              {result.passed ? "You passed." : "You did not pass this time."}
            </Heading>
            <p className="lead">
              The front desk has your result.{" "}
              {missed.length === 0
                ? "You know each rule that we asked about."
                : `You missed ${numberWord(missed.length)} ${plural(missed.length, "rule")}, and we will go over ${missed.length === 1 ? "it" : "them"} with you at check-in.`}
            </p>
          </div>
          <div className="outcomes">
            <div className="outcome-bar" role="img" aria-label={summary}>
              {answered.map(({ position, outcome }) => (
                <div key={position} className={outcome} />
              ))}
            </div>
            <p>
              {summary}. Later questions count a little more. You need{" "}
              {Math.round(result.passThreshold * 100)}% to pass.
            </p>
          </div>

          {/* The notice has the same link. */}
          {notice === null && <RulesLink onOpen={onOpenRules} busy={busy} />}
          {isDesktop && retake}
        </div>
        <div>
          {missed.length > 0 && (
            <section>
              <h2>
                {capitalize(numberWord(missed.length))} {plural(missed.length, "rule")} to read
                again
              </h2>
              {missed.map((question) => (
                <MissedRule
                  key={question.position}
                  question={question}
                  maxPoints={result.maxScore}
                />
              ))}
            </section>
          )}
          {known.length > 0 && (
            <section>
              <h2>
                {capitalize(numberWord(known.length))} {plural(known.length, "rule")} you know
              </h2>
              <ul className="known">
                {known.map(({ position, prompt, options, correctOptionIds }) => (
                  <li key={position}>
                    <span className="known-prompt">{prompt}</span>
                    {options
                      .filter(({ id }) => correctOptionIds.includes(id))
                      .map(({ id, text }) => (
                        <span key={id} className="known-answer">
                          {text}
                        </span>
                      ))}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {removed.length > 0 && (
            <section>
              <h2>
                {capitalize(numberWord(removed.length))} {plural(removed.length, "question")} we
                removed
              </h2>
              <p className="removed-reason">
                We found a problem with {removed.length === 1 ? "this question" : "these questions"}{" "}
                after you started, so {removed.length === 1 ? "it does" : "they do"} not count in
                your score.
              </p>
              <ul className="known">
                {removed.map(({ position, prompt }) => (
                  <li key={position}>
                    <span className="known-prompt">{prompt}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
        {!isDesktop && retake}
      </main>
    </>
  );
}

function MissedRule({ question, maxPoints }: { question: Answered; maxPoints: number }) {
  const { section, prompt, options, multiple, points, quotes } = question;
  const isSelected = ({ id }: Answered["options"][number]) =>
    question.selectedOptionIds.includes(id);
  const isRight = ({ id }: Answered["options"][number]) => question.correctOptionIds.includes(id);
  const found = options.filter((option) => isSelected(option) && isRight(option));
  const wrong = options.filter((option) => isSelected(option) && !isRight(option));
  const notFound = options.filter((option) => !isSelected(option) && isRight(option));
  return (
    <article className="card">
      <div className="card-top">
        <div className="section-name">{section}</div>
        <div className="points">
          {Number(points.toFixed(1))} of {maxPoints} points
        </div>
      </div>
      <h3>{prompt}</h3>
      <Answers label="You selected, correctly" icon="check" options={found} />
      <Answers
        label={multiple ? "You selected, but this is wrong" : "You answered"}
        icon="cross"
        options={wrong}
      />
      <Answers
        label={
          !multiple
            ? "The right answer"
            : found.length > 0
              ? "Also true, and you did not select it"
              : plural(notFound.length, "The right answer")
        }
        icon={found.length > 0 ? "plus" : "check"}
        options={notFound}
        isStrong
      />
      {found.length > 0 && wrong.length > 0 && (
        <p className="penalty">
          Your wrong {plural(wrong.length, "choice")} took away {points === 0 ? "all" : "some of"}{" "}
          the points for the right {plural(found.length, "one")}.
        </p>
      )}
      <div className="rule">
        <div className="answers-label">The rule, from the house rules</div>
        {quotes.map((quote) => (
          <p key={quote} className="quote">
            “{quote}”
          </p>
        ))}
      </div>
    </article>
  );
}

function Answers({
  label,
  icon,
  options,
  isStrong = false,
}: {
  label: string;
  icon: "check" | "cross" | "plus";
  options: Answered["options"];
  isStrong?: boolean;
}) {
  if (options.length === 0) return null;
  return (
    <div className={`answer-group ${icon}${isStrong ? " strong" : ""}`}>
      <div className="answers-label">{label}</div>
      {options.map(({ id, text }) => (
        <div key={id} className="answer-line">
          <Icon name={icon} />
          <span>{text}</span>
        </div>
      ))}
    </div>
  );
}
