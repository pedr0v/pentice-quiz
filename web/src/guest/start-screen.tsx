import { useAction } from "../shared/use-action.ts";
import { capitalize, numberWord, plural, topic } from "../shared/words.ts";
import type { InviteView } from "./api.ts";
import { type Describe, GuestHeader, Heading, MainAction, RulesLink, useTitle } from "./parts.tsx";

export function StartScreen({
  invite,
  isInProgress,
  onStart,
  onOpenRules,
  describe,
}: {
  invite: InviteView;
  isInProgress: boolean;
  onStart: () => Promise<void>;
  onOpenRules: () => void;
  describe: Describe;
}) {
  const { building, quizLength, oftenMissed, guestRef } = invite;
  const { busy, error, errorCount, run } = useAction(describe);
  useTitle(`Pre-arrival quiz, ${building.name}`);

  const rules =
    oftenMissed.length > 0
      ? `a few rules that guests often get wrong: ${oftenMissed.map(topic).join(", ")}`
      : "house rules to know before you arrive";
  return (
    <>
      <GuestHeader building={building.name} />
      <main className="screen wide-top start">
        <div className="intro start-intro">
          <Heading className="title-large">
            {capitalize(numberWord(quizLength))} {plural(quizLength, "question")} before you arrive.
          </Heading>
          <p className="lead">
            {building.name} has {rules}. This takes about two minutes, and it helps the front desk
            prepare for your stay.
          </p>
        </div>
        <ul className="facts">
          <li>One question at a time. You can go back.</li>
          <li>Some questions have more than one right answer.</li>
          <li>At the end you see the rule behind each answer.</li>
        </ul>
        {/* An open quiz is a check of what the guest knows. */}
        {!isInProgress && <RulesLink onOpen={onOpenRules} busy={busy} />}
        <div className="space" />
        <p className="booking">
          This link is for booking <strong>{guestRef}</strong>.
        </p>
        <MainAction
          label={isInProgress ? "Continue the quiz" : "Start the quiz"}
          busyLabel="Starting…"
          busy={busy}
          error={error}
          errorCount={errorCount}
          onClick={() => void run(onStart)}
        />
        <p className="footnote">Your score does not change your booking.</p>
      </main>
    </>
  );
}
