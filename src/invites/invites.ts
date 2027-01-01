import { randomBytes } from "node:crypto";
import { getBuilding } from "../db/buildings.ts";
import { type Database, execute, inTransaction, queryAll, queryOne } from "../db/database.ts";
import { sha256 } from "../domain/hash.ts";
import { AppError } from "../errors.ts";
import { saveBooking } from "../rule-updates/bookings.ts";
import type { BookingInput } from "../rule-updates/contract.ts";
import { addDelivery, findNewestDelivery } from "../rule-updates/deliveries.ts";

/** The booking that a valid token identifies. */
export type Invite = { id: number; buildingId: number; guestRef: string };

/**
 * Creates an invite and returns its token. The database holds only the hash,
 * so the app cannot show the token a second time.
 *
 * The first invite of a booking stands for the dispatch of the pre-arrival message, so it also adds
 * the first delivery. A later invite of the same booking adds none.
 */
export function createInvite(
  db: Database,
  now: Date,
  {
    buildingId,
    guestRef,
    expiresAt,
    booking = {},
  }: { buildingId: number; guestRef: string; expiresAt: Date; booking?: BookingInput },
): { id: number; token: string } {
  // 128 random bits: nobody can guess the token, and the link stays short.
  const token = randomBytes(16).toString("base64url");
  return inTransaction(db, () => {
    const { lastInsertRowid } = execute(
      db,
      `INSERT INTO invites (building_id, guest_ref, token_hash, created_at, expires_at)
       VALUES (:buildingId, :guestRef, :tokenHash, :createdAt, :expiresAt)`,
      {
        buildingId,
        guestRef,
        // A random token of 16 bytes needs no salt and no slow hash.
        tokenHash: sha256(token),
        createdAt: now.toISOString(),
        expiresAt: expiresAt.toISOString(),
      },
    );
    const key = { buildingId, guestRef };
    saveBooking(db, key, booking);
    if (!findNewestDelivery(db, key)) {
      const documentId = getBuilding(db, buildingId).currentDocumentId;
      addDelivery(db, now, key, { channel: "message", documentId });
    }
    return { id: Number(lastInsertRowid), token };
  });
}

/** Returns the invite of the token, or throws a 401 error. */
export function authenticateInvite(db: Database, now: Date, token: string): Invite {
  const invite = queryOne<Invite & { expiresAt: string; revokedAt: string | null }>(
    db,
    `SELECT id, building_id AS buildingId, guest_ref AS guestRef,
       expires_at AS expiresAt, revoked_at AS revokedAt
     FROM invites WHERE token_hash = :tokenHash`,
    { tokenHash: sha256(token) },
  );
  if (!invite) throw new AppError(401, "invalid_invite", "This invite link is not valid.");
  if (invite.revokedAt !== null) {
    throw new AppError(401, "invite_revoked", "This invite link is no longer valid.");
  }
  if (invite.expiresAt <= now.toISOString()) {
    throw new AppError(401, "invite_expired", "This invite link is expired.");
  }
  return { id: invite.id, buildingId: invite.buildingId, guestRef: invite.guestRef };
}

/** Revokes an invite. A second revoke changes nothing. */
export function revokeInvite(db: Database, now: Date, id: number): void {
  const { changes } = execute(
    db,
    "UPDATE invites SET revoked_at = :now WHERE id = :id AND revoked_at IS NULL",
    { id, now: now.toISOString() },
  );
  if (changes === 0 && !queryOne(db, "SELECT id FROM invites WHERE id = :id", { id })) {
    throw new AppError(404, "unknown_invite", "This invite does not exist.");
  }
}

export type InviteState = "not_started" | "in_progress" | "submitted" | "expired" | "revoked";

export type InviteSummary = {
  id: number;
  guestRef: string;
  state: InviteState;
  /** The guest has a result and works on another attempt. */
  retakeInProgress: boolean;
  createdAt: string;
  expiresAt: string;
};

/**
 * Lists the invites, newest first. Two invites of one booking share the attempts,
 * so the state comes from the attempts of the booking.
 */
export function listInvites(db: Database, now: Date, buildingId: number): InviteSummary[] {
  return queryAll<Omit<InviteSummary, "retakeInProgress"> & { retakeInProgress: 0 | 1 }>(
    db,
    `SELECT i.id, i.guest_ref AS guestRef, i.created_at AS createdAt, i.expires_at AS expiresAt,
       CASE
         WHEN i.revoked_at IS NOT NULL THEN 'revoked'
         WHEN own.submitted > 0 THEN 'submitted'
         WHEN i.expires_at <= :now THEN 'expired'
         WHEN own.open > 0 THEN 'in_progress'
         ELSE 'not_started'
       END AS state,
       coalesce(own.submitted > 0 AND own.open > 0, 0) AS retakeInProgress
     FROM invites i
     LEFT JOIN (
       SELECT guest_ref, count(*) FILTER (WHERE status = 'submitted') AS submitted,
         count(*) FILTER (WHERE status = 'in_progress') AS open
       FROM attempts WHERE building_id = :buildingId GROUP BY guest_ref
     ) own ON own.guest_ref = i.guest_ref
     WHERE i.building_id = :buildingId
     ORDER BY i.id DESC`,
    { buildingId, now: now.toISOString() },
  ).map((row) => ({ ...row, retakeInProgress: row.retakeInProgress === 1 }));
}
