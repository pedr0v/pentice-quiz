import { describe, expect, test } from "vitest";
import { annexMarkdown } from "../../eval/sets.ts";
import { queryAll } from "../../src/db/database.ts";
import { RateLimitedError } from "../../src/llm/client.ts";
import { fakeClient } from "../support/fake-llm.ts";
import { startSource } from "../support/source-server.ts";
import { testApp } from "../support/test-app.ts";

async function setup() {
  const app = testApp();
  const { slug } = await app.registerAnnex("harbor-lofts");
  return { ...app, slug, token: await app.invite(slug) };
}

test("the full flow: invite, answer, reload, submit, result", async () => {
  const { call, answerAll, token } = await setup();
  expect((await call("GET", "/api/invite", token)).body).toEqual({
    building: { name: "Harbor Lofts" },
    guestRef: "GUEST-1",
    quizLength: 6,
    ready: true,
    oftenMissed: [],
    currentAttempt: null,
    attemptsRemaining: 3,
    ruleChanges: null,
  });

  const created = await call("POST", "/api/attempts", token);
  expect(created.status).toBe(201);
  const attempt = created.body;
  expect(attempt.questions).toHaveLength(6);

  const saved = await call("PUT", `/api/attempts/${attempt.id}/answers/0`, token, {
    optionIds: ["b"],
  });
  expect(saved.body).toEqual({ position: 0, selectedOptionIds: ["b"] });

  // The guest reloads the page.
  const again = await call("POST", "/api/attempts", token);
  expect(again.status).toBe(200);
  const reloaded = await call("GET", `/api/attempts/${attempt.id}`, token);
  expect(reloaded.body).toEqual(again.body);
  expect(reloaded.body).toEqual({
    ...attempt,
    questions: [
      { ...attempt.questions[0], selectedOptionIds: ["b"] },
      ...attempt.questions.slice(1),
    ],
  });

  const early = await call("POST", `/api/attempts/${attempt.id}/submit`, token);
  expect(early.status).toBe(422);
  expect(early.body.error.details).toEqual({ missingPositions: [1, 2, 3, 4, 5] });

  await answerAll(token, attempt, [5]);
  const submitted = await call("POST", `/api/attempts/${attempt.id}/submit`, token);
  expect(submitted.status).toBe(200);
  expect(submitted.body.result).toMatchObject({ percentage: 79.1, passed: true });
  expect(submitted.body.result.questions[5]).toMatchObject({
    outcome: "wrong",
    points: 0,
    weight: expect.closeTo(1.61051),
    quotes: [expect.any(String), ...submitted.body.result.questions[5].quotes.slice(1)],
  });

  const twice = await call("POST", `/api/attempts/${attempt.id}/submit`, token);
  expect(twice).toMatchObject({ status: 200, body: submitted.body });
  const late = await call("PUT", `/api/attempts/${attempt.id}/answers/0`, token, {
    optionIds: ["a"],
  });
  expect(late).toMatchObject({ status: 409, body: { error: { code: "attempt_closed" } } });
});

test("no payload before the submit reveals an answer", async () => {
  const { deps, call, answerAll, token } = await setup();
  const payloads: string[] = [];
  const record = async (method: string, path: string, body?: unknown) => {
    const response = await call(method, path, token, body);
    payloads.push(JSON.stringify(response.body));
    return response.body;
  };
  const attempt = await record("POST", "/api/attempts");
  await answerAll(token, attempt);
  await record("GET", "/api/invite");
  await record("GET", `/api/attempts/${attempt.id}`);
  await record("PUT", `/api/attempts/${attempt.id}/answers/0`, { optionIds: ["a"] });

  const quotes = queryAll<{ quotes: string }>(deps.db, "SELECT quotes FROM questions").flatMap(
    (row) => JSON.parse(row.quotes) as string[],
  );
  for (const payload of payloads) {
    expect(payload).not.toMatch(/correct|quote|risk|weight|points|outcome|result/i);
    for (const quote of quotes) expect(payload).not.toContain(quote);
  }
});

