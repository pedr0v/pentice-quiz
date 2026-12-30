import { expect, test } from "vitest";
import { createAttempt } from "../../src/attempts/attempts.ts";
import { queryAll } from "../../src/db/database.ts";
import {
  authenticateInvite,
  createInvite,
  listInvites,
  revokeInvite,
} from "../../src/invites/invites.ts";
import { databaseWithHarbor, LATER, NOW, RULES } from "../support/fixtures.ts";

function setup() {
  const { db, building } = databaseWithHarbor();
  const create = (guestRef: string) =>
    createInvite(db, NOW, { buildingId: building.id, guestRef, expiresAt: LATER });
  return { db, building, create };
}

test("a token identifies the booking, and the database holds only its hash", () => {
  const { db, building, create } = setup();
  const { id, token } = create("GUEST-1");
  expect(Buffer.from(token, "base64url")).toHaveLength(16);
  expect(authenticateInvite(db, NOW, token)).toEqual({
    id,
    buildingId: building.id,
    guestRef: "GUEST-1",
  });
  expect(JSON.stringify(queryAll(db, "SELECT * FROM invites"))).not.toContain(token);
});

test("an unknown, expired or revoked token is not valid", () => {
  const { db, create } = setup();
  const { id, token } = create("GUEST-1");
  expect(() => authenticateInvite(db, NOW, "unknown")).toThrow("not valid");
  expect(() => authenticateInvite(db, LATER, token)).toThrow("expired");
  revokeInvite(db, NOW, id);
  expect(() => authenticateInvite(db, NOW, token)).toThrow("no longer valid");
});

test("a second revoke changes nothing, and an unknown invite gives an error", () => {
  const { db, create } = setup();
  const { id } = create("GUEST-1");
  revokeInvite(db, NOW, id);
  expect(() => revokeInvite(db, LATER, id)).not.toThrow();
  expect(() => revokeInvite(db, NOW, 999)).toThrow("does not exist");
});

test("the list shows the state of each invite", () => {
  const { db, building, create } = setup();
  create("NOT-STARTED");
  createAttempt(db, RULES, NOW, authenticateInvite(db, NOW, create("STARTED").token), {
    retake: false,
  });
  create("STARTED"); // a resend for the same booking
  revokeInvite(db, NOW, create("REVOKED").id);

  const states = (now: Date) =>
    listInvites(db, now, building.id).map(({ guestRef, state }) => `${guestRef} ${state}`);
  expect(states(NOW)).toEqual([
    "REVOKED revoked",
    "STARTED in_progress",
    "STARTED in_progress",
    "NOT-STARTED not_started",
  ]);
  expect(states(LATER)).toContain("NOT-STARTED expired");
});
