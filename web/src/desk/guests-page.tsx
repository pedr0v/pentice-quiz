import { type FormEvent, Fragment, useEffect, useId, useRef, useState } from "react";
import type { BookingView } from "../../../src/rule-updates/contract.ts";
import { Icon } from "../shared/icons.tsx";
import { useAction } from "../shared/use-action.ts";
import { capitalize, percent, plural, topic } from "../shared/words.ts";
import type { CreatedInvite, GuestPage, GuestResult, MissedQuestions } from "./api.ts";
import { BookingDialog, BookingFields, EMPTY_BOOKING, factsOf, setFields } from "./bookings.tsx";
import { copyText } from "./copy-text.ts";
import { dayOf, momentOf, stayOf } from "./dates.ts";
import { useData, useDesk } from "./desk.tsx";
import {
  Badge,
  ConfirmDialog,
  Notice,
  type Retirable,
  RetireDialog,
  SectionHead,
  TableBox,
  useFirst,
} from "./parts.tsx";
import { RuleUpdates } from "./rule-updates.tsx";

const SHOWN_RULES = 5;

export function GuestsPage() {
  const { api, building } = useDesk();
  const { slug, name } = building;
  // A second read must give as many pages as the screen shows. The person can be on the last one.
  const pageCount = useRef(1);
  const readPages = async () => {
    const pages = [await api.guests(slug, null)];
    while (pages.length < pageCount.current && pages.at(-1)!.nextCursor !== null) {
      pages.push(await api.guests(slug, pages.at(-1)!.nextCursor));
    }
    return pages;
  };
  const { data, error, reload, update } = useData(async () => {
    const [missed, pages] = await Promise.all([api.missed(slug), readPages()]);
    return { missed, pages };
  });
  // These reads are separate, so an error in one of them keeps the other parts of the page.
  const bookings = useData(() => api.bookings(slug));
  const updates = useData(() => api.ruleUpdates(slug));
  /** A link and a booking decide who gets a rule update, so each list can change. */
  const reloadAll = async () => {
    await Promise.all([reload(), bookings.reload(), updates.reload()]);
  };

  if (!data)
    return error ? <Notice>{error}</Notice> : <p className="opening">Reading the results…</p>;
  const { missed, pages } = data;
  const { finished, passedFirstTry } = pages[0]!.totals;

  async function showMore(): Promise<void> {
    const { nextCursor } = pages.at(-1)!;
    // A guest who moved up between two reads is on no page, so the first page has this guest now.
    if (nextCursor === null) return reload();
    const page = await api.guests(slug, nextCursor);
    pageCount.current = pages.length + 1;
    update((old) => ({ ...old, pages: [...old.pages, page] }));
  }

  return (
    <>
      <div className="page-head">
        <h1>{headline(name, missed, finished)}</h1>
        <p className="intro">
          {finished === 0
            ? "Create a quiz link for each arriving guest. The rules that they miss show here."
            : `${finished} ${plural(finished, "guest")} finished the quiz, and ${passedFirstTry} passed on the first try. The list counts first tries only, because a guest on a retake has seen the answers.`}
        </p>
      </div>
      <MissedRules missed={missed} onChange={reload} />
      <Guests
        pages={pages}
        bookings={bookings.data?.bookings ?? []}
        onMore={showMore}
        onChange={reloadAll}
      />
      <Notice>{error ?? bookings.error}</Notice>
      <RuleUpdates view={updates.data} error={updates.error} reload={updates.readAgain} />
    </>
  );
}

function headline(name: string, { sections }: MissedQuestions, finished: number): string {
  if (finished === 0) return `No guest at ${name} has finished the quiz yet.`;
  const topics = sections
    .filter(({ missRate, fewAnswers }) => missRate > 0 && !fewAnswers)
    .slice(0, 2)
    .map(({ section }) => topic(section));
  // Some answers prove nothing, so the page then makes no claim about the rules.
  if (topics.length === 0) return `Quiz results at ${name}.`;
  return `Most missed at ${name}: ${topics.join(", ")}.`;
}

