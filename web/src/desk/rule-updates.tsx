import { type FormEvent, type ReactNode, type RefObject, useId, useRef, useState } from "react";
import {
  type Audience,
  AUDIENCES,
  type DecidedRule,
  type HandoffView,
  type ReadyUpdate,
  type ReviewChange,
  type ReviewRule,
  RULE_UPDATE_ERRORS,
  type RuleChange,
  type RuleUpdatesView,
  type SentUpdate,
} from "../../../src/rule-updates/contract.ts";
import { ApiError } from "../shared/api.ts";
import { changeKey, RuleChangeText } from "../shared/rule-change.tsx";
import { useAction } from "../shared/use-action.ts";
import { capitalize, plural } from "../shared/words.ts";
import { factsOf } from "./bookings.tsx";
import { copyText } from "./copy-text.ts";
import { momentOf, stayOf } from "./dates.ts";
import { useDesk } from "./desk.tsx";
import { Badge, Notice, SectionHead, useFirst } from "./parts.tsx";

const SHOWN_UPDATES = 10;
const SHOWN_RECORDS = 5;

const AUDIENCE_LABELS: Record<Audience, string> = {
  everyone: "Each guest",
  car: "Guests with a car",
  pet: "Guests with a pet",
  children: "Guests with children",
};

const CHANNEL_LABELS: Record<SentUpdate["channel"], string> = {
  update: "Marked as sent",
  page: "The guest selected Got it",
};

type Reload = () => Promise<void>;

/** From a new version of the house rules to the guest: the review, the copy and the dispatch. */
export function RuleUpdates({
  view,
  error,
  reload,
}: {
  /** Undefined until the first read ends. */
  view: RuleUpdatesView | undefined;
  error: string | null | undefined;
  reload: Reload;
}) {
  return (
    <section>
      <SectionHead title="Rule updates">
        {view && (
          <div className="update-tools">
            <TimeZone timeZone={view.timeZone} reload={reload} />
            <ReadRules reload={reload} />
          </div>
        )}
      </SectionHead>
      <Notice>{error}</Notice>
      {!view && !error && <p className="opening">Reading the rule updates…</p>}
      {view && (
        <div className="update-groups">
          {view.tooManyRules && (
            <p className="quiet" role="status">
              Some bookings get no update. A version of the house rules is too large to compare, or
              the bookings of this building use too many versions.
            </p>
          )}
          <ToReview review={view.review} waiting={view.waiting.length} reload={reload} />
          <ReadyToSend ready={view.ready} reload={reload} />
          <Copied handoffs={view.handoffs} reload={reload} />
          <Sent sent={view.sent} />
          <Decided decided={view.decided} reload={reload} />
        </div>
      )}
    </section>
  );
}

/** Reads the source now. The app also reads it each hour. */
function ReadRules({ reload }: { reload: Reload }) {
  const { api, building, describe, reloadBuildings } = useDesk();
  const { busy, error, run } = useAction(describe);
  return (
    <div>
      <button
        type="button"
        className="button small"
        aria-disabled={busy}
        onClick={() =>
          void run(async () => {
            await api.readRules(building.slug);
            await Promise.all([reload(), reloadBuildings()]);
          })
        }
      >
        {busy ? "Reading the house rules…" : "Read the house rules now"}
      </button>
      <Notice>{error}</Notice>
    </div>
  );
}

function TimeZone({ timeZone, reload }: { timeZone: string; reload: Reload }) {
  const { api, building, describe } = useDesk();
  const [isOpen, setIsOpen] = useState(false);
  const [selected, setSelected] = useState(timeZone);
  const { busy, error, run } = useAction(describe);
  const toggle = useRef<HTMLButtonElement>(null);
  const formId = useId();
  // A browser does not list each name that the server accepts, for example "UTC".
  const zones = [...new Set([timeZone, ...Intl.supportedValuesOf("timeZone")])].toSorted();

  function submit(event: FormEvent): void {
    event.preventDefault();
    void run(async () => {
      await api.setTimeZone(building.slug, selected);
      await reload();
      setIsOpen(false);
      toggle.current!.focus();
    });
  }
  return (
    <div className="time-zone">
      <p>
        Stay dates use the time zone {timeZone}.{" "}
        <button
          ref={toggle}
          type="button"
          className="link-button"
          aria-label="Change the time zone"
          aria-expanded={isOpen}
          aria-controls={isOpen ? formId : undefined}
          onClick={() => {
            setSelected(timeZone);
            setIsOpen(!isOpen);
          }}
        >
          {isOpen ? "Cancel" : "Change"}
        </button>
      </p>
      {isOpen && (
        <form id={formId} className="inline-form" onSubmit={submit}>
          <div className="field">
            <label htmlFor={`${formId}zone`}>Time zone of {building.name}</label>
            <select
              id={`${formId}zone`}
              value={selected}
              onChange={(event) => setSelected(event.target.value)}
            >
              {zones.map((zone) => (
                <option key={zone}>{zone}</option>
              ))}
            </select>
          </div>
          <button type="submit" className="button" aria-disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </form>
      )}
      <Notice>{error}</Notice>
    </div>
  );
}

