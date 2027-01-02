import { useEffect, useId, useRef, useState } from "react";
import type { DeliveryChannel, RuleChangesView } from "../../../src/rule-updates/contract.ts";
import { calendarDay } from "../shared/calendar.ts";
import { changeKey, RuleChangeText } from "../shared/rule-change.tsx";
import { useAction } from "../shared/use-action.ts";
import { capitalize, numberWord, plural } from "../shared/words.ts";
import { type Describe, MainAction, RulesLink, startAt, startAtHeading } from "./parts.tsx";

const SHOWN_CHANGES = 5;

/**
 * The event that the app recorded. The text never says that the guest read the rules or got a
 * message, because the app does not know it.
 */
const SINCE: Record<DeliveryChannel, string> = {
  message: "Since your link was first created on",
  update: "Since our update on",
  page: "Since you last checked on",
  migration: "Since",
};

type NoticeProps = {
  ruleChanges: RuleChangesView;
  /** Records the complete list. Returns the list that the guest must see now, or null. */
  onSee: () => Promise<RuleChangesView | null>;
  onChange: (next: RuleChangesView | null) => void;
  onOpenRules: () => void;
  describe: Describe;
};

const titleOf = ({ changes }: RuleChangesView) =>
  `${capitalize(numberWord(changes.length))} house ${plural(changes.length, "rule")} changed.`;

/**
 * The changed house rules that this booking must know. The notice is above the heading of a screen.
 * In an open quiz it is one line until the guest opens it, and the question keeps the focus.
 */
export function RuleNotice({ isCompact, ...props }: NoticeProps & { isCompact: boolean }) {
  const [isOpen, setIsOpen] = useState(false);
  const { ruleChanges } = props;
  const titleId = useId();
  // Another list is a new notice: it starts again at its title and with its first changes.
  if (isOpen || !isCompact) return <FullNotice key={ruleChanges.fingerprint} {...props} />;
  return (
    <div className="rule-notice-line" role="region" aria-labelledby={titleId}>
      <p id={titleId}>{titleOf(ruleChanges)}</p>
      <button type="button" className="text-button" onClick={() => setIsOpen(true)}>
        See the changes
      </button>
    </div>
  );
}

function FullNotice({ ruleChanges, onSee, onChange, onOpenRules, describe }: NoticeProps) {
  const { since, changes } = ruleChanges;
  const { busy, error, errorCount, run } = useAction(describe);
  const [showsAll, setShowsAll] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const firstHidden = useRef<HTMLLIElement>(null);
  const titleId = useId();

  // The guest must read the notice first, so a screen reader starts here.
  useEffect(() => startAt(title.current!), []);
  // The button goes away, so the keyboard continues at the first new change.
  useEffect(() => {
    if (showsAll) firstHidden.current!.focus();
  }, [showsAll]);

  async function see(): Promise<void> {
    const next = await onSee();
    // The guest can open another screen while the request runs.
    const isOpen = title.current !== null;
    onChange(next);
    if (isOpen && next === null) startAtHeading();
  }

  return (
    <div className="rule-notice" role="region" aria-labelledby={titleId}>
      <h2 ref={title} id={titleId} tabIndex={-1}>
        {titleOf(ruleChanges)}
      </h2>
      <p className="since">
        {SINCE[since.channel]} {calendarDay(since.date)}.
      </p>
      <ul>
        {(showsAll ? changes : changes.slice(0, SHOWN_CHANGES)).map((change, index) => (
          <li
            key={changeKey(change)}
            ref={index === SHOWN_CHANGES ? firstHidden : undefined}
            tabIndex={index === SHOWN_CHANGES ? -1 : undefined}
          >
            <RuleChangeText change={change} />
          </li>
        ))}
      </ul>
      <div className="rule-notice-actions">
        {/* "Got it" records the complete list, so the guest must open all changes before it. */}
        {!showsAll && changes.length > SHOWN_CHANGES ? (
          <MainAction
            key="all"
            label={`Show all ${changes.length} changes`}
            busyLabel=""
            variant="outline"
            busy={false}
            error={null}
            errorCount={0}
            onClick={() => setShowsAll(true)}
            after={<RulesLink onOpen={onOpenRules} busy={false} />}
          />
        ) : (
          <MainAction
            key="seen"
            label="Got it"
            busyLabel="Saving…"
            variant="outline"
            busy={busy}
            error={error}
            errorCount={errorCount}
            onClick={() => void run(see)}
            after={<RulesLink onOpen={onOpenRules} busy={busy} />}
          />
        )}
      </div>
    </div>
  );
}
