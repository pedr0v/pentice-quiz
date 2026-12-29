import { expect, test, vi } from "vitest";
import { JOB_HANDLERS, type JobHandlers } from "../../src/jobs/handlers.ts";
import { enqueue, listJobs, PermanentJobError } from "../../src/jobs/queue.ts";
import { runNextJob, startWorker } from "../../src/jobs/worker.ts";
import { testApp } from "../support/test-app.ts";

/** One queued generation job with a handler that the test controls. */
function setup(run: JobHandlers["carry_over_questions"]["run"]) {
  const app = testApp();
  const { deps } = app;
  const handlers: JobHandlers = {
    ...JOB_HANDLERS,
    carry_over_questions: { run },
    expire_attempts: { run: () => {}, repeatMs: () => 60_000 },
  };
  const add = (documentId: number) =>
    enqueue(deps.db, deps.now(), {
      kind: "carry_over_questions",
      payload: { documentId },
      dedupeKey: `document:${documentId}`,
    });
  add(1);
  const jobs = () => listJobs(deps.db);
  return { ...app, handlers, add, jobs, runNext: () => runNextJob(deps, handlers) };
}

test("the handler receives the payload, and the job succeeds", async () => {
  const run = vi.fn<JobHandlers["carry_over_questions"]["run"]>();
  const { runNext, jobs, deps } = setup(run);
  expect(await runNext()).toBe(true);
  expect(run).toHaveBeenCalledWith(deps, { documentId: 1 });
  expect(jobs()).toMatchObject([{ status: "succeeded", attempts: 1, leaseUntil: null }]);
  expect(await runNext()).toBe(false);
});

test("a job fails after 5 attempts", async () => {
  const run = vi
    .fn<JobHandlers["carry_over_questions"]["run"]>()
    .mockRejectedValue(new Error("No"));
  const { runNext, jobs, wait } = setup(run);
  for (let attempt = 1; attempt <= 4; attempt++) {
    await runNext();
    expect(jobs()).toMatchObject([{ status: "queued", attempts: attempt, lastError: "No" }]);
    expect(await runNext()).toBe(false); // The retry is due later.
    wait(60);
  }
  await runNext();
  expect(jobs()).toMatchObject([{ status: "failed", attempts: 5, lastError: "No" }]);
  wait(600);
  expect(await runNext()).toBe(false);
});

test("a job of an unknown kind fails", async () => {
  const run = vi.fn<JobHandlers["carry_over_questions"]["run"]>();
  const { deps, runNext, jobs } = setup(run);
  // A newer version of the app wrote this row, or an older one.
  deps.db.exec("UPDATE jobs SET kind = 'renamed_kind'");
  await runNext();
  expect(jobs()).toMatchObject([{ status: "failed", lastError: "Unknown job kind: renamed_kind" }]);
});

test("a permanent error fails the job without a retry", async () => {
  const { runNext, jobs } = setup(() => Promise.reject(new PermanentJobError("No key")));
  await runNext();
  expect(jobs()).toMatchObject([{ status: "failed", attempts: 1, lastError: "No key" }]);
});

test.each([[undefined], [null], ["text"], [{ code: 1 }]])(
  "a handler that throws %j does not stop the worker",
  async (value) => {
    const { runNext, jobs } = setup(() => {
      // oxlint-disable-next-line no-throw-literal
      throw value;
    });
    await runNext();
    expect(jobs()).toMatchObject([{ status: "queued", lastError: expect.any(String) }]);
  },
);

test("a job that always stops the process fails after its last attempt", async () => {
  const run = vi.fn<JobHandlers["carry_over_questions"]["run"]>();
  const { runNext, jobs, deps } = setup(run);
  // 5 claims without a result, as after 5 crashes.
  deps.db.exec("UPDATE jobs SET status = 'running', attempts = 5, lease_until = '2026-01-01'");
  await runNext();
  expect(run).not.toHaveBeenCalled();
  expect(jobs()).toMatchObject([
    { status: "failed", lastError: "The process stopped during the last attempt" },
  ]);
});

test("a recurring job continues after its last failed attempt", async () => {
  const { deps, handlers, wait, jobs } = setup(() => {});
  await runNextJob(deps, handlers);
  handlers.expire_attempts.run = () => {
    throw new Error("Locked");
  };
  enqueue(deps.db, deps.now(), { kind: "expire_attempts", payload: {}, dedupeKey: "all" });
  for (let attempt = 1; attempt <= 5; attempt++) {
    await runNextJob(deps, handlers);
    wait(60);
  }
  expect(jobs().slice(0, 2)).toMatchObject([
    { kind: "expire_attempts", status: "queued", attempts: 0 },
    { kind: "expire_attempts", status: "failed", attempts: 5 },
  ]);
});

test("a long job keeps its lease", async () => {
  vi.useFakeTimers();
  try {
    const release = Promise.withResolvers<void>();
    const { runNext, jobs, clock } = setup(() => release.promise);
    const running = runNext();
    const before = jobs()[0]!.leaseUntil!;
    clock.now = new Date(clock.now.getTime() + 20_000);
    vi.advanceTimersByTime(20_000);
    expect(Date.parse(jobs()[0]!.leaseUntil!) - Date.parse(before)).toBe(20_000);
    release.resolve();
    await running;
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("the stop waits for the running job and claims no other job", async () => {
  const release = Promise.withResolvers<void>();
  const run = vi.fn<JobHandlers["carry_over_questions"]["run"]>(() => release.promise);
  const { deps, handlers, add, jobs } = setup(run);
  add(2);
  const worker = startWorker(deps, handlers, 1);
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));

  const stopped = worker.stop(5000);
  release.resolve();
  await stopped;
  expect(jobs()).toMatchObject([{ status: "queued" }, { status: "succeeded" }]);
  expect(run).toHaveBeenCalledTimes(1);
});

test("the stop returns a job to the queue if the job is longer than the limit", async () => {
  const release = Promise.withResolvers<void>();
  const { deps, handlers, jobs } = setup(() => release.promise);
  const worker = startWorker(deps, handlers, 1);
  await vi.waitFor(() => expect(jobs()[0]!.status).toBe("running"));
  await worker.stop(5);
  expect(jobs()).toMatchObject([{ status: "queued", attempts: 0 }]);

  // A late result must not close the job, because the next process runs it again.
  release.resolve();
  await vi.waitFor(() => expect(jobs()[0]!.leaseUntil).toBeNull());
  expect(jobs()).toMatchObject([{ status: "queued" }]);
});

test("the loop continues after a database error", async () => {
  const run = vi.fn<JobHandlers["carry_over_questions"]["run"]>();
  const { deps, handlers, logs } = setup(run);
  let failures = 1;
  const worker = startWorker(
    {
      ...deps,
      now: () => {
        if (failures-- > 0) throw new Error("database is locked");
        return deps.now();
      },
    },
    handlers,
    1,
  );
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  await worker.stop(1000);
  expect(logs[0]).toContain("database is locked");
});