function MissedRules({
  missed,
  onChange,
}: {
  missed: MissedQuestions;
  onChange: () => Promise<void>;
}) {
  const [retiring, setRetiring] = useState<Retirable | null>(null);
  const rules = missed.questions.filter(({ missRate }) => missRate > 0);
  const { shown, button } = useFirst(rules, SHOWN_RULES);
  return (
    <section>
      <SectionHead title="Most missed rules">
        {rules.length > 0 && (
          <p>
            Brief each arriving guest on the top two. If a rule stays at the top for weeks, rewrite
            it in the house rules.
          </p>
        )}
      </SectionHead>
      {rules.length === 0 && (
        <p className="empty">
          {missed.questions.length === 0
            ? "Nothing to show yet. A rule appears here after a guest gets it wrong."
            : "No guest has missed a rule."}
        </p>
      )}
      {rules.length > 0 && (
        <ol className="rows">
          {shown.map((rule) => {
            const rate = percent(Math.round(rule.missRate * 100));
            return (
              <li key={rule.questionId} className="missed">
                <div className="missed-rate">
                  <div className="rate">{rate}</div>
                  <div className="track" role="img" aria-label={`${rate} of guests missed it`}>
                    <div style={{ width: rate }} />
                  </div>
                  <div className="count">
                    {rule.wrong + rule.partial} of {rule.asked} {plural(rule.asked, "guest")}
                  </div>
                  {rule.fewAnswers && (
                    <div>
                      <Badge tone="outline">Few answers</Badge>
                    </div>
                  )}
                </div>
                <div className="missed-rule">
                  <div className="section-name">{rule.section}</div>
                  <h3>{rule.prompt}</h3>
                  {rule.quotes.map((quote) => (
                    <p key={quote} className="quote">
                      “{quote}”
                    </p>
                  ))}
                  {rule.needsReview && (
                    <div className="review">
                      <Icon name="warning" />
                      <span>
                        Almost every guest misses this one. Check that the question is clear before
                        you brief guests on it.
                      </span>
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="button light"
                  aria-label={`Retire question: ${rule.prompt}`}
                  onClick={() => setRetiring({ ...rule, id: rule.questionId })}
                >
                  Retire question
                </button>
              </li>
            );
          })}
        </ol>
      )}
      {button}
      {retiring && (
        <RetireDialog question={retiring} onDone={onChange} onClose={() => setRetiring(null)} />
      )}
    </section>
  );
}

type QuestionTexts = Map<number, GuestPage["questions"][number]>;

function Guests({
  pages,
  bookings,
  onMore,
  onChange,
}: {
  pages: GuestPage[];
  bookings: BookingView[];
  /** Adds the next page to the list, or reads the list again if there is no next page. */
  onMore: () => Promise<void>;
  onChange: () => Promise<void>;
}) {
  const { api, describe } = useDesk();
  const [revoking, setRevoking] = useState<GuestResult | null>(null);
  const [editing, setEditing] = useState<BookingView | null>(null);
  const bookingOf = new Map(bookings.map((booking) => [booking.guestRef, booking]));
  const { busy, error, run } = useAction(describe);
  const guests = pages.flatMap((page) => page.guests);
  const texts: QuestionTexts = new Map(
    pages.flatMap(({ questions }) => questions.map((question) => [question.id, question])),
  );
  const total = pages.at(-1)!.totals.guests;

  // The button goes away with the last guest. The keyboard continues at the first new guest.
  const [shownBefore, setShownBefore] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (!shownBefore) return;
    const firstNew = guests.find(({ guestRef }) => !shownBefore.has(guestRef));
    if (firstNew) document.getElementById(rowId(firstNew.guestRef))?.focus();
    // A guest who comes later must not take the focus, also if this read gave no new guest.
    setShownBefore(null);
  }, [shownBefore, guests]);

  return (
    <section>
      <CreateLink onChange={onChange} />
      {guests.length === 0 ? (
        <p className="empty">No quiz link yet. Enter a booking code to create the first one.</p>
      ) : (
        <TableBox label="Guests" className="guests">
          <thead>
            <tr>
              <th scope="col">Booking</th>
              <th scope="col">Stay</th>
              <th scope="col">Finished</th>
              <th scope="col" className="number">
                Score
              </th>
              <th scope="col" className="after-number">
                Result
              </th>
              <th scope="col">Rules missed</th>
              <th scope="col" className="number">
                Tries
              </th>
              <th scope="col">
                <span className="hidden">Link</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {guests.map((guest) => (
              <GuestLine
                key={guest.guestRef}
                guest={guest}
                booking={bookingOf.get(guest.guestRef)}
                texts={texts}
                onEdit={setEditing}
                onRevoke={() => setRevoking(guest)}
              />
            ))}
          </tbody>
        </TableBox>
      )}
      {guests.length < total && (
        <div className="more-guests">
          <button
            type="button"
            className="button small"
            aria-disabled={busy}
            onClick={() =>
              void run(async () => {
                await onMore();
                setShownBefore(new Set(guests.map(({ guestRef }) => guestRef)));
              })
            }
          >
            {busy ? "Reading…" : "Show more guests"}
          </button>
          <span className="count">
            {guests.length} of {total} shown
          </span>
        </div>
      )}
      <Notice>{error}</Notice>
      {editing && (
        <BookingDialog booking={editing} onDone={onChange} onClose={() => setEditing(null)} />
      )}
      {revoking && (
        <ConfirmDialog
          title={`Turn off the link of ${revoking.guestRef}?`}
          action="Turn off link"
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            for (const { id } of activeLinks(revoking)) await api.revokeInvite(id);
            await onChange();
          }}
        >
          <p>
            The guest cannot open the quiz or the result with it any more. You cannot undo this, but
            you can create a new link for the same booking.
          </p>
        </ConfirmDialog>
      )}
    </section>
  );
}

