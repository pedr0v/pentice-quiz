import { type Building, getBuilding, getTimeZone } from "../db/buildings.ts";
import { type Database, execute, inTransaction, queryAll, queryOne } from "../db/database.ts";
import { AppError } from "../errors.ts";
import { listDecidedRules } from "./audiences.ts";
import { type BookingKey, getBooking } from "./bookings.ts";
import {
  type CreatedHandoff,
  type HandoffView,
  RULE_UPDATE_ERRORS,
  type RuleChange,
  type RuleUpdatesView,
  type SeenRuleChanges,
} from "./contract.ts";
import { addDelivery, findNewestDelivery, listSentUpdates } from "./deliveries.ts";
import { findPreview, findRuleUpdates, hasEachChange, type Preview } from "./previews.ts";
import { updateText } from "./update-text.ts";

/** A handoff is open until it has a delivery or a discard. */
const IS_OPEN = `h.discarded_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM rule_deliveries d WHERE d.handoff_id = h.id)`;

/** The lists of the desk. */
export function viewRuleUpdates(db: Database, now: Date, building: Building): RuleUpdatesView {
  const { tooManyRules, review, waiting, previews } = findRuleUpdates(db, now, building.id);
  const texts = new Map(
    previews.map(({ booking, hasActiveLink, view }) => [
      booking.guestRef,
      updateText(building.name, view, hasActiveLink),
    ]),
  );
  const handoffs = listOpenHandoffs(db, building.id, texts);
  const copied = new Set(handoffs.map(({ guestRef }) => guestRef));
  return {
    timeZone: getTimeZone(db, building.id),
    ...(tooManyRules ? { tooManyRules } : {}),
    review,
    waiting,
    ready: previews
      .filter(({ booking }) => !copied.has(booking.guestRef))
      .map(({ booking, unknownFacts, view }) => ({
        booking,
        unknownFacts,
        preview: view,
        text: texts.get(booking.guestRef)!,
      })),
    handoffs,
    sent: listSentUpdates(db, building.id),
    decided: listDecidedRules(db, building.id, review),
  };
}

/** The list of the guest notice, or null. It writes nothing, so the notice stays after a reload. */
export function viewRuleChanges(
  db: Database,
  now: Date,
  { buildingId, guestRef }: BookingKey,
): SeenRuleChanges {
  return { ruleChanges: findPreview(db, now, { buildingId, guestRef })?.view ?? null };
}

/**
 * The guest selected "Got it". It records a delivery only for the list that is current now. If the
 * booking has a delivery of this list, also from a text that a person sent, the call changes nothing.
 * Returns the list that is current after it.
 */
export function markChangesSeen(
  db: Database,
  now: Date,
  { buildingId, guestRef }: BookingKey,
  fingerprint: string,
): SeenRuleChanges {
  const key = { buildingId, guestRef };
  return inTransaction(db, () => {
    const isRetry = queryOne(
      db,
      `SELECT id FROM rule_deliveries WHERE building_id = :buildingId AND guest_ref = :guestRef
         AND fingerprint = :fingerprint`,
      { ...key, fingerprint },
    );
    if (!isRetry) {
      const { documentId, view } = requirePreview(db, now, key, fingerprint);
      addDelivery(db, now, key, {
        channel: "page",
        documentId,
        fingerprint,
        changes: view.changes,
      });
    }
    return viewRuleChanges(db, now, key);
  });
}

/** Returns the preview of this fingerprint, or throws a 409 error with the current list. */
function requirePreview(db: Database, now: Date, key: BookingKey, fingerprint: string): Preview {
  const preview = findPreview(db, now, key);
  if (preview?.view.fingerprint === fingerprint) return preview;
  const message = "The list of changes is not the current one. Look at the new list.";
  const details: SeenRuleChanges = { ruleChanges: preview?.view ?? null };
  throw new AppError(409, RULE_UPDATE_ERRORS.moved, message, { details });
}

// ---------------------------------------------------------------------------
// Handoffs
// ---------------------------------------------------------------------------

type Handoff = BookingKey & {
  id: number;
  fromDeliveryId: number;
  documentId: number;
  fingerprint: string;
  changes: string;
  discardedAt: string | null;
  /** The delivery that this handoff made, or null. */
  deliveryId: number | null;
};

/**
 * `texts` has the current text of each booking with a preview. A copied text is outdated if the app
 * would write another text now. A new version that gives the booking the same text changes nothing.
 */
function listOpenHandoffs(
  db: Database,
  buildingId: number,
  texts: ReadonlyMap<string, string>,
): HandoffView[] {
  return queryAll<Omit<HandoffView, "changes"> & { changes: string }>(
    db,
    `SELECT h.id, h.guest_ref AS guestRef, h.created_at AS createdAt, h.text, h.changes
     FROM rule_handoffs h WHERE h.building_id = :buildingId AND ${IS_OPEN} ORDER BY h.id`,
    { buildingId },
  ).map(({ changes, ...row }) => ({
    ...row,
    changes: JSON.parse(changes),
    ...(texts.get(row.guestRef) === row.text ? {} : { outdated: true }),
  }));
}

