import { getDocument } from "../db/buildings.ts";
import { type Database, queryAll } from "../db/database.ts";
import { addDays, calendarDate } from "../domain/calendar.ts";
import { sha256 } from "../domain/hash.ts";
import { parseHouseRules } from "../domain/house-rules.ts";
import { compareRules, headingsKey, listRules, type Rule } from "../domain/rule-changes.ts";
import { BOOKING_COLUMNS, type BookingKey, getBooking } from "./bookings.ts";
import {
  type Audience,
  AUDIENCES,
  type BookingView,
  type Fact,
  type ReviewChange,
  type RuleChange,
  type RuleChangesView,
  type RuleSide,
  type Subject,
} from "./contract.ts";
import type { Delivery } from "./deliveries.ts";

/** The changes that one booking must get now, with the delivery and the version of the comparison. */
export type Preview = {
  booking: BookingView;
  hasActiveLink: boolean;
  from: Delivery;
  documentId: number;
  unknownFacts: Subject[];
  view: RuleChangesView;
};

export type RuleUpdates = {
  /** True if a version has too many rules, or if the bookings have too many delivered versions. */
  tooManyRules: boolean;
  /** The changes with a rule that has no audience. */
  review: ReviewChange[];
  /** The `guestRef` of each booking that waits for the review. */
  waiting: string[];
  previews: Preview[];
};

type BookingState = { booking: BookingView; hasActiveLink: boolean; newest: Delivery };

/** What the app knows about the audience of a rule. */
type AudienceRow = {
  ruleKey: string;
  audience: Audience | null;
  suggestion: Audience | null;
  /** Each heading of the rule that a person saw with a decision, as `headingsKey` gives it. */
  approvedSections: string[];
};

// An unknown departure counts as "still here" for this time, as an unknown fact counts as yes.
const OPEN_STAY_DAYS = 30;
const FACT_OF_SUBJECT = { car: "hasCar", pet: "hasPet", children: "hasChildren" } as const;
// The bookings of a building can have many delivered versions, and the source controls each one. The
// largest comparison is below this limit. After a decision, the list shows the next changes.
const MAX_REVIEW_LENGTH = 400_000;
// Each delivered version needs one comparison. It is less than half of `MAX_COMPARISONS`, so one read
// of the desk never removes a result that it needs.
export const MAX_DELIVERED_VERSIONS = 50;
const SUBJECTS = AUDIENCES.filter((audience): audience is Subject => audience !== "everyone");

/**
 * Calculates the updates of a building from the versions, the deliveries, the facts and the
 * audiences. No table holds a pending update, so nothing can be out of date.
 */
export function findRuleUpdates(db: Database, now: Date, buildingId: number): RuleUpdates {
  return calculateUpdates(db, now, buildingId, null);
}

/** The preview of one booking, or null if it must get no update now. */
export function findPreview(
  db: Database,
  now: Date,
  { buildingId, guestRef }: BookingKey,
): Preview | null {
  return calculateUpdates(db, now, buildingId, guestRef).previews[0] ?? null;
}