const rowId = (guestRef: string) => `guest-${guestRef}`;

const activeLinks = ({ invites }: GuestResult) =>
  invites.filter(({ revokedAt, expiresAt }) => !revokedAt && new Date(expiresAt) > new Date());

function GuestLine({
  guest,
  booking,
  texts,
  onEdit,
  onRevoke,
}: {
  guest: GuestResult;
  /** Undefined until the read of the bookings ends. */
  booking: BookingView | undefined;
  texts: QuestionTexts;
  onEdit: (booking: BookingView) => void;
  onRevoke: () => void;
}) {
  const { guestRef, latest: attempt, earlier, invites, retakeInProgress, missedRules } = guest;
  const hasLink = activeLinks(guest).length > 0;
  const isSubmitted = attempt?.status === "submitted";
  const missed = missedRules.map(({ questionId, outcome }) => ({
    ...texts.get(questionId)!,
    outcome,
  }));
  const sections = [...new Set(missed.map(({ section }) => section))];
  // Only a submitted attempt counts toward the limit.
  const tries = [attempt, ...earlier].filter((item) => item?.status === "submitted").length;
  const [isOpen, setIsOpen] = useState(false);
  const rulesId = useId();
  // After a retake, a new read can have no missed rule. The row then has no button to close it.
  if (isOpen && missed.length === 0) setIsOpen(false);

  let finished = `Link created ${dayOf(invites[0]!.createdAt)}`;
  if (isSubmitted) finished = capitalize(momentOf(attempt.submittedAt!));
  else if (attempt) finished = `Started ${dayOf(attempt.startedAt)}`;

  let details = "";
  if (isSubmitted) details = sections.join(", ") || "None";
  else if (attempt?.status === "expired") details = "Ran out of time";
  else if (attempt?.status === "void") details = "We removed its questions";
  else if (attempt) details = `${attempt.answered} of ${attempt.questions} answered`;

  return (
    <>
      <tr className={isOpen ? "opened" : undefined}>
        <th scope="row" id={rowId(guestRef)} tabIndex={-1}>
          {guestRef}
        </th>
        <td>
          {booking && (
            <>
              <div className="stay">
                <span>{stayOf(booking)}</span>
                <button
                  type="button"
                  className="link-button"
                  aria-label={`Change booking ${guestRef}`}
                  onClick={() => onEdit(booking)}
                >
                  Change
                </button>
              </div>
              <div className="count">
                {factsOf(booking).map(({ subject, text }, index) => (
                  <Fragment key={subject}>
                    {index > 0 && ", "}
                    <span className="fact">{text}</span>
                  </Fragment>
                ))}
              </div>
            </>
          )}
        </td>
        <td className="quiet">
          {finished}
          {retakeInProgress && <div className="count">Takes the quiz again now</div>}
        </td>
        <td className="number">{isSubmitted && <strong>{percent(attempt.percentage!)}</strong>}</td>
        <td className="after-number">
          <div className="badges">
            {isSubmitted ? (
              <Badge tone="neutral">{attempt.passed ? "Passed" : "Not passed"}</Badge>
            ) : (
              <Badge tone="outline">{attempt ? "Not finished" : "Not started"}</Badge>
            )}
            {/* The result page promises this talk to each guest with a missed rule. */}
            {missed.length > 0 && <Badge tone="attention">Brief at check-in</Badge>}
          </div>
        </td>
        <td>
          <div className="missed-sections">
            {details}
            {missed.length > 0 && (
              <button
                type="button"
                className="button light small show-rules"
                aria-expanded={isOpen}
                aria-controls={isOpen ? rulesId : undefined}
                aria-label={`${isOpen ? "Hide rules" : "Show rules"} of ${guestRef}`}
                onClick={() => setIsOpen(!isOpen)}
              >
                {isOpen ? "Hide rules" : "Show rules"}
              </button>
            )}
          </div>
        </td>
        <td className="number">{tries}</td>
        <td className="row-action">
          {hasLink ? (
            <button
              type="button"
              className="button light small"
              aria-label={`Turn off link of ${guestRef}`}
              onClick={onRevoke}
            >
              Turn off link
            </button>
          ) : (
            <span className="count">
              {invites.every(({ revokedAt }) => revokedAt) ? "Link is off" : "Link expired"}
            </span>
          )}
        </td>
      </tr>
      {isOpen && (
        <tr id={rulesId}>
          <td colSpan={8}>
            <ul className="guest-rules" aria-label={`Rules that ${guestRef} missed`}>
              {missed.map(({ id, section, prompt, outcome, quotes }) => (
                <li key={id}>
                  <div className="section-name">{section}</div>
                  <strong>{prompt}</strong>
                  <div>
                    <Badge tone="outline">{outcome === "partial" ? "Partly right" : "Wrong"}</Badge>
                  </div>
                  {quotes.map((quote) => (
                    <p key={quote} className="quote">
                      “{quote}”
                    </p>
                  ))}
                </li>
              ))}
            </ul>
          </td>
        </tr>
      )}
    </>
  );
}

