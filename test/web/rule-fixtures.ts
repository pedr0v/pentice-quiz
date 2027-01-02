import type {
  BookingView,
  DecidedRule,
  HandoffView,
  ReadyUpdate,
  ReviewChange,
  ReviewRule,
  RuleChange,
  RuleChangesView,
  RuleSide,
  RuleUpdatesView,
  SentUpdate,
  TextPart,
} from "../../src/rule-updates/contract.ts";

/**
 * Payloads of the rule updates in the form of the contract. The page tests use them, because each
 * state of a list must be possible without the steps that lead to it.
 */

/** Makes the parts from a text with the changed words in brackets: "It costs [$22] per night." */
export const partsOf = (text: string): TextPart[] =>
  text
    .split(/(\[[^\]]*\])/)
    .filter((part) => part !== "")
    .map((part) =>
      part.startsWith("[")
        ? { text: part.slice(1, -1), changed: true }
        : { text: part, changed: false },
    );

export const textOf = (side: RuleSide) => side.parts.map(({ text }) => text).join("");

const side = (section: string, text: string, context: string | null = null): RuleSide => ({
  ruleKey: `key of ${text}`,
  section,
  parts: partsOf(text),
  context,
});

const changed = (section: string, before: string, now: string): RuleChange => ({
  before: side(section, before),
  now: side(section, now),
});

export const QUIET_HOURS = changed(
  "Noise",
  "Quiet hours are [10:00 PM] to 8:00 AM every day.",
  "Quiet hours are [9:00 PM] to 8:00 AM every day.",
);

const SPOTS = "The building has 8 parking spots in the garage on level B1.";
export const PARKING: RuleChange = {
  before: side(
    "Parking",
    "A spot must be booked in advance and costs [$18] per night; it is not included in the reservation.",
    `${SPOTS} A spot must be booked in advance and costs $18 per night; it is not included in the reservation.`,
  ),
  now: side(
    "Parking",
    "A spot must be booked in advance and costs [$22] per night; it is not included in the reservation.",
    `${SPOTS} A spot must be booked in advance and costs $22 per night; it is not included in the reservation.`,
  ),
};

export const NEW_RULE: RuleChange = {
  before: null,
  now: side("Amenities", "The roof terrace is closed on Mondays for cleaning."),
};

export const GONE_RULE: RuleChange = {
  before: side("Deposits and damages", "Lost key cards cost $25 each."),
  now: null,
};

/** The old text and the new text are for different guests. */
export const FEE = changed(
  "Deposits and damages",
  "A fee of $40 applies to [each stay].",
  "A fee of $40 applies to [guests with a car].",
);

export const SEVEN_CHANGES: RuleChange[] = [
  changed("Check-in and check-out", "Check-out is at [11:00 AM].", "Check-out is at [10:00 AM]."),
  QUIET_HOURS,
  PARKING,
  changed(
    "Smoking and pets",
    "The cleaning fee for smoking is [$300].",
    "The cleaning fee for smoking is [$350].",
  ),
  GONE_RULE,
  NEW_RULE,
  changed(
    "Amenities",
    "The gym on the ground floor is open [6:00 AM] to 11:00 PM with your door code.",
    "The gym on the ground floor is open [7:00 AM] to 11:00 PM with your door code.",
  ),
];

export const changesView = (
  changes: RuleChange[],
  change: Partial<RuleChangesView> = {},
): RuleChangesView => ({
  fingerprint: `list of ${changes.length}`,
  since: { channel: "message", date: "2026-12-28" },
  changes,
  ...change,
});

export const booking = (guestRef: string, change: Partial<BookingView> = {}): BookingView => ({
  guestRef,
  arrivalDate: null,
  departureDate: null,
  hasCar: "unknown",
  hasPet: "unknown",
  hasChildren: "unknown",
  ...change,
});

/** A change of the review list. The two sides have no audience yet. */
export function toReview(
  { before, now }: RuleChange,
  both: Partial<Pick<ReviewRule, "audience" | "suggestion" | "decidedBefore" | "fingerprint">> = {},
): ReviewChange {
  const rule = (item: RuleSide | null) =>
    item && {
      ...item,
      fingerprint: `${item.section}: ${item.ruleKey}`,
      audience: null,
      suggestion: null,
      decidedBefore: null,
      ...both,
    };
  return { before: rule(before), now: rule(now) };
}

export const readyUpdate = (
  item: BookingView,
  changes: RuleChange[],
  unknownFacts: ReadyUpdate["unknownFacts"] = [],
): ReadyUpdate => ({
  booking: item,
  unknownFacts,
  preview: changesView(changes, { fingerprint: `list of ${item.guestRef}` }),
  text: messageFor(changes),
});

/** The server writes the real text. The page shows it and copies it as it is. */
const messageFor = (changes: RuleChange[]) =>
  [
    "Harbor Lofts: the house rules changed since your link was first created on December 28.",
    ...changes.map(({ before, now }) =>
      [
        (now ?? before)!.section,
        now ? `Now: ${textOf(now)}` : null,
        before ? `Before: ${textOf(before)}` : null,
      ]
        .filter((line) => line !== null)
        .join("\n"),
    ),
  ].join("\n\n");

export const handoff = (id: number, guestRef: string, changes: RuleChange[]): HandoffView => ({
  id,
  guestRef,
  createdAt: new Date(Date.now() - 20 * 60_000).toISOString(),
  text: messageFor(changes),
  changes,
});

export const sentUpdate = (
  guestRef: string,
  channel: SentUpdate["channel"],
  changes: RuleChange[],
): SentUpdate => ({
  guestRef,
  channel,
  at: new Date(Date.now() - 26 * 3_600_000).toISOString(),
  changes,
});

export const decidedRule = (rule: RuleSide, audience: DecidedRule["audience"]): DecidedRule => ({
  ruleKey: rule.ruleKey,
  section: rule.section,
  text: textOf(rule),
  audience,
  decidedAt: new Date(Date.now() - 30 * 3_600_000).toISOString(),
});

export const updatesView = (change: Partial<RuleUpdatesView> = {}): RuleUpdatesView => ({
  timeZone: "America/Chicago",
  review: [],
  waiting: [],
  ready: [],
  handoffs: [],
  sent: [],
  decided: [],
  ...change,
});