describe("the house rules", () => {
  test.each([
    ["harbor-lofts", "Harbor Lofts — House Rules"],
    ["pine-court", "Pine Court Residences — Guest Guide and Rules"],
  ] as const)(
    "of %s have the title, the introduction and all sections, and nothing more",
    async (building, title) => {
      const { registerAnnex, invite, call } = testApp();
      const { slug } = await registerAnnex(building);
      const { status, body } = await call("GET", "/api/rules", await invite(slug));
      expect(status).toBe(200);
      // The headings and the texts come from the file and not from the parser.
      const [top, ...parts] = annexMarkdown(building).split(/^## /m);
      const intro = top!.split("\n").slice(1).join("\n").trim();
      expect(intro).toMatch(/^(Welcome to Harbor Lofts|Pine Court is a family building)/);
      const sections = parts.map((part) => {
        const [name, ...lines] = part.split("\n");
        return { name, text: lines.join("\n").trim() };
      });
      expect(sections.length).toBeGreaterThan(8);
      expect(body).toStrictEqual({ title, intro, sections });
    },
  );

  test("are the current version of the building of the invite", async () => {
    const { registerAnnex, invite, call, ops, runDueJobs } = testApp();
    const { slug, source } = await registerAnnex("harbor-lofts");
    await registerAnnex("pine-court");
    const token = await invite(slug);
    source.markdown = "# Harbor Lofts\n\n## Pool\n\nThe pool is closed.";
    await ops("POST", `/api/buildings/${slug}/refresh`);
    await runDueJobs();
    expect((await call("GET", "/api/rules", token)).body).toEqual({
      title: "Harbor Lofts",
      intro: "",
      sections: [{ name: "Pool", text: "The pool is closed." }],
    });
  });
});

describe("the invite token", () => {
  test("is necessary for each guest route", async () => {
    const { deps, ops, clock, call, token, slug } = await setup();
    const { body: attempt } = await call("POST", "/api/attempts", token);
    const routes = [
      ["GET", "/api/invite"],
      ["GET", "/api/rules"],
      ["POST", "/api/attempts"],
      ["GET", `/api/attempts/${attempt.id}`],
      ["PUT", `/api/attempts/${attempt.id}/answers/0`],
      ["POST", `/api/attempts/${attempt.id}/submit`],
    ] as const;
    const statuses = async (value: string | null) =>
      Promise.all(routes.map(async ([method, path]) => (await call(method, path, value)).status));
    const all401 = routes.map(() => 401);

    expect(await statuses(null)).toEqual(all401);
    expect(await statuses("unknown")).toEqual(all401);
    // The operations token is not an invite.
    expect(await statuses(deps.config.opsToken!)).toEqual(all401);

    const { body } = await ops("GET", `/api/buildings/${slug}/invites`);
    await ops("POST", `/api/invites/${body.invites[0].id}/revoke`);
    expect(await statuses(token)).toEqual(all401);

    const other = await testAppInvite(ops, slug);
    clock.now = new Date("2026-08-01T00:00:00.000Z");
    expect(await statuses(other)).toEqual(all401);
  });

  test("cannot read the attempt of another booking", async () => {
    const { call, invite, slug, token } = await setup();
    const { body: attempt } = await call("POST", "/api/attempts", token);
    const other = await invite(slug, "GUEST-2");
    const response = await call("GET", `/api/attempts/${attempt.id}`, other);
    expect(response).toMatchObject({ status: 404, body: { error: { code: "unknown_attempt" } } });
  });

  test("two invites for one booking share the attempt", async () => {
    const { call, invite, slug, token } = await setup();
    const { body: attempt } = await call("POST", "/api/attempts", token);
    const resend = await invite(slug, "guest-1"); // The app stores the code in uppercase.
    expect(await call("POST", "/api/attempts", resend)).toMatchObject({
      status: 200,
      body: { id: attempt.id },
    });
  });

  test("does not enter the log or the database", async () => {
    const { deps, call, completeQuiz, logs, token } = await setup();
    await completeQuiz(token);
    await call("GET", `/api/unknown/${token}`, token);
    await call("GET", "/api/invite", `${token}x`);
    expect(logs.length).toBeGreaterThan(5);
    expect(logs.join("\n")).not.toContain(token);
    expect(JSON.stringify(queryAll(deps.db, "SELECT * FROM invites"))).not.toContain(token);
  });
});

async function testAppInvite(ops: ReturnType<typeof testApp>["ops"], slug: string) {
  const { body } = await ops("POST", `/api/buildings/${slug}/invites`, { guestRef: "GUEST-9" });
  return new URL(body.url).hash.slice(1);
}

test("a retake is a new attempt, and the limit is 3", async () => {
  const { call, completeQuiz, token } = await setup();
  const first = await completeQuiz(token, [0]);
  expect(await call("POST", "/api/attempts", token)).toMatchObject({
    status: 409,
    body: { error: { code: "already_submitted", details: { attemptId: first.id } } },
  });
  const second = await completeQuiz(token, [], true);
  expect(second.attemptNumber).toBe(2);
  await completeQuiz(token, [], true);
  expect(await call("POST", "/api/attempts", token, { retake: true })).toMatchObject({
    status: 409,
    body: { error: { code: "attempt_limit_reached" } },
  });
  expect((await call("GET", `/api/attempts/${first.id}`, token)).body).toEqual(first);
});

test("the start screen names the topics that other guests miss most", async () => {
  const { slug, invite, call, completeQuiz, token, deps } = await setup();
  const { questions } = await completeQuiz(token, [2, 4]);
  const other = await invite(slug, "GUEST-2");
  const oftenMissed = async () => (await call("GET", "/api/invite", other)).body.oftenMissed;
  // One guest proves nothing about the other guests.
  expect(await oftenMissed()).toEqual([]);
  deps.config.quiz.missedMinAnswers = 1;
  expect((await oftenMissed()).toSorted()).toEqual(
    [questions[2]!.section, questions[4]!.section].toSorted(),
  );
});

describe("wrong requests", () => {
  test("get one error shape", async () => {
    const { app, call, token } = await setup();
    const { body: attempt } = await call("POST", "/api/attempts", token);
    const single = attempt.questions.find((q: { multiple: boolean }) => !q.multiple).position;
    const answers = `/api/attempts/${attempt.id}/answers`;

    const cases: [string, string, unknown, number, string][] = [
      ["PUT", `${answers}/${single}`, { optionIds: ["a", "b"] }, 422, "single_answer_only"],
      ["PUT", `${answers}/0`, { optionIds: [] }, 400, "invalid_request"],
      ["PUT", `${answers}/0`, { optionIds: ["e"] }, 400, "invalid_request"],
      ["PUT", `${answers}/0`, { optionIds: ["a", "a"] }, 400, "invalid_request"],
      ["PUT", `${answers}/0`, {}, 400, "invalid_request"],
      ["PUT", `${answers}/99`, { optionIds: ["a"] }, 404, "unknown_position"],
      ["PUT", `${answers}/-1`, { optionIds: ["a"] }, 400, "invalid_request"],
      ["GET", `/api/attempts/${crypto.randomUUID()}`, undefined, 404, "unknown_attempt"],
      ["GET", "/api/attempts/not-a-uuid", undefined, 400, "invalid_request"],
      ["POST", "/api/attempts", { building: "other" }, 400, "invalid_request"],
      ["POST", "/api/attempts", { strategy: "random" }, 400, "invalid_request"],
      ["GET", "/api/nothing", undefined, 404, "not_found"],
    ];
    for (const [method, path, body, status, code] of cases) {
      const response = await call(method, path, token, body);
      expect(response, `${method} ${path} ${JSON.stringify(body)}`).toMatchObject({
        status,
        body: { error: { code, message: expect.any(String) } },
      });
    }

    const send = (body: string) =>
      app.request("/api/attempts", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body,
      });
    expect((await send("{")).status).toBe(400);
    expect((await send(`{"x": "${"x".repeat(20_000)}"}`)).status).toBe(413);
  });
});