/**
 * The result of an action on an item. The item often leaves its list, so the list shows the text and
 * its heading gets the focus.
 */
function useOutcome() {
  const heading = useRef<HTMLHeadingElement>(null);
  const [message, setMessage] = useState<string | null>(null);
  function finish(text: string): void {
    setMessage(text);
    heading.current?.focus();
  }
  return { heading, message, finish };
}

function Group({
  title,
  help,
  heading,
  message,
  children,
}: {
  title: string;
  help: string;
  heading?: RefObject<HTMLHeadingElement | null>;
  message?: string | null;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div className="update-group" role="group" aria-labelledby={id}>
      <div className="update-side">
        <h3 ref={heading} id={id} tabIndex={-1}>
          {title}
        </h3>
        <p className="count">{help}</p>
      </div>
      <div className="update-body">
        <Notice>{message}</Notice>
        {children}
      </div>
    </div>
  );
}

function Changes({ changes }: { changes: RuleChange[] }) {
  return (
    <ul className="changes">
      {changes.map((change) => (
        <li key={changeKey(change)}>
          <RuleChangeText change={change} />
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// To review
// ---------------------------------------------------------------------------

const sidesOf = ({ before, now }: ReviewChange): ReviewRule[] =>
  [now, before].filter((side) => side !== null);

/**
 * The sides that a person must still decide. The form selects and sends an audience for these only. A
 * fee for each guest can become a fee for guests with a car. A new audience for the old text would then
 * hide the change from the other guests.
 */
const openSidesOf = (change: ReviewChange) =>
  sidesOf(change).filter(({ audience }) => audience === null);

type Preset = { audience: Audience; label: "Your earlier choice" | "Suggested" };

/**
 * The audience that the form selects first. The earlier choice of a person comes before a suggestion.
 * Null if the sides have nothing, or if they have two different audiences.
 */
function presetOf(sides: ReviewRule[]): Preset | null {
  const choices = sides.flatMap(({ decidedBefore }) => decidedBefore ?? []);
  const audiences =
    choices.length > 0 ? choices : sides.flatMap(({ suggestion }) => suggestion ?? []);
  if (new Set(audiences).size !== 1) return null;
  const label = choices.length > 0 ? "Your earlier choice" : "Suggested";
  return { audience: audiences[0]!, label };
}

/** One question of the form. Its answer is for each of its sides. */
type Question = {
  legend: string;
  sides: ReviewRule[];
  preset: Preset | null;
  selected: Audience | null;
};

/** What the person did in the form. */
type Answers = {
  /** Two changes can have one rule in common, so a choice belongs to the rule key. */
  chosen: ReadonlyMap<string, Audience>;
  /** The rule keys with a choice for one side only. It never counts for the other side of a change. */
  single: ReadonlySet<string>;
  /** The use of the control for two questions, for each change. */
  splits: ReadonlyMap<string, boolean>;
};
const NO_ANSWERS: Answers = { chosen: new Map(), single: new Set(), splits: new Map() };

const answerOf = (side: ReviewRule, { chosen }: Answers) =>
  chosen.get(side.ruleKey) ?? presetOf([side])?.audience ?? null;

/**
 * The questions for a change. Two open sides have one question if the app knows the same about them.
 * If not, each side has its own question: one answer for a side must never decide the other one.
 */
function questionsOf(change: ReviewChange, answers: Answers): Question[] {
  const sides = openSidesOf(change);
  const selected = sides.map((side) => answerOf(side, answers));
  const [first, second] = sides;
  if (first && second) {
    const isPresetDifferent = presetOf([first])?.audience !== presetOf([second])?.audience;
    const isAnswerDifferent = new Set(selected.filter((item) => item !== null)).size > 1;
    const isAnswerSingle = sides.some(({ ruleKey }) => answers.single.has(ruleKey));
    // An answer in another change with a common rule can also make two questions necessary.
    if (
      isAnswerDifferent ||
      isAnswerSingle ||
      (answers.splits.get(changeKey(change)) ?? isPresetDifferent)
    ) {
      return sides.map((side, index) => ({
        legend:
          side === change.now
            ? "Who does the new text apply to?"
            : "Who did the old text apply to?",
        sides: [side],
        preset: presetOf([side]),
        selected: selected[index]!,
      }));
    }
  }
  return [
    {
      legend: "Who gets this change?",
      sides,
      preset: presetOf(sides),
      selected: selected.find((item) => item !== null) ?? null,
    },
  ];
}

/** The guests who get a change with two audiences. A change is for a guest if one side is. */
function receiversOf(audiences: Audience[]): string {
  if (audiences.includes("everyone")) return "Each guest gets this change.";
  const names = AUDIENCES.filter((item) => audiences.includes(item)).map((item) =>
    AUDIENCE_LABELS[item].toLowerCase(),
  );
  return `${capitalize(names.join(" and "))} get this change.`;
}

function ToReview({
  review,
  waiting,
  reload,
}: {
  review: ReviewChange[];
  waiting: number;
  reload: Reload;
}) {
  const { api, building, describe } = useDesk();
  const { heading, message, finish } = useOutcome();
  const { busy, error, run } = useAction(describe);
  const [answers, setAnswers] = useState(NO_ANSWERS);
  const isComplete = (change: ReviewChange) =>
    questionsOf(change, answers).every(({ selected }) => selected !== null);

  function choose(sides: ReviewRule[], audience: Audience): void {
    setAnswers((old) => {
      const chosen = new Map(old.chosen);
      const single = new Set(old.single);
      for (const { ruleKey } of sides) {
        chosen.set(ruleKey, audience);
        if (sides.length === 1) single.add(ruleKey);
        else single.delete(ruleKey);
      }
      return { ...old, chosen, single };
    });
  }

  /** Opens the question for the old text, or gives the two sides one question again. */
  function split(change: ReviewChange, isSplit: boolean): void {
    const [now, before] = openSidesOf(change);
    if (!now || !before) return;
    setAnswers((old) => {
      const chosen = new Map(old.chosen);
      const audience = answerOf(now, old) ?? answerOf(before, old);
      const single = new Set(old.single);
      if (isSplit) {
        // The one answer was for the new text. The person now says that the old text has another one.
        chosen.delete(before.ruleKey);
        if (chosen.has(now.ruleKey)) single.add(now.ruleKey);
      } else {
        if (audience) chosen.set(now.ruleKey, audience).set(before.ruleKey, audience);
        single.delete(now.ruleKey);
        single.delete(before.ruleKey);
      }
      return { chosen, single, splits: new Map(old.splits).set(changeKey(change), isSplit) };
    });
  }

  async function approve(changes: ReviewChange[]): Promise<void> {
    const audiences = new Map<string, Audience>();
    // One rule can have two headings in the list. The server approves only the sides in this call.
    const sides = new Map<string, ReviewRule>();
    for (const question of changes.flatMap((change) => questionsOf(change, answers))) {
      if (question.selected === null) return;
      for (const side of question.sides) {
        audiences.set(side.ruleKey, question.selected);
        sides.set(side.fingerprint, side);
      }
    }
    try {
      await api.decideAudiences(building.slug, {
        decisions: [...sides.values()].map(({ ruleKey, fingerprint }) => ({
          ruleKey,
          fingerprint,
          audience: audiences.get(ruleKey)!,
        })),
      });
    } catch (failure) {
      if (!(failure instanceof ApiError && failure.code === RULE_UPDATE_ERRORS.reviewMoved)) {
        throw failure;
      }
      await reload();
      // The person made each choice for the old list.
      setAnswers(NO_ANSWERS);
      return finish("The house rules changed while this page was open. Check the list again.");
    }
    await reload();
    // A rule can come back to the review, for example with a new heading. It needs a new choice then.
    const approved = new Set(changes.map(changeKey));
    setAnswers((old) => {
      const chosen = new Map([...old.chosen].filter(([key, item]) => audiences.get(key) !== item));
      return {
        chosen,
        single: new Set([...old.single].filter((key) => chosen.has(key))),
        splits: new Map([...old.splits].filter(([key]) => !approved.has(key))),
      };
    });
    finish(
      changes.length === 1 ? "The change is approved." : `${changes.length} changes are approved.`,
    );
  }

  return (
    <Group
      title="To review"
      help="No guest sees a change before you choose who gets it."
      heading={heading}
      message={message}
    >
      {review.length === 0 ? (
        <p className="quiet">No change waits for a review.</p>
      ) : (
        <>
          <div className="review-top">
            <p>
              {waiting} {plural(waiting, "booking waits", "bookings wait")} for this review.
            </p>
            <button
              type="button"
              className="button"
              disabled={!review.every(isComplete)}
              aria-disabled={busy || undefined}
              onClick={() => void run(() => approve(review))}
            >
              {busy ? "Saving…" : "Approve all"}
            </button>
          </div>
          <Notice>{error}</Notice>
          <ul>
            {review.map((change) => (
              <ReviewItem
                key={changeKey(change)}
                change={change}
                questions={questionsOf(change, answers)}
                onSelect={choose}
                onSplit={(isSplit) => split(change, isSplit)}
                onApprove={() => approve([change])}
              />
            ))}
          </ul>
        </>
      )}
    </Group>
  );
}

function ReviewItem({
  change,
  questions,
  onSelect,
  onSplit,
  onApprove,
}: {
  change: ReviewChange;
  questions: Question[];
  onSelect: (sides: ReviewRule[], audience: Audience) => void;
  onSplit: (isSplit: boolean) => void;
  onApprove: () => Promise<void>;
}) {
  const { busy, error, run } = useAction(useDesk().describe);
  const decided = sidesOf(change).find((side) => side.audience);
  const [first, second] = questions;
  const audiences = questions.flatMap(({ selected }) => selected ?? []);
  return (
    <li className="update">
      <div className="update-main">
        <RuleChangeText change={change} />
        <AudienceQuestion question={first!} onSelect={onSelect} />
        {openSidesOf(change).length === 2 && (
          <label className="audience-split">
            <input
              type="checkbox"
              checked={second !== undefined}
              onChange={(event) => onSplit(event.target.checked)}
            />
            The old text has another audience
          </label>
        )}
        {second && (
          <>
            <AudienceQuestion question={second} onSelect={onSelect} />
            {/* The element exists before its text, so a screen reader announces the text. */}
            <p className="count" role="status">
              {new Set(audiences).size === 2 && receiversOf(audiences)}
            </p>
          </>
        )}
        {decided && (
          <p className="count">
            The {decided === change.now ? "new" : "old"} text already has a decision:{" "}
            {AUDIENCE_LABELS[decided.audience!].toLowerCase()}.
          </p>
        )}
        <Notice>{error}</Notice>
      </div>
      <div className="update-actions">
        <button
          type="button"
          className="button primary"
          disabled={audiences.length < questions.length}
          aria-disabled={busy || undefined}
          onClick={() => void run(onApprove)}
        >
          {busy ? "Saving…" : "Approve"}
        </button>
      </div>
    </li>
  );
}

function AudienceQuestion({
  question: { legend, sides, preset, selected },
  onSelect,
}: {
  question: Question;
  onSelect: (sides: ReviewRule[], audience: Audience) => void;
}) {
  const name = useId();
  return (
    <fieldset className="audiences">
      <legend>{legend}</legend>
      {AUDIENCES.map((audience) => (
        <label key={audience}>
          <input
            type="radio"
            name={name}
            checked={selected === audience}
            onChange={() => onSelect(sides, audience)}
          />
          {AUDIENCE_LABELS[audience]}
          {preset?.audience === audience && <Badge tone="attention">{preset.label}</Badge>}
        </label>
      ))}
    </fieldset>
  );
}

// ---------------------------------------------------------------------------
// Ready to send, and copied
// ---------------------------------------------------------------------------

function ReadyToSend({ ready, reload }: { ready: ReadyUpdate[]; reload: Reload }) {
  const { heading, message, finish } = useOutcome();
  const { shown, button } = useFirst(ready, SHOWN_UPDATES);
  return (
    <Group
      title="Ready to send"
      help="Copy a text and send it to the guest yourself. The app sends nothing."
      heading={heading}
      message={message}
    >
      {ready.length === 0 && <p className="quiet">No update is ready to send.</p>}
      <ul>
        {shown.map((update) => (
          <ReadyItem
            key={update.booking.guestRef}
            update={update}
            onDone={async (text) => {
              await reload();
              finish(text);
            }}
          />
        ))}
      </ul>
      {button}
    </Group>
  );
}

function ReadyItem({
  update: { booking, unknownFacts, preview, text },
  onDone,
}: {
  update: ReadyUpdate;
  /** Reads the lists again and shows the text. */
  onDone: (text: string) => Promise<void>;
}) {
  const { api, building, describe } = useDesk();
  const { busy, error, run } = useAction(describe);
  const { guestRef } = booking;

  /** The record comes first. Without it, a person could send a text that the app does not know. */
  async function copy(): Promise<string> {
    try {
      const handoff = await api.createHandoff(building.slug, guestRef, preview.fingerprint);
      return (await copyText(handoff.text))
        ? `The text for ${guestRef} is copied. Send it, then mark it as sent in the next list.`
        : `Your browser did not copy the text for ${guestRef}. Copy it from the next list.`;
    } catch (failure) {
      const code = failure instanceof ApiError ? failure.code : null;
      if (code === RULE_UPDATE_ERRORS.moved) {
        return `The update for ${guestRef} changed, so nothing is copied. This is the new list.`;
      }
      if (code === RULE_UPDATE_ERRORS.handoffOpen) {
        return `${guestRef} already has a copied text. Mark it as sent or discard it first.`;
      }
      throw failure;
    }
  }

  return (
    <li className="update">
      <div className="update-main">
        <div className="update-booking">
          <strong>{guestRef}</strong>
          <span>{stayOf(booking)}</span>
          {factsOf(booking).map((fact) =>
            unknownFacts.includes(fact.subject) ? (
              <Badge key={fact.subject} tone="attention">
                {fact.text}
              </Badge>
            ) : (
              <span key={fact.subject} className="count">
                {fact.text}
              </span>
            ),
          )}
        </div>
        <Changes changes={preview.changes} />
        <details>
          <summary>Text for the guest</summary>
          <pre>{text}</pre>
        </details>
        <Notice>{error}</Notice>
      </div>
      <div className="update-actions">
        <button
          type="button"
          className="button primary"
          aria-label={`Copy the text for ${guestRef}`}
          aria-disabled={busy}
          onClick={() => void run(async () => onDone(await copy()))}
        >
          {busy ? "Copying…" : "Copy the text"}
        </button>
      </div>
    </li>
  );
}

function Copied({ handoffs, reload }: { handoffs: HandoffView[]; reload: Reload }) {
  const { heading, message, finish } = useOutcome();
  return (
    <Group
      title="Copied, not marked as sent"
      help="Mark a text after you sent it. Discard it if you did not."
      heading={heading}
      message={message}
    >
      {handoffs.length === 0 && <p className="quiet">No copied text waits for its dispatch.</p>}
      <ul>
        {handoffs.map((handoff) => (
          <HandoffItem key={handoff.id} handoff={handoff} reload={reload} onDone={finish} />
        ))}
      </ul>
    </Group>
  );
}

function HandoffItem({
  handoff: { id, guestRef, createdAt, text },
  reload,
  onDone,
}: {
  handoff: HandoffView;
  reload: Reload;
  onDone: (text: string) => void;
}) {
  const { api, building, describe } = useDesk();
  const { busy, error, run } = useAction(describe);
  const [copyMessage, setCopyMessage] = useState<string | null>(null);

  async function close(call: () => Promise<unknown>, message: string): Promise<void> {
    try {
      await call();
    } catch (failure) {
      if (!(failure instanceof ApiError && failure.status === 409)) throw failure;
      await reload();
      // The text stays open after this error. The records show the other delivery, so the person can
      // compare the two and discard the text.
      if (failure.code === RULE_UPDATE_ERRORS.conflict) throw failure;
      // Another person closed the text, so this item is not in the list any more.
      return onDone(`${guestRef}: ${failure.message}`);
    }
    await reload();
    onDone(message);
  }

  const markAsSent = () =>
    close(() => api.markAsSent(building.slug, id), `The update for ${guestRef} is marked as sent.`);
  const discard = () =>
    close(() => api.discardHandoff(building.slug, id), `The text for ${guestRef} is discarded.`);

  async function copyAgain(): Promise<void> {
    setCopyMessage(
      (await copyText(text))
        ? "Copied."
        : "Your browser did not copy it. Select the text and copy it with the keyboard.",
    );
  }

  return (
    <li className="update">
      <div className="update-main">
        <div className="update-booking">
          <strong>{guestRef}</strong>
          <span>Copied {momentOf(createdAt)}</span>
        </div>
        <pre>{text}</pre>
        <Notice>{error ?? copyMessage}</Notice>
      </div>
      <div className="update-actions">
        <button
          type="button"
          className="button primary"
          aria-label={`Mark as sent: ${guestRef}`}
          aria-disabled={busy}
          onClick={() => void run(markAsSent)}
        >
          Mark as sent
        </button>
        <button
          type="button"
          className="button"
          aria-label={`Copy again: ${guestRef}`}
          onClick={() => void copyAgain()}
        >
          Copy again
        </button>
        <button
          type="button"
          className="button"
          aria-label={`Discard: ${guestRef}`}
          aria-disabled={busy}
          onClick={() => void run(discard)}
        >
          Discard
        </button>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Sent, and decided
// ---------------------------------------------------------------------------

function Sent({ sent }: { sent: SentUpdate[] }) {
  const { shown, button } = useFirst(sent, SHOWN_RECORDS);
  return (
    <Group title="Sent" help="The newest records first.">
      {sent.length === 0 && <p className="quiet">No update is on record yet.</p>}
      <ul className="records">
        {shown.map(({ guestRef, channel, at, changes }) => (
          <li key={`${guestRef}/${at}`}>
            <strong>{guestRef}</strong>
            <span>{CHANNEL_LABELS[channel]}</span>
            <span>{capitalize(momentOf(at))}</span>
            <span className="count">
              {changes.length} {plural(changes.length, "change")}
            </span>
          </li>
        ))}
      </ul>
      {button}
    </Group>
  );
}

function Decided({ decided, reload }: { decided: DecidedRule[]; reload: Reload }) {
  return (
    <details className="decided">
      <summary>
        <h3>Decided rules</h3>{" "}
        <span className="count">
          {decided.length} {plural(decided.length, "rule")}
        </span>
      </summary>
      {decided.length === 0 ? (
        <p className="quiet">No rule has a decision yet.</p>
      ) : (
        <ul>
          {decided.map((rule) => (
            <DecidedItem key={rule.ruleKey} rule={rule} reload={reload} />
          ))}
        </ul>
      )}
    </details>
  );
}

function DecidedItem({
  rule: { ruleKey, section, text, audience, decidedAt },
  reload,
}: {
  rule: DecidedRule;
  reload: Reload;
}) {
  const { api, building, describe } = useDesk();
  const { busy, error, run } = useAction(describe);
  const [draft, setDraft] = useState<Audience | null>(null);
  const select = useRef<HTMLSelectElement>(null);
  const id = useId();
  const isChanged = draft !== null && draft !== audience;

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (!isChanged) return;
    void run(async () => {
      await api.decideAudiences(building.slug, { decisions: [{ ruleKey, audience: draft }] });
      await reload();
      setDraft(null);
      // The button goes away, so the focus goes back to the field.
      select.current?.focus();
    });
  }

  return (
    <li className="update">
      <div className="update-main">
        <p className="section-name">{section}</p>
        <p id={id} className="rule-text">
          {text}
        </p>
        <p className="count">Decided {momentOf(decidedAt)}</p>
        <Notice>{error}</Notice>
      </div>
      <form className="inline-form" onSubmit={submit}>
        <select
          ref={select}
          aria-label="Who gets this rule"
          aria-describedby={id}
          value={draft ?? audience}
          onChange={(event) => setDraft(event.target.value as Audience)}
        >
          {AUDIENCES.map((item) => (
            <option key={item} value={item}>
              {AUDIENCE_LABELS[item]}
            </option>
          ))}
        </select>
        {isChanged && (
          <button type="submit" className="button primary" aria-disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        )}
      </form>
    </li>
  );
}
