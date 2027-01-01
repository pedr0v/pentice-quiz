import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { getBuilding, getTimeZone } from "../../src/db/buildings.ts";
import { type Database, execute, openDatabase, queryAll } from "../../src/db/database.ts";
import { calendarDate } from "../../src/domain/calendar.ts";
import { createInvite } from "../../src/invites/invites.ts";
import { decideAudiences } from "../../src/rule-updates/audiences.ts";
import type { ReviewChange } from "../../src/rule-updates/contract.ts";
import { findRuleUpdates } from "../../src/rule-updates/previews.ts";
import { viewRuleChanges } from "../../src/rule-updates/updates.ts";

const MIGRATIONS = join(import.meta.dirname, "../../migrations");

/** A database file of the app before migration 003. The caller fills it, and then the app starts. */
function migrated(fill: (db: Database) => void) {
  const folder = mkdtempSync(join(tmpdir(), "quiz-"));
  onTestFinished(() => rmSync(folder, { recursive: true }));
  const old = join(folder, "migrations");
  for (const file of ["001_init.sql", "002_jobs.sql"]) {
    cpSync(join(MIGRATIONS, file), join(old, file));
  }
  const path = join(folder, "quiz.db");
  const before = openDatabase(path, old);
  fill(before);
  before.close();
  const db = openDatabase(path);
  onTestFinished(() => db.close());
  return db;
}

function addBuilding(db: Database, id: number, versions: string[]) {
  db.exec(`INSERT INTO buildings (id, slug, name, source_url, created_at)
    VALUES (${id}, 'b-${id}', 'House ${id}', 'https://example.com/${id}', 'now')`);
  for (const [index, markdown] of versions.entries()) {
    const { lastInsertRowid } = execute(
      db,
      `INSERT INTO documents (building_id, content_hash, markdown, fetched_at)
       VALUES (:id, :hash, :markdown, 'now')`,
      { id, hash: `hash-${index}`, markdown },
    );
    db.exec(`UPDATE buildings SET current_document_id = ${lastInsertRowid} WHERE id = ${id}`);
  }
}

function addInvite(db: Database, buildingId: number, guestRef: string, token: string) {
  db.exec(`INSERT INTO invites (building_id, guest_ref, token_hash, created_at, expires_at)
    VALUES (${buildingId}, '${guestRef}', '${token}', '2026-01-01T00:00:00.000Z',
      '2999-01-01T00:00:00.000Z')`);
}

test("each booking with an invite gets one assumed delivery of the current version", () => {
  const start = new Date().toISOString();
  const db = migrated((old) => {
    addBuilding(old, 1, ["# A\n\n## S\n\nFirst.", "# A\n\n## S\n\nSecond."]);
    addBuilding(old, 2, ["# B\n\n## S\n\nThird."]);
    addBuilding(old, 3, []);
    addInvite(old, 1, "GUEST-1", "t1");
    addInvite(old, 1, "GUEST-1", "t2");
    addInvite(old, 1, "GUEST-2", "t3");
    // The same code in another building is another booking.
    addInvite(old, 2, "GUEST-1", "t4");
  });
  expect(queryAll(db, "SELECT * FROM bookings ORDER BY building_id, guest_ref")).toEqual(
    [
      [1, "GUEST-1"],
      [1, "GUEST-2"],
      [2, "GUEST-1"],
    ].map(([building_id, guest_ref]) => ({
      building_id,
      guest_ref,
      arrival_date: null,
      departure_date: null,
      has_car: "unknown",
      has_pet: "unknown",
      has_children: "unknown",
    })),
  );
  const deliveries = queryAll<{ created_at: string }>(
    db,
    `SELECT building_id, guest_ref, document_id, channel, is_assumed, previous_delivery_id,
       handoff_id, fingerprint, changes, created_at FROM rule_deliveries ORDER BY id`,
  );
  const first = { channel: "migration", is_assumed: 1, previous_delivery_id: null };
  const empty = { handoff_id: null, fingerprint: null, changes: null };
  const created_at = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  expect(deliveries).toEqual([
    { building_id: 1, guest_ref: "GUEST-1", document_id: 2, ...first, ...empty, created_at },
    { building_id: 1, guest_ref: "GUEST-2", document_id: 2, ...first, ...empty, created_at },
    { building_id: 2, guest_ref: "GUEST-1", document_id: 3, ...first, ...empty, created_at },
  ]);
  for (const delivery of deliveries) {
    expect(delivery.created_at >= start).toBe(true);
    expect(delivery.created_at <= new Date().toISOString()).toBe(true);
  }
  expect(getTimeZone(db, 1)).toBe("America/Chicago");
});

test("a later invite of an old booking adds no delivery, and a change shows from the migration", () => {
  const db = migrated((old) => {
    addBuilding(old, 1, ["# A\n\n## S\n\nFirst."]);
    addInvite(old, 1, "GUEST-1", "t1");
  });
  const now = new Date();
  const key = { buildingId: 1, guestRef: "GUEST-1" };
  createInvite(db, now, { ...key, expiresAt: new Date("2999-01-01") });
  expect(queryAll(db, "SELECT id FROM rule_deliveries")).toHaveLength(1);

  addVersion(db, "# A\n\n## S\n\nFirst.\n\nSecond.");
  expect(getBuilding(db, 1).currentDocumentId).toBe(2);
  expect(viewRuleChanges(db, now, key)).toEqual({ ruleChanges: null });
  const [{ now: added }] = findRuleUpdates(db, now, 1).review as [ReviewChange];
  const { ruleKey, fingerprint } = added!;
  decideAudiences(db, now, 1, { decisions: [{ ruleKey, fingerprint, audience: "everyone" }] });
  expect(viewRuleChanges(db, now, key).ruleChanges).toMatchObject({
    since: { channel: "migration", date: calendarDate(now, "America/Chicago") },
    changes: [{ before: null, now: { parts: [{ text: "Second." }] } }],
  });
});

function addVersion(db: Database, markdown: string) {
  const { lastInsertRowid } = execute(
    db,
    `INSERT INTO documents (building_id, content_hash, markdown, fetched_at)
     VALUES (1, 'new', :markdown, 'now')`,
    { markdown },
  );
  db.exec(`UPDATE buildings SET current_document_id = ${lastInsertRowid} WHERE id = 1`);
}