test("responses have security headers and a request ID, and the health routes answer", async () => {
  const { call } = testApp();
  for (const path of ["/healthz", "/readyz"]) {
    const { status, headers } = await call("GET", path);
    expect(status).toBe(200);
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("x-request-id")).toMatch(/^[\w-]{36}$/);
  }
});

test("readyz reports a database that does not answer", async () => {
  const { deps, call } = testApp();
  deps.db.close();
  expect((await call("GET", "/healthz")).status).toBe(200);
  expect((await call("GET", "/readyz")).status).toBe(503);
});

test("the error text of a provider reaches the operations team, but no guest", async () => {
  const text = "The provider text";
  const app = testApp({ client: fakeClient(() => new RateLimitedError(text, 0)) });
  const source = await startSource("# Oak House\n\n## Pets\n\nNo pets.");
  const { body } = await app.register(source.url);
  const token = await app.invite(body.slug);
  const runs = await app.ops("GET", `/api/buildings/${body.slug}/generations`);
  expect(JSON.stringify(runs.body)).toContain(text);
  expect(app.logs.join()).toContain(text);
  for (const [method, path] of [
    ["GET", "/api/invite"],
    ["POST", "/api/attempts"],
  ] as const) {
    const answer = await app.call(method, path, token);
    expect(answer.status).toBe(method === "GET" ? 200 : 503);
    expect(JSON.stringify(answer.body)).not.toContain(text);
  }
});