function CreateLink({ onChange }: { onChange: () => Promise<void> }) {
  const { api, building, describe } = useDesk();
  const [guestRef, setGuestRef] = useState("");
  const [draft, setDraft] = useState(EMPTY_BOOKING);
  const [created, setCreated] = useState<CreatedInvite | null>(null);
  const { busy, error, run } = useAction(describe);
  function submit(event: FormEvent): void {
    event.preventDefault();
    void run(async () => {
      setCreated(await api.createInvite(building.slug, guestRef.trim(), setFields(draft)));
      setGuestRef("");
      setDraft(EMPTY_BOOKING);
      await onChange();
    });
  }
  return (
    <>
      <SectionHead title="Guests" />
      <form className="inline-form invite-form" onSubmit={submit}>
        <div className="field">
          <label htmlFor="booking">Booking code for a new quiz link</label>
          <input
            id="booking"
            type="text"
            required
            pattern="\s*[A-Za-z0-9_\-]{3,64}\s*"
            title="3 to 64 letters, digits, - or _"
            placeholder="HL-48240"
            autoComplete="off"
            value={guestRef}
            onChange={(event) => setGuestRef(event.target.value)}
          />
        </div>
        <BookingFields value={draft} onChange={setDraft} />
        <button type="submit" className="button primary" aria-disabled={busy}>
          {busy ? "Creating…" : "Create link"}
        </button>
      </form>
      <Notice>{error}</Notice>
      {!building.ready && (
        <p className="notice">
          The quiz for {building.name} is not ready. A guest who opens a link now must wait.
        </p>
      )}
      {created && <NewLink key={created.id} invite={created} onClose={() => setCreated(null)} />}
    </>
  );
}

/** The database holds only a hash of the token, so this is the only time to copy the link. */
function NewLink({ invite, onClose }: { invite: CreatedInvite; onClose: () => void }) {
  const [message, setMessage] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  async function copy(): Promise<void> {
    input.current!.select();
    setMessage(
      (await copyText(invite.url))
        ? "Copied."
        : "Your browser did not copy it. The link is selected, so copy it with the keyboard.",
    );
  }
  return (
    <div className="new-link">
      <div className="field">
        <label htmlFor="new-link">Quiz link for {invite.guestRef}</label>
        <input
          id="new-link"
          ref={input}
          readOnly
          value={invite.url}
          onFocus={(event) => event.target.select()}
        />
      </div>
      <button type="button" className="button primary" onClick={() => void copy()}>
        Copy link
      </button>
      <button type="button" className="button" onClick={onClose}>
        Done
      </button>
      <p>
        Send it to the guest now. We cannot show this link again. It works until{" "}
        {dayOf(invite.expiresAt)}. <span role="status">{message}</span>
      </p>
    </div>
  );
}