function calculateUpdates(
  db: Database,
  now: Date,
  buildingId: number,
  guestRef: string | null,
): RuleUpdates {
  const { documentId, timeZone } = queryAll<{ documentId: number; timeZone: string }>(
    db,
    `SELECT current_document_id AS documentId, time_zone AS timeZone FROM buildings
     WHERE id = :buildingId`,
    { buildingId },
  )[0]!;
  // A booking with the current version needs no comparison. That is the usual case.
  const states = listCurrentStays(db, now, { buildingId, guestRef, timeZone }).filter(
    ({ newest }) => newest.documentId !== documentId,
  );
  const updates: RuleUpdates = {
    tooManyRules: false,
    review: [],
    waiting: [],
    previews: [],
  };
  if (states.length === 0) return updates;

  const audiences = readAudiences(db, buildingId);
  const audienceOf = audienceReader(audiences);
  // The bookings of two versions can have one change with two headings. A person must see each one.
  const review = new Map<string, RuleChange>();
  let reviewLength = 0;

  // Many bookings have the same delivered version, so each comparison runs one time.
  const compared = findNewestVersions(states);
  for (const [deliveredId, group] of Map.groupBy(states, ({ newest }) => newest.documentId)) {
    const changes = compared.has(deliveredId) ? compareVersions(db, deliveredId, documentId) : null;
    if (changes === null) {
      updates.tooManyRules = true;
      updates.waiting.push(...group.map(({ booking }) => booking.guestRef));
      continue;
    }
    const undecided = changes
      .flatMap((change) => withVisibleHeadings(change, audienceOf))
      .filter((change) => sidesOf(change).some((side) => audienceOf(side) === null));
    for (const change of undecided) {
      reviewLength += lengthOf(change);
      if (reviewLength > MAX_REVIEW_LENGTH) break;
      review.set(JSON.stringify(headingsAndKeysOf(change)), change);
    }
    for (const { booking, hasActiveLink, newest } of group) {
      // One rule without an audience holds the complete update. A delivery of a part of the changes
      // would hide the rest, because the next comparison starts at the new delivery.
      if (undecided.length > 0) {
        updates.waiting.push(booking.guestRef);
        continue;
      }
      const applied = changes.filter((change) => appliesTo(booking, change, audienceOf));
      if (applied.length === 0) continue;
      updates.previews.push({
        booking,
        hasActiveLink,
        from: newest,
        documentId,
        unknownFacts: findUnknownFacts(booking, applied, audienceOf),
        view: {
          fingerprint: fingerprintOf({ buildingId, booking, newest, documentId, applied }),
          since: {
            channel: newest.channel,
            date: calendarDate(new Date(newest.createdAt), timeZone),
          },
          changes: applied,
        },
      });
    }
  }

  const rules = review.size === 0 ? null : readRules(db, documentId);
  const order = new Map((rules ?? []).map(({ key }, index) => [key, index] as const).toReversed());
  const positionOf = ({ now: side }: RuleChange) =>
    side ? order.get(side.ruleKey)! : Number.MAX_SAFE_INTEGER;
  const toReview = (side: RuleSide | null) => {
    if (!side) return null;
    const row = audiences.get(side.ruleKey);
    const audience = audienceOf(side);
    const decision = row?.audience ?? null;
    return {
      ...side,
      fingerprint: sideFingerprintOf(side),
      audience,
      // A decision replaces the suggestion. The person can have rejected it.
      suggestion: decision === null ? (row?.suggestion ?? null) : null,
      decidedBefore: audience === null ? decision : null,
    };
  };
  const byGuestRef = (a: string, b: string) => (a < b ? -1 : 1);
  return {
    tooManyRules: updates.tooManyRules,
    review: [...review.values()]
      .toSorted((a, b) => positionOf(a) - positionOf(b))
      .map((change) => ({ before: toReview(change.before), now: toReview(change.now) })),
    waiting: updates.waiting.toSorted(byGuestRef),
    previews: updates.previews.toSorted((a, b) =>
      byGuestRef(a.booking.guestRef, b.booking.guestRef),
    ),
  };
}

/** The versions that the desk compares. The version of the newest delivery comes first. */
function findNewestVersions(states: readonly BookingState[]): Set<number> {
  const newestFirst = states.toSorted((a, b) => b.newest.id - a.newest.id);
  const versions = new Set(newestFirst.map(({ newest }) => newest.documentId));
  return new Set([...versions].slice(0, MAX_DELIVERED_VERSIONS));
}

/**
 * True if the list still has each change that the booking must get between the two versions. A fact
 * or an audience can change after a person copied the list. A delivery of it would then hide a change.
 */
export function hasEachChange(
  db: Database,
  { buildingId, guestRef }: BookingKey,
  versions: { from: number; to: number },
  list: readonly RuleChange[],
): boolean {
  const booking = getBooking(db, { buildingId, guestRef });
  const audienceOf = audienceReader(readAudiences(db, buildingId));
  const changes = compareVersions(db, versions.from, versions.to);
  if (changes === null) return false;
  const listed = new Set(list.map(identityOf));
  return changes.every(
    (change) =>
      sidesOf(change).every((side) => audienceOf(side) !== null) &&
      (listed.has(identityOf(change)) || !appliesTo(booking, change, audienceOf)),
  );
}

