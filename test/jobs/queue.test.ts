import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { openDatabase } from "../../src/db/database.ts";
import {
  claimNextJob,
  describeError,
  enqueue,
  extendLease,
  finishJob,
  listJobs,
  releaseJob,
  retryJob,
} from "../../src/jobs/queue.ts";
import { NOW } from "../support/fixtures.ts";

const LEASE_MS = 60_000;
const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
const generation = (documentId: number) => ({
  kind: "carry_over_questions" as const,
  payload: { documentId },
  dedupeKey: `document:${documentId}`,
});

/** Two connections to one file act as two processes. */
function databaseFile() {
  const folder = mkdtempSync(join(tmpdir(), "quiz-jobs-"));
  onTestFinished(() => rmSync(folder, { recursive: true }));
  return () => openDatabase(join(folder, "quiz.db"));
}

test("the same work is pending only one time, and can be queued again after its end", () => {
  const db = openDatabase(":memory:");
  expect(enqueue(db, NOW, generation(1))).toBe(true);
  expect(enqueue(db, NOW, generation(1))).toBe(false);
  expect(enqueue(db, NOW, generation(2))).toBe(true);

  const job = claimNextJob(db, NOW, LEASE_MS)!;
  expect(enqueue(db, NOW, generation(1))).toBe(false);
  finishJob(db, NOW, job);
  expect(enqueue(db, NOW, generation(1))).toBe(true);
});

test("the oldest due job comes first, and a later job is not due", () => {
  const db = openDatabase(":memory:");
  enqueue(db, NOW, { ...generation(1), runAt: at(60) });
  enqueue(db, NOW, { ...generation(2), runAt: at(-10) });
  enqueue(db, NOW, { ...generation(3), runAt: at(-20) });
  expect(claimNextJob(db, NOW, LEASE_MS)?.payload).toEqual({ documentId: 3 });
  expect(claimNextJob(db, NOW, LEASE_MS)?.payload).toEqual({ documentId: 2 });
  expect(claimNextJob(db, NOW, LEASE_MS)).toBeUndefined();
});

test("a job survives a restart, and its expired lease is claimed again", () => {
  const open = databaseFile();
  const before = open();
  enqueue(before, NOW, generation(1));
  expect(claimNextJob(before, NOW, LEASE_MS)).toMatchObject({ attempts: 1 });
  before.close(); // The process stops without a result.

  const after = open();
  expect(claimNextJob(after, at(59), LEASE_MS)).toBeUndefined();
  expect(claimNextJob(after, at(60), LEASE_MS)).toMatchObject({
    payload: { documentId: 1 },
    attempts: 2,
    status: "running",
  });
  after.close();
});

test("two workers never claim the same job", () => {
  const open = databaseFile();
  const [first, second] = [open(), open()];
  for (let id = 1; id <= 10; id++) enqueue(first, NOW, generation(id));
  const claimed = Array.from({ length: 6 }, () => [
    claimNextJob(first, NOW, LEASE_MS)?.id,
    claimNextJob(second, NOW, LEASE_MS)?.id,
  ])
    .flat()
    .filter((id) => id !== undefined);
  expect(claimed).toHaveLength(10);
  expect(new Set(claimed).size).toBe(10);
  first.close();
  second.close();
});

test("a worker that lost its lease cannot change the job", () => {
  const db = openDatabase(":memory:");
  enqueue(db, NOW, generation(1));
  const slow = claimNextJob(db, NOW, LEASE_MS)!;
  // The clock jumps forward, so the lease ends early.
  const fast = claimNextJob(db, at(3600), LEASE_MS)!;
  const claimed = listJobs(db);

  extendLease(db, at(3600), slow, 10 * LEASE_MS);
  retryJob(db, at(3600), slow, "late");
  releaseJob(db, at(3600), slow);
  finishJob(db, at(3600), slow, { repeatMs: 1000 });
  expect(listJobs(db)).toEqual(claimed);

  finishJob(db, at(3601), fast);
  expect(listJobs(db)).toMatchObject([{ status: "succeeded", attempts: 2 }]);
});

test("a clock that goes back delays a job, and the job is not lost", () => {
  const db = openDatabase(":memory:");
  enqueue(db, at(3600), generation(1));
  expect(claimNextJob(db, NOW, LEASE_MS)).toBeUndefined();
  expect(claimNextJob(db, at(3600), LEASE_MS)).toBeDefined();
});

test("an extended lease protects a long job", () => {
  const db = openDatabase(":memory:");
  enqueue(db, NOW, generation(1));
  const job = claimNextJob(db, NOW, LEASE_MS)!;
  extendLease(db, at(50), job, LEASE_MS);
  expect(claimNextJob(db, at(100), LEASE_MS)).toBeUndefined();
  expect(claimNextJob(db, at(110), LEASE_MS)).toBeDefined();
});

test("the wait grows after each failure", () => {
  const db = openDatabase(":memory:");
  enqueue(db, NOW, generation(1));
  const waits = [30, 120, 480, 1920].map((expected) => {
    const start = new Date(listJobs(db)[0]!.runAt);
    const job = claimNextJob(db, start, LEASE_MS)!;
    retryJob(db, start, job, "The model is down");
    const { runAt, status, lastError } = listJobs(db)[0]!;
    expect({ status, lastError }).toEqual({ status: "queued", lastError: "The model is down" });
    return [expected, (Date.parse(runAt) - start.getTime()) / 1000];
  });
  for (const [expected, actual] of waits) expect(actual).toBe(expected);
});

test("a released job is due immediately, and the claim does not count", () => {
  const db = openDatabase(":memory:");
  enqueue(db, NOW, generation(1));
  releaseJob(db, at(5), claimNextJob(db, NOW, LEASE_MS)!);
  expect(claimNextJob(db, at(5), LEASE_MS)).toMatchObject({ attempts: 1 });
});

test("a recurring job gets its next run, and keeps only its last succeeded row", () => {
  const db = openDatabase(":memory:");
  enqueue(db, NOW, { kind: "expire_attempts", payload: {}, dedupeKey: "all" });
  for (const seconds of [0, 600, 1200]) {
    finishJob(db, at(seconds), claimNextJob(db, at(seconds), LEASE_MS)!, { repeatMs: 600_000 });
  }
  expect(listJobs(db)).toMatchObject([
    { status: "queued", runAt: at(1800).toISOString(), attempts: 0 },
    { status: "succeeded" },
  ]);
});

test("describeError accepts any thrown value", () => {
  expect(describeError(new Error("down"))).toBe("down");
  expect(describeError("down")).toBe("down");
  expect(describeError(undefined)).toBe("undefined");
  expect(describeError({ code: 7 })).toBe("{ code: 7 }");
  expect(describeError(Object.create(null))).toBe("[Object: null prototype] {}");
  expect(describeError("x".repeat(5000))).toHaveLength(2000);
});

test("a late result of a released claim does not close the next claim", () => {
  const db = openDatabase(":memory:");
  enqueue(db, NOW, generation(1));
  const old = claimNextJob(db, NOW, LEASE_MS)!;
  releaseJob(db, at(5), old);
  const next = claimNextJob(db, at(5), LEASE_MS)!;
  expect(next.attempts).toBe(old.attempts);

  finishJob(db, at(6), old);
  expect(listJobs(db)).toMatchObject([{ status: "running" }]);
  finishJob(db, at(7), next);
  expect(listJobs(db)).toMatchObject([{ status: "succeeded" }]);
});
