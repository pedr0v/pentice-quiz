import { useId, useRef, useState } from "react";
import { ApiError } from "../shared/api.ts";
import {
  type BookingInput,
  type BookingView,
  type Fact,
  FACT_VALUES,
  type Subject,
} from "../../../src/rule-updates/contract.ts";
import { capitalize } from "../shared/words.ts";
import { useDesk } from "./desk.tsx";
import { ConfirmDialog } from "./parts.tsx";

const FACTS = [
  { subject: "car", field: "hasCar", label: "Car" },
  { subject: "pet", field: "hasPet", label: "Pet" },
  { subject: "children", field: "hasChildren", label: "Children" },
] as const satisfies { subject: Subject; field: keyof BookingInput; label: string }[];

const FACT_WORDS: Record<Fact, string> = { yes: "yes", no: "no", unknown: "not known" };

/** "Car: yes", "Pet: no" and "Children: not known". */
export const factsOf = (booking: BookingView) =>
  FACTS.map(({ subject, field, label }) => ({
    subject,
    text: `${label}: ${FACT_WORDS[booking[field]]}`,
  }));

/** The values of the form. An empty date is a date that operations do not know. */
export type BookingDraft = Required<BookingInput>;

export const EMPTY_BOOKING: BookingDraft = {
  arrivalDate: null,
  departureDate: null,
  hasCar: "unknown",
  hasPet: "unknown",
  hasChildren: "unknown",
};

/**
 * The fields that the person set. A new link can belong to a booking that exists, and the server
 * keeps the stored value of each field that the call leaves out. "Not known" must not delete it.
 */
export const setFields = (draft: BookingDraft): BookingInput =>
  Object.fromEntries(
    Object.entries(draft).filter(([, value]) => value !== null && value !== "unknown"),
  );

/**
 * The fields that the person changed in the dialog. The list on the page can be old, so a complete
 * booking would replace a newer value of another desk. A field of an earlier save without an answer
 * also goes out, because the server can have that value.
 */
const changedFields = (
  draft: BookingDraft,
  opened: BookingDraft,
  tried: ReadonlySet<string>,
): BookingInput =>
  Object.fromEntries(
    Object.entries(draft).filter(
      ([field, value]) => value !== opened[field as keyof BookingDraft] || tried.has(field),
    ),
  );

/** The stay dates and the three facts. The form of a new link and the booking dialog have them. */
export function BookingFields({
  value,
  onChange,
}: {
  value: BookingDraft;
  onChange: (next: BookingDraft) => void;
}) {
  const id = useId();
  return (
    <>
      <div className="booking-dates">
        <div className="field">
          <label htmlFor={`${id}arrival`}>Arrival date</label>
          <input
            id={`${id}arrival`}
            type="date"
            value={value.arrivalDate ?? ""}
            onChange={(event) => onChange({ ...value, arrivalDate: event.target.value || null })}
          />
        </div>
        <div className="field">
          <label htmlFor={`${id}departure`}>Departure date</label>
          <input
            id={`${id}departure`}
            type="date"
            min={value.arrivalDate ?? undefined}
            value={value.departureDate ?? ""}
            onChange={(event) => onChange({ ...value, departureDate: event.target.value || null })}
          />
        </div>
      </div>
      <div className="booking-facts">
        {FACTS.map(({ field, label }) => (
          <div key={field} className="field">
            <label htmlFor={id + field}>{label}</label>
            <select
              id={id + field}
              value={value[field]}
              onChange={(event) => onChange({ ...value, [field]: event.target.value as Fact })}
            >
              {FACT_VALUES.map((fact) => (
                <option key={fact} value={fact}>
                  {capitalize(FACT_WORDS[fact])}
                </option>
              ))}
            </select>
          </div>
        ))}
      </div>
    </>
  );
}

export function BookingDialog({
  booking: { guestRef, ...stored },
  onDone,
  onClose,
}: {
  booking: BookingView;
  onDone: () => Promise<void>;
  onClose: () => void;
}) {
  const { api, building } = useDesk();
  // The page can read the list again while the dialog is open.
  const [opened] = useState<BookingDraft>(stored);
  const [draft, setDraft] = useState(opened);
  const tried = useRef(new Set<string>());
  const isClosed = useRef(false);
  return (
    <ConfirmDialog
      title={`Booking ${guestRef}`}
      action="Save booking"
      onClose={() => {
        isClosed.current = true;
        // The server can have a value that the page does not show.
        if (tried.current.size > 0) void onDone();
        onClose();
      }}
      onConfirm={async () => {
        const changes = changedFields(draft, opened, tried.current);
        if (Object.keys(changes).length > 0) {
          try {
            await api.saveBooking(building.slug, guestRef, changes);
          } catch (failure) {
            // A refusal stored nothing. Without an answer that the page can read, the server can
            // have these values.
            const isRefusal =
              failure instanceof ApiError && failure.status >= 400 && failure.status < 500;
            if (!isRefusal) {
              for (const field of Object.keys(changes)) tried.current.add(field);
              // The person closed the dialog during the request, so nothing reads the list later.
              if (isClosed.current) void onDone();
            }
            throw failure;
          }
          tried.current.clear();
        }
        // The page also reads the list again if nothing changed, so it shows what the server has.
        await onDone();
      }}
    >
      <p>These facts decide which changes of the house rules this guest gets.</p>
      <BookingFields value={draft} onChange={setDraft} />
    </ConfirmDialog>
  );
}
