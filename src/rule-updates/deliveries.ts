import { type Database, execute, queryAll, queryOne } from "../db/database.ts";
import type { BookingKey } from "./bookings.ts";
import type { DeliveryChannel, RuleChange, SentUpdate } from "./contract.ts";

/** A record that a booking got one version of the house rules. */
export type Delivery = {
  id: number;
  documentId: number;
  channel: DeliveryChannel;
  createdAt: string;
};

/** The list of changes that an update or the guest notice showed. */
type DeliveredChanges = { fingerprint: string; changes: RuleChange[] };

type NewDelivery = { documentId: number } & (
  | { channel: "message" }
  | ({ channel: "page" } & DeliveredChanges)
  | ({ channel: "update"; handoffId: number } & DeliveredChanges)
);

const SENT_LIMIT = 50;

/** The newest delivery of the booking has the largest ID, because each row follows the one before. */
export function findNewestDelivery(
  db: Database,
  { buildingId, guestRef }: BookingKey,
): Delivery | undefined {
  return queryOne(
    db,
    `SELECT id, document_id AS documentId, channel, created_at AS createdAt FROM rule_deliveries
     WHERE building_id = :buildingId AND guest_ref = :guestRef ORDER BY id DESC LIMIT 1`,
    { buildingId, guestRef },
  );
}

/**
 * Adds a delivery after the newest one of the booking and returns its ID. The caller opens the
 * transaction. The app cannot see the dispatch of the pre-arrival message, so it assumes it.
 */
export function addDelivery(
  db: Database,
  now: Date,
  { buildingId, guestRef }: BookingKey,
  delivery: NewDelivery,
): number {
  const { documentId, channel } = delivery;
  const shown = channel === "message" ? null : delivery;
  const { lastInsertRowid } = execute(
    db,
    `INSERT INTO rule_deliveries (building_id, guest_ref, document_id, channel, is_assumed,
       previous_delivery_id, handoff_id, fingerprint, changes, created_at)
     VALUES (:buildingId, :guestRef, :documentId, :channel, :isAssumed, :previousId, :handoffId,
       :fingerprint, :changes, :createdAt)`,
    {
      buildingId,
      guestRef,
      documentId,
      channel,
      isAssumed: channel === "message" ? 1 : 0,
      previousId: findNewestDelivery(db, { buildingId, guestRef })?.id ?? null,
      handoffId: channel === "update" ? delivery.handoffId : null,
      fingerprint: shown?.fingerprint ?? null,
      changes: shown && JSON.stringify(shown.changes),
      createdAt: now.toISOString(),
    },
  );
  return Number(lastInsertRowid);
}

/** The newest deliveries that a person or a guest recorded. */
export function listSentUpdates(db: Database, buildingId: number): SentUpdate[] {
  return queryAll<Omit<SentUpdate, "changes"> & { changes: string }>(
    db,
    `SELECT guest_ref AS guestRef, channel, created_at AS at, changes FROM rule_deliveries
     WHERE building_id = :buildingId AND channel IN ('update', 'page')
     ORDER BY id DESC LIMIT ${SENT_LIMIT}`,
    { buildingId },
  ).map((row) => ({ ...row, changes: JSON.parse(row.changes) }));
}
