import type { LangfuseClient } from "@langfuse/client";
import { type AnnexBuilding, annexMarkdown } from "../../eval/sets.ts";
import type { viewAttempt } from "../../src/attempts/attempts.ts";
import { loadConfig } from "../../src/config.ts";
import { openDatabase } from "../../src/db/database.ts";
import type { Dependencies } from "../../src/dependencies.ts";
import { seededRandom } from "../../src/domain/random.ts";
import { createApp } from "../../src/http/app.ts";
import { type JobKind, listJobs } from "../../src/jobs/queue.ts";
import { runNextJob } from "../../src/jobs/worker.ts";
import type { LlmClient } from "../../src/llm/client.ts";
import { correctOptions, wrongOption } from "./fixtures.ts";
import { llmWith } from "./fake-llm.ts";
import { startSource } from "./source-server.ts";

type AttemptView = ReturnType<typeof viewAttempt>;

export const OPS_TOKEN = "test-operations-token";

/** The HTTP app with an in-memory database, a clock that the test controls and a fake LLM. */
export function testApp(
  options: { client?: LlmClient; env?: Record<string, string>; langfuse?: LangfuseClient } = {},
) {
  const clock = { now: new Date("2026-06-01T12:00:00.000Z") };
  const logs: string[] = [];
  const deps: Dependencies = {
    db: openDatabase(":memory:"),
    config: loadConfig({ OPS_TOKEN, ALLOW_PRIVATE_URLS: "true", ...options.env }),
    llm: options.client ? llmWith(options.client) : null,
    langfuse: options.langfuse ?? null,
    now: () => clock.now,
    random: seededRandom("test"),
    log: (entry) => logs.push(JSON.stringify(entry)),
  };
  const app = createApp(deps);

  async function call(method: string, path: string, token?: string | null, body?: unknown) {
    const response = await app.request(path, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // `any` keeps the tests short. Each test checks the shape that it needs.
    const json: any = await response.json();
    return { status: response.status, headers: response.headers, body: json };
  }
  const ops = (method: string, path: string, body?: unknown) => call(method, path, OPS_TOKEN, body);

  /** Registers a source and runs its jobs. */
  async function register(url: string) {
    const response = await ops("POST", "/api/buildings", { url });
    await runDueJobs();
    return response;
  }

  /** Runs the jobs that are due now. A retry is due later, so the test must move the clock. */
  async function runDueJobs() {
    while (await runNextJob(deps));
  }

  /** The jobs of one kind, the newest first. */
  const jobs = (kind: JobKind) => listJobs(deps.db).filter((job) => job.kind === kind);

  function wait(minutes: number) {
    clock.now = new Date(clock.now.getTime() + minutes * 60_000);
  }

  async function registerAnnex(building: AnnexBuilding) {
    const source = await startSource(annexMarkdown(building));
    const { body } = await register(source.url);
    return { source, slug: body.slug as string };
  }

  /** Creates an invite and returns the token from the fragment of the guest URL. */
  async function invite(slug: string, guestRef = "GUEST-1"): Promise<string> {
    const { body } = await ops("POST", `/api/buildings/${slug}/invites`, { guestRef });
    return new URL(body.url).hash.slice(1);
  }

  /** Answers all questions. The positions in `wrong` get a wrong option. */
  async function answerAll(token: string, attempt: AttemptView, wrong: number[] = []) {
    for (const { position } of attempt.questions) {
      const optionIds = wrong.includes(position)
        ? [wrongOption(deps.db, attempt.id, position)]
        : correctOptions(deps.db, attempt.id, position);
      await call("PUT", `/api/attempts/${attempt.id}/answers/${position}`, token, { optionIds });
    }
  }

  /** Runs one complete quiz and returns the submitted attempt. */
  async function completeQuiz(token: string, wrong: number[] = [], retake = false) {
    const { body: attempt } = await call("POST", "/api/attempts", token, { retake });
    await answerAll(token, attempt, wrong);
    const { body } = await call("POST", `/api/attempts/${attempt.id}/submit`, token);
    return body as AttemptView;
  }

  return {
    deps,
    clock,
    logs,
    app,
    call,
    ops,
    register,
    registerAnnex,
    runDueJobs,
    jobs,
    wait,
    invite,
    answerAll,
    completeQuiz,
  };
}