/** The bookings that have a delivery and a stay that is not over. */
function listCurrentStays(
  db: Database,
  now: Date,
  {
    buildingId,
    guestRef,
    timeZone,
  }: { buildingId: number; guestRef: string | null; timeZone: string },
): BookingState[] {
  const rows = queryAll<BookingView & Delivery & { hasActiveInvite: 0 | 1 }>(
    db,
    `SELECT ${BOOKING_COLUMNS}, d.id, d.document_id AS documentId, d.channel,
       d.created_at AS createdAt,
       EXISTS (SELECT 1 FROM invites i
               WHERE i.building_id = b.building_id AND i.guest_ref = b.guest_ref
                 AND i.revoked_at IS NULL AND i.expires_at > :now) AS hasActiveInvite
     FROM bookings b
     JOIN rule_deliveries d ON d.id = (
       SELECT max(id) FROM rule_deliveries
       WHERE building_id = b.building_id AND guest_ref = b.guest_ref
     )
     WHERE b.building_id = :buildingId AND (:guestRef IS NULL OR b.guest_ref = :guestRef)`,
    { buildingId, guestRef, now: now.toISOString() },
  );
  const today = calendarDate(now, timeZone);
  return rows
    .filter(({ arrivalDate, departureDate, hasActiveInvite }) => {
      if (departureDate !== null) return departureDate >= today;
      // A link can expire before the arrival or during the stay.
      const isNearArrival = arrivalDate !== null && addDays(arrivalDate, OPEN_STAY_DAYS) >= today;
      return hasActiveInvite === 1 || isNearArrival;
    })
    .map((row) => {
      const { guestRef: ref, arrivalDate, departureDate, hasCar, hasPet, hasChildren } = row;
      const { id, documentId, channel, createdAt } = row;
      return {
        booking: { guestRef: ref, arrivalDate, departureDate, hasCar, hasPet, hasChildren },
        hasActiveLink: row.hasActiveInvite === 1,
        newest: { id, documentId, channel, createdAt },
      };
    });
}

function readAudiences(db: Database, buildingId: number): Map<string, AudienceRow> {
  const rows = queryAll<Omit<AudienceRow, "approvedSections"> & { approvedSections: string }>(
    db,
    `SELECT rule_key AS ruleKey, audience, suggested_audience AS suggestion,
       approved_sections AS approvedSections
     FROM rule_audiences WHERE building_id = :buildingId`,
    { buildingId },
  );
  return new Map(
    rows.map((row) => [
      row.ruleKey,
      { ...row, approvedSections: JSON.parse(row.approvedSections) },
    ]),
  );
}

// A document version is immutable, so its rules and the result of a comparison never change. All
// requests wait while the app compares two large versions. Null means too many rules.
type Results = { rules: Map<number, Rule[] | null>; changes: Map<string, RuleChange[] | null> };
const results = new WeakMap<Database, Results>();
const MAX_RULE_LISTS = 20;
const MAX_COMPARISONS = 100;

function resultsOf(db: Database): Results {
  const known = results.get(db) ?? { rules: new Map(), changes: new Map() };
  results.set(db, known);
  return known;
}

/** Returns the kept result, or calculates it. The result that a request used last is the last to go. */
function remember<Key, Value>(
  kept: Map<Key, Value>,
  limit: number,
  key: Key,
  calculate: () => Value,
): Value {
  const value = kept.has(key) ? kept.get(key)! : calculate();
  kept.delete(key);
  kept.set(key, value);
  if (kept.size > limit) kept.delete(kept.keys().next().value!);
  return value;
}

const readRules = (db: Database, documentId: number): Rule[] | null =>
  remember(resultsOf(db).rules, MAX_RULE_LISTS, documentId, () =>
    // The app stores only a document that `parseHouseRules` can read.
    listRules(parseHouseRules(getDocument(db, documentId).markdown)!),
  );

/** The changes between two versions, or null if one of them has too many rules. */
const compareVersions = (db: Database, from: number, to: number): RuleChange[] | null =>
  remember(resultsOf(db).changes, MAX_COMPARISONS, `${from}:${to}`, () => {
    // The current version comes first. If it is too large, the app does not read the other ones.
    const now = readRules(db, to);
    const before = now && readRules(db, from);
    return before && compareRules(before, now);
  });

