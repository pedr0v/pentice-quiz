import { type FormEvent, useId, useRef, useState } from "react";
import { Icon } from "../shared/icons.tsx";
import { useAction } from "../shared/use-action.ts";
import { capitalize, percent, plural, topic } from "../shared/words.ts";
import type { CreatedInvite, GuestResult, InviteSummary, MissedQuestions } from "./api.ts";
import { dayOf, momentOf } from "./dates.ts";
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

const SHOWN_RULES = 5;
const SHOWN_GUESTS = 25;

export function GuestsPage() {
  const { api, building } = useDesk();
  const { slug, name } = building;
  const { data, error, reload } = useData(async () => {
    const [missed, { guests }, { invites }] = await Promise.all([
      api.missed(slug),
      api.guests(slug),
      api.invites(slug),
    ]);
    return { missed, guests, invites };
  });

  if (!data)
    return error ? <Notice>{error}</Notice> : <p className="opening">Reading the results…</p>;
  const { missed, guests, invites } = data;
  // The first submitted attempt is the first try. A guest on a retake knows the answers.
  const firstTries = guests.flatMap(
    ({ latest, earlier }) =>
      [...earlier, latest]
        .filter(({ status }) => status === "submitted")
        .toSorted((a, b) => a.attemptNumber - b.attemptNumber)[0] ?? [],
  );
  const passed = firstTries.filter((attempt) => attempt.passed).length;

  return (
    <>
      <div className="page-head">
        <h1>{headline(name, missed, firstTries.length)}</h1>
        <p className="intro">
          {firstTries.length === 0
            ? "Create a quiz link for each arriving guest. The rules that they miss show here."
            : `${firstTries.length} ${plural(firstTries.length, "guest")} finished the quiz, and ${passed} passed on the first try. The list counts first tries only, because a guest on a retake has seen the answers.`}
        </p>
      </div>
      <MissedRules missed={missed} onChange={reload} />
      <Guests guests={guests} invites={invites} onChange={reload} />
      <Notice>{error}</Notice>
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

type GuestRow = { guestRef: string; result: GuestResult | undefined; invites: InviteSummary[] };

/** One row for each booking, because a booking can have more than one link. */
function toRows(guests: GuestResult[], invites: InviteSummary[]): GuestRow[] {
  const rows = [...Map.groupBy(invites, ({ guestRef }) => guestRef)].map(([guestRef, own]) => ({
    guestRef,
    result: guests.find((guest) => guest.guestRef === guestRef),
    invites: own,
  }));
  // The last results first, then the open quizzes, then the guests who did not start.
  const finishedAt = ({ result }: GuestRow) => result?.latest.submittedAt ?? "";
  const startedAt = ({ result }: GuestRow) => result?.latest.startedAt ?? "";
  return rows.toSorted(
    (a, b) =>
      finishedAt(b).localeCompare(finishedAt(a)) || startedAt(b).localeCompare(startedAt(a)),
  );
}

function Guests({
  guests,
  invites,
  onChange,
}: {
  guests: GuestResult[];
  invites: InviteSummary[];
  onChange: () => Promise<void>;
}) {
  const { api } = useDesk();
  const [revoking, setRevoking] = useState<GuestRow | null>(null);
  const { shown, button } = useFirst(toRows(guests, invites), SHOWN_GUESTS);
  return (
    <section>
      <CreateLink onChange={onChange} />
      {shown.length === 0 ? (
        <p className="empty">No quiz link yet. Enter a booking code to create the first one.</p>
      ) : (
        <TableBox label="Guests" className="guests">
          <thead>
            <tr>
              <th scope="col">Booking</th>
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
            {shown.map((row) => (
              <GuestLine key={row.guestRef} row={row} onRevoke={() => setRevoking(row)} />
            ))}
          </tbody>
        </TableBox>
      )}
      {button}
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

const activeLinks = ({ invites }: GuestRow) =>
  invites.filter(({ state, expiresAt }) => state !== "revoked" && new Date(expiresAt) > new Date());

function GuestLine({ row, onRevoke }: { row: GuestRow; onRevoke: () => void }) {
  const { guestRef, result, invites } = row;
  const hasLink = activeLinks(row).length > 0;
  const attempt = result?.latest;
  const isSubmitted = attempt?.status === "submitted";
  const missed = attempt?.missedRules ?? [];
  const sections = [...new Set(missed.map(({ section }) => section))];
  // Only a submitted attempt counts toward the limit.
  const tries = result
    ? [result.latest, ...result.earlier].filter(({ status }) => status === "submitted").length
    : 0;
  const [isOpen, setIsOpen] = useState(false);
  const rulesId = useId();

  let finished = `Link created ${dayOf(invites[0]!.createdAt)}`;
  if (isSubmitted) finished = capitalize(momentOf(attempt.submittedAt!));
  else if (attempt) finished = `Started ${dayOf(attempt.startedAt)}`;

  let details = "";
  if (isSubmitted) details = sections.join(", ") || "None";
  else if (attempt?.status === "expired") details = "Ran out of time";
  else if (attempt) details = `${attempt.answered} of ${attempt.questions} answered`;

  return (
    <>
      <tr className={isOpen ? "opened" : undefined}>
        <th scope="row">{guestRef}</th>
        <td className="quiet">
          {finished}
          {result?.retakeInProgress && <div className="count">Takes the quiz again now</div>}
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
              {invites.every(({ state }) => state === "revoked") ? "Link is off" : "Link expired"}
            </span>
          )}
        </td>
      </tr>
      {isOpen && (
        <tr id={rulesId}>
          <td colSpan={7}>
            <ul className="guest-rules" aria-label={`Rules that ${guestRef} missed`}>
              {missed.map(({ section, prompt, outcome, quotes }) => (
                <li key={prompt}>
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
  const [created, setCreated] = useState<CreatedInvite | null>(null);
  const { busy, error, run } = useAction(describe);
  function submit(event: FormEvent): void {
    event.preventDefault();
    void run(async () => {
      setCreated(await api.createInvite(building.slug, guestRef.trim()));
      setGuestRef("");
      await onChange();
    });
  }
  return (
    <>
      <div className="section-head with-form">
        <h2>Guests</h2>
        <form className="inline-form" onSubmit={submit}>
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
          <button type="submit" className="button primary" aria-disabled={busy}>
            {busy ? "Creating…" : "Create link"}
          </button>
        </form>
      </div>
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
    try {
      await navigator.clipboard.writeText(invite.url);
      setMessage("Copied.");
    } catch {
      // A browser can refuse the clipboard, for example without HTTPS.
      setMessage(
        "Your browser did not copy it. The link is selected, so copy it with the keyboard.",
      );
    }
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