/** A person selected "Copy the text". The handoff keeps the exact text that the person sends. */
export function createHandoff(
  db: Database,
  now: Date,
  { buildingId, guestRef }: BookingKey,
  fingerprint: string,
): CreatedHandoff {
  const key = { buildingId, guestRef };
  return inTransaction(db, () => {
    getBooking(db, key);
    const open = queryOne(
      db,
      `SELECT h.id FROM rule_handoffs h
       WHERE h.building_id = :buildingId AND h.guest_ref = :guestRef AND ${IS_OPEN}`,
      key,
    );
    if (open) {
      const message = "This booking has a copied text. First mark it as sent, or discard it.";
      throw new AppError(409, RULE_UPDATE_ERRORS.handoffOpen, message);
    }
    const { from, documentId, view, hasActiveLink } = requirePreview(db, now, key, fingerprint);
    const text = updateText(getBuilding(db, buildingId).name, view, hasActiveLink);
    const { lastInsertRowid } = execute(
      db,
      `INSERT INTO rule_handoffs (building_id, guest_ref, from_delivery_id, document_id,
         fingerprint, changes, text, created_at)
       VALUES (:buildingId, :guestRef, :fromDeliveryId, :documentId, :fingerprint, :changes, :text,
         :createdAt)`,
      {
        ...key,
        fromDeliveryId: from.id,
        documentId,
        fingerprint,
        changes: JSON.stringify(view.changes),
        text,
        createdAt: now.toISOString(),
      },
    );
    return { id: Number(lastInsertRowid), text };
  });
}

/** Returns the handoff, or throws a 404 error. A handoff of another building is also unknown. */
function getHandoff(db: Database, buildingId: number, id: number): Handoff {
  const handoff = queryOne<Handoff>(
    db,
    `SELECT h.id, h.building_id AS buildingId, h.guest_ref AS guestRef,
       h.from_delivery_id AS fromDeliveryId, h.document_id AS documentId, h.fingerprint, h.changes,
       h.discarded_at AS discardedAt,
       (SELECT d.id FROM rule_deliveries d WHERE d.handoff_id = h.id) AS deliveryId
     FROM rule_handoffs h WHERE h.id = :id AND h.building_id = :buildingId`,
    { id, buildingId },
  );
  if (!handoff) throw new AppError(404, "unknown_handoff", "This copied text does not exist.");
  return handoff;
}

/**
 * A person confirms that the text went to the guest. The building can have a newer version now. The
 * app then records the version of the text, and the correction is a new pending update. Returns the
 * ID of the delivery. A second call returns the same one.
 */
export function markHandoffSent(db: Database, now: Date, buildingId: number, id: number): number {
  return inTransaction(db, () => {
    const handoff = getHandoff(db, buildingId, id);
    if (handoff.deliveryId !== null) return handoff.deliveryId;
    if (handoff.discardedAt !== null) {
      throw new AppError(409, "handoff_discarded", "A person discarded this text before.");
    }
    const { documentId, fingerprint, fromDeliveryId } = handoff;
    const newest = findNewestDelivery(db, handoff)!;
    // The guest can select "Got it" for the same version before the person marks the text as sent.
    if (newest.id !== fromDeliveryId && newest.documentId !== documentId) {
      const message =
        "The app recorded another version for this booking after the copy. The order is not known. " +
        "Look at the booking and discard this text.";
      throw new AppError(409, RULE_UPDATE_ERRORS.conflict, message);
    }
    const changes: RuleChange[] = JSON.parse(handoff.changes);
    const versions = { from: newest.documentId, to: documentId };
    if (newest.id === fromDeliveryId && !hasEachChange(db, handoff, versions, changes)) {
      const message =
        "The facts or the audiences changed after you copied this text, and it does not have each " +
        "change for this booking now. Discard this text and copy the new one.";
      throw new AppError(409, RULE_UPDATE_ERRORS.conflict, message);
    }
    return addDelivery(db, now, handoff, {
      channel: "update",
      handoffId: id,
      documentId,
      fingerprint,
      changes,
    });
  });
}

/** Closes a handoff without a delivery. A second call changes nothing. */
export function discardHandoff(db: Database, now: Date, buildingId: number, id: number): void {
  inTransaction(db, () => {
    const { deliveryId, discardedAt } = getHandoff(db, buildingId, id);
    if (deliveryId !== null) {
      throw new AppError(409, "handoff_sent", "A person marked this text as sent before.");
    }
    if (discardedAt !== null) return;
    execute(db, "UPDATE rule_handoffs SET discarded_at = :now WHERE id = :id", {
      id,
      now: now.toISOString(),
    });
  });
}