const lengthOf = (change: RuleChange) =>
  sidesOf(change).reduce(
    (sum, { ruleKey, section, parts, context }) =>
      sum +
      ruleKey.length +
      section.length +
      (context?.length ?? 0) +
      parts.reduce((length, { text }) => length + text.length, 0),
    0,
  );

export const sidesOf = ({ before, now }: RuleChange): RuleSide[] =>
  [before, now].filter((side) => side !== null);

const ruleKeysOf = ({ before, now }: RuleChange) => [before?.ruleKey ?? null, now?.ruleKey ?? null];

const identityOf = (change: RuleChange) => JSON.stringify(ruleKeysOf(change));

const headingsAndKeysOf = (change: RuleChange) => [
  ...[change.before, change.now].map((side) => side && headingsKey(side.section)),
  ...ruleKeysOf(change),
];

/**
 * The decided audience of a side, or null. The guest sees the heading of the rule. So a decision counts
 * only if a person saw this heading, and the rule is in the review list again if not.
 */
type AudienceOf = (side: RuleSide) => Audience | null;

const audienceReader =
  (audiences: ReadonlyMap<string, AudienceRow>): AudienceOf =>
  ({ ruleKey, section }) => {
    const row = audiences.get(ruleKey);
    return row?.approvedSections.includes(headingsKey(section)) ? row.audience : null;
  };

/**
 * A pair shows only the heading of its new side. If the old side waits below another heading, the
 * review shows the two sides as two items. A person then never approves a heading that is not visible.
 */
function withVisibleHeadings(change: RuleChange, audienceOf: AudienceOf): RuleChange[] {
  const { before, now } = change;
  if (!before || !now || headingsKey(before.section) === headingsKey(now.section)) return [change];
  if (audienceOf(before) !== null) return [change];
  return [
    { before: null, now: withoutMarks(now) },
    { before: withoutMarks(before), now: null },
  ];
}

const withoutMarks = (side: RuleSide): RuleSide => ({
  ...side,
  parts: [{ text: side.parts.map(({ text }) => text).join(""), changed: false }],
});

/** Each side must have an audience. An unknown fact counts as yes. */
const appliesTo = (booking: BookingView, change: RuleChange, audienceOf: AudienceOf) =>
  sidesOf(change).some((side) => factFor(booking, audienceOf(side)!) !== "no");

const factFor = (booking: BookingView, audience: Audience): Fact =>
  audience === "everyone" ? "yes" : booking[FACT_OF_SUBJECT[audience]];

/** The subjects with an unknown fact. A change that applies for another reason does not count. */
function findUnknownFacts(
  booking: BookingView,
  applied: readonly RuleChange[],
  audienceOf: AudienceOf,
): Subject[] {
  const unknown = applied.flatMap((change) => {
    const audiences = sidesOf(change).map((side) => audienceOf(side)!);
    const isCertain = audiences.some((audience) => factFor(booking, audience) === "yes");
    return isCertain ? [] : audiences.filter((audience) => factFor(booking, audience) !== "no");
  });
  return SUBJECTS.filter((subject) => unknown.includes(subject));
}

/**
 * Identifies what the person sees for one side of the review: the rule, its headings and the paragraph
 * around it. Each of them can change which guests the rule is for. The marked words are not in the hash,
 * because they depend on the other side. The order of the headings is no change.
 */
const sideFingerprintOf = ({ ruleKey, section, context }: RuleSide) =>
  sha256(JSON.stringify([ruleKey, headingsKey(section), context]));

/** Another fact, audience, version or delivery gives another list, or another ID in this hash. */
function fingerprintOf({
  buildingId,
  booking,
  newest,
  documentId,
  applied,
}: Omit<BookingState, "hasActiveLink"> & {
  buildingId: number;
  documentId: number;
  applied: RuleChange[];
}): string {
  return sha256(
    JSON.stringify([
      buildingId,
      booking.guestRef,
      newest.id,
      documentId,
      applied.map((change) => ruleKeysOf(change)),
    ]),
  );
}
