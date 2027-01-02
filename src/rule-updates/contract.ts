/**
 * The payloads of the rule updates. The server and the pages use the same types, so the two sides
 * cannot differ.
 */

/** A fact of a booking. `unknown` means that operations gave no value. */
export const FACT_VALUES = ["yes", "no", "unknown"] as const;
export type Fact = (typeof FACT_VALUES)[number];

/** The guests who must get a change of one rule. A person decides it for each rule. */
export const AUDIENCES = ["everyone", "car", "pet", "children"] as const;
export type Audience = (typeof AUDIENCES)[number];

/** An audience that depends on a fact of the booking. */
export type Subject = Exclude<Audience, "everyone">;

/** The event that made a delivery. */
export const DELIVERY_CHANNELS = ["message", "update", "page", "migration"] as const;
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];

/** A part of a rule text. `changed` marks the words that the other side does not have. */
export type TextPart = { text: string; changed: boolean };

/** One side of a change: a rule of the old version or of the new version. */
export type RuleSide = {
  /** The key of the rule text. It does not include the section. */
  ruleKey: string;
  /** The heading of the section in the version of this side. */
  section: string;
  /** The rule text in parts. The parts together are the text. */
  parts: TextPart[];
  /** The paragraph or list item that contains the rule. Null if the rule is the complete item. */
  context: string | null;
};

/**
 * One change between two versions. A different rule has the two sides. A new rule has no `before`.
 * A rule that is gone has no `now`. One side is always present.
 */
export type RuleChange = { before: RuleSide | null; now: RuleSide | null };

/** The start of a comparison: the newest delivery of the booking. */
export type Since = {
  channel: DeliveryChannel;
  /** The calendar date of the delivery in the time zone of the building: YYYY-MM-DD. */
  date: string;
};

/** The changes that one booking must get now. The guest page shows this list. */
export type RuleChangesView = {
  /** Identifies this list for this booking. Each call that records something sends it back. */
  fingerprint: string;
  since: Since;
  changes: RuleChange[];
};

export type BookingView = {
  guestRef: string;
  /** A calendar date, YYYY-MM-DD, or null. */
  arrivalDate: string | null;
  /** A calendar date, YYYY-MM-DD, or null. */
  departureDate: string | null;
  hasCar: Fact;
  hasPet: Fact;
  hasChildren: Fact;
};

/** The fields of a booking that a call can set. A field that the call leaves out keeps its value. */
export type BookingInput = Partial<Omit<BookingView, "guestRef">>;

/** A rule in the review list of the desk. */
export type ReviewRule = RuleSide & {
  /** Identifies what the person sees for this side. The approval sends it back. */
  fingerprint: string;
  /** Null until a person decides. */
  audience: Audience | null;
  /** The suggestion of the model, or null. It never decides. */
  suggestion: Audience | null;
  /** The audience that a person gave to this rule before its heading changed, or null. */
  decidedBefore: Audience | null;
};

/** A change with one rule or more that has no audience. No guest sees it. */
export type ReviewChange = { before: ReviewRule | null; now: ReviewRule | null };

/** A booking with a preview and no open handoff. */
export type ReadyUpdate = {
  booking: BookingView;
  /** The subjects with an unknown fact that put a change in this update. */
  unknownFacts: Subject[];
  preview: RuleChangesView;
  /** The text for the guest, from the fixed template. */
  text: string;
};

/** A text that a person copied and did not mark as sent. */
export type HandoffView = {
  id: number;
  guestRef: string;
  createdAt: string;
  text: string;
  changes: RuleChange[];
  /** The list of this booking is not the copied one now. The person must not send the text. */
  outdated?: true;
};

/** A delivery that a person or the guest recorded. */
export type SentUpdate = {
  guestRef: string;
  channel: Extract<DeliveryChannel, "update" | "page">;
  at: string;
  changes: RuleChange[];
};

/** A rule with an audience. A person can change the audience. */
export type DecidedRule = {
  ruleKey: string;
  section: string;
  text: string;
  audience: Audience;
  decidedAt: string;
};

/** The answer of `GET /api/buildings/:slug/rule-updates`. */
export type RuleUpdatesView = {
  timeZone: string;
  /** A version has too many rules to compare. Its bookings are in `waiting` and get no update. */
  tooManyRules?: true;
  review: ReviewChange[];
  /** The `guestRef` of each booking that waits for the review. */
  waiting: string[];
  ready: ReadyUpdate[];
  handoffs: HandoffView[];
  /** The newest records first. */
  sent: SentUpdate[];
  decided: DecidedRule[];
};

/** The body of `POST /api/buildings/:slug/rule-audiences`. */
export type AudienceDecisions = {
  decisions: {
    ruleKey: string;
    audience: Audience;
    /** The side of the review list that the person saw. A decision without it approves no heading. */
    fingerprint?: string;
  }[];
};

/** The answer of `POST /api/buildings/:slug/rule-updates/handoffs`. */
export type CreatedHandoff = { id: number; text: string };

/** The answer of `POST /api/rule-changes/seen`, and the details of its 409 error. */
export type SeenRuleChanges = { ruleChanges: RuleChangesView | null };

/** The error codes of the rule updates. Each one has the status 409. */
export const RULE_UPDATE_ERRORS = {
  /** The list is not the current one. The page must load it again. */
  moved: "rule_changes_moved",
  /** The booking has a copied text that nobody marked as sent or discarded. */
  handoffOpen: "handoff_open",
  /** Another delivery came after the copy, and the order is not known. */
  conflict: "delivery_conflict",
  /** The review list changed after the page loaded it. */
  reviewMoved: "review_moved",
} as const;
