import { describe, expect, test } from "vitest";
import { annexMarkdown } from "../../eval/sets.ts";
import { registerConfiguredBuildings } from "../../src/buildings/register.ts";
import { queryAll } from "../../src/db/database.ts";
import type { Dependencies } from "../../src/dependencies.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import {
  fakeClient,
  HANG,
  honestClient,
  isVerifierRequest,
  REJECT_ALL,
} from "../support/fake-llm.ts";
import { startServer, startSource } from "../support/source-server.ts";
import { OPS_TOKEN, testApp } from "../support/test-app.ts";

const OAK_RULES = `# Oak House — Rules

## Hours

- Check-in opens at **3:00 PM**.
- Check-out is at **11:00 AM**.
- The gym closes at **9:00 PM**.

## Costs

- A lost key costs **$20**.
- A late check-out costs **$35**.
- Parking costs **$10 per night**.
`;

const question = (section: string, prompt: string, correct: string, quote: string): Candidate => ({
  section,
  prompt,
  options: [correct, "Never", "It is free", "Ask the owner"],
  correct: [0],
  quotes: [quote],
});
const OAK_QUESTIONS = [
  question("Hours", "When does check-in open?", "3:00 PM", "Check-in opens at 3:00 PM"),
  question("Hours", "When is check-out?", "11:00 AM", "Check-out is at 11:00 AM"),
  question("Hours", "When does the gym close?", "9:00 PM", "The gym closes at 9:00 PM"),
  question("Costs", "How much is a lost key?", "$20", "A lost key costs $20"),
  question("Costs", "How much is a late check-out?", "$35", "A late check-out costs $35"),
  question("Costs", "How much is parking?", "$10 per night", "Parking costs $10 per night"),
];

const runs = (app: ReturnType<typeof testApp>) =>
  queryAll(app.deps.db, "SELECT * FROM generation_runs ORDER BY id");

describe("registration", () => {
  test("without an API key, both annex files work with the seed bank", async () => {
    const app = testApp();
    await app.registerAnnex("harbor-lofts");
    await app.registerAnnex("pine-court");
    const { body } = await app.ops("GET", "/api/buildings");
    expect(body.buildings).toMatchObject([
      { slug: "harbor-lofts", name: "Harbor Lofts", ready: true, activeQuestions: 19 },
      { slug: "pine-court-residences", name: "Pine Court Residences", ready: true },
    ]);
    expect(runs(app)).toMatchObject([
      { status: "failed", error: "No LLM API key is set", used_seed: 1 },
      { status: "failed", used_seed: 1 },
    ]);
  });

  test("an unknown document works with the LLM alone", async () => {
    const app = testApp({ client: honestClient(OAK_QUESTIONS) });
    const source = await startSource(OAK_RULES);
    const { status, body } = await app.register(source.url);
    expect(status).toBe(201);
    expect(body.slug).toBe("oak-house");
    expect(runs(app)).toMatchObject([
      {
        status: "completed",
        generator_model: "test:model-a",
        verifier_model: "test:model-b",
        candidates: 6,
        accepted: 6,
        rejected: 0,
        used_seed: 0,
        error: null,
      },
    ]);
    const attempt = await app.completeQuiz(await app.invite("oak-house"));
    expect(attempt.questions).toHaveLength(6);
  });

  test("the guest sees the introduction of a table with the row", async () => {
    const costs = [5, 6, 7, 8, 9];
    const rows = costs.map((cost) => `| Thing number ${cost} | $${cost} |`);
    const document = [
      "# Oak House",
      "## Balcony",
      "These items are not allowed on the balcony:",
      "| Item | Fine |",
      "|---|---|",
      ...rows,
    ].join("\n");
    const questions = costs.map((cost) =>
      question(
        "Balcony",
        `What is the fine for thing ${cost}?`,
        `$${cost}`,
        `Thing number ${cost}`,
      ),
    );
    const app = testApp({ client: honestClient(questions) });
    await app.register((await startSource(document)).url);
    const attempt = await app.completeQuiz(await app.invite("oak-house"), [0]);
    const result = JSON.stringify(attempt);
    for (const row of rows) {
      expect(result).toContain(`not allowed on the balcony: | Item | Fine | ${row}`);
    }
  });

  test("an unknown document without questions gives 503 with Retry-After", async () => {
    const app = testApp();
    const source = await startSource(OAK_RULES);
    await app.register(source.url);
    const response = await app.call("POST", "/api/attempts", await app.invite("oak-house"));
    expect(response).toMatchObject({ status: 503, body: { error: { code: "quiz_not_ready" } } });
    expect(response.headers.get("retry-after")).toBe("30");
  });

  test("a second registration of the same URL is a refresh", async () => {
    const app = testApp();
    const { source } = await app.registerAnnex("harbor-lofts");
    expect((await app.register(source.url)).status).toBe(200);
    expect((await app.ops("GET", "/api/buildings")).body.buildings).toHaveLength(1);
  });

  test("a long title gives a slug that the routes accept", async () => {
    const app = testApp();
    for (const [index, title] of [
      `${"Very long ".repeat(18)}house`,
      `${"Very long ".repeat(18)}house`,
    ].entries()) {
      const source = await startSource(OAK_RULES.replace("Oak House", title));
      const { body } = await app.register(source.url);
      expect(body.slug.length).toBeLessThanOrEqual(100);
      expect(body.slug).toMatch(index === 0 ? /[a-z]$/ : /[a-z]-2$/);
      expect((await app.ops("GET", `/api/buildings/${body.slug}/questions`)).status).toBe(200);
    }
  });

  test("the log holds the source URL without its query and its password", async () => {
    const app = testApp();
    app.deps.config.houseRulesUrls = ["http://me:secret-password@127.0.0.1:1/r.md?key=secret-key"];
    await registerConfiguredBuildings(app.deps);
    expect(app.logs.join()).toContain("http://127.0.0.1:1/r.md");
    expect(app.logs.join()).not.toContain("secret");
  });

  test("a job tries a configured URL again after a failed download at boot", async () => {
    const app = testApp();
    const source = await startSource(annexMarkdown("harbor-lofts"));
    source.status = 503;
    app.deps.config.houseRulesUrls = [source.url];
    await registerConfiguredBuildings(app.deps);
    await registerConfiguredBuildings(app.deps); // A second boot adds no second job.
    expect(app.jobs("register_building")).toMatchObject([{ status: "queued", attempts: 0 }]);
    await app.runDueJobs();
    const lastError = "The source answered with status 503.";
    expect(app.jobs("register_building")).toMatchObject([
      { status: "queued", attempts: 1, lastError },
    ]);

    source.status = 200;
    await app.runDueJobs(); // The wait of 30 seconds is not over.
    expect((await app.ops("GET", "/api/buildings")).body.buildings).toEqual([]);
    app.wait(1);
    await app.runDueJobs();
    const { body } = await app.ops("GET", "/api/buildings");
    expect(body.buildings).toMatchObject([{ slug: "harbor-lofts", ready: true }]);
    expect(app.jobs("register_building")).toMatchObject([{ status: "succeeded", attempts: 2 }]);

    // The recurring refresh of a known building already tries again.
    source.status = 503;
    await registerConfiguredBuildings(app.deps);
    expect(app.jobs("register_building")).toHaveLength(1);
  });

  test("a source that is not Markdown gives 422 and no building", async () => {
    const app = testApp();
    const html = await startServer((_, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<html><body>Rules</body></html>");
    });
    const text = await startSource("Only text, no heading.");
    for (const url of [html, text.url]) {
      const response = await app.ops("POST", "/api/buildings", { url });
      expect(response).toMatchObject({ status: 422, body: { error: { code: "source_rejected" } } });
    }
    expect((await app.ops("GET", "/api/buildings")).body.buildings).toEqual([]);
  });
});

describe("LLM failures", () => {
  test("a timeout on each model leads to the seed bank", async () => {
    const client = fakeClient(() => HANG);
    const app = testApp({ client });
    const { slug } = await app.registerAnnex("pine-court");
    expect(client.requests.map(({ model }) => model).slice(0, 2)).toEqual([
      "test:model-a",
      "test:model-b",
    ]);
    expect(runs(app)).toMatchObject([
      { status: "failed", used_seed: 1, error: expect.stringContaining("Timeout after 20 ms") },
    ]);
    const attempt = await app.completeQuiz(await app.invite(slug));
    expect(attempt.status).toBe("submitted");
  });

  test("malformed output leads to the seed bank", async () => {
    const app = testApp({ client: fakeClient(() => '{"questions": [{"prompt": 1}]}') });
    const { slug } = await app.registerAnnex("harbor-lofts");
    expect(runs(app)).toMatchObject([{ status: "failed", accepted: 0, used_seed: 1 }]);
    const { status } = await app.call("POST", "/api/attempts", await app.invite(slug));
    expect(status).toBe(201);
  });

  test("each rejection is stored with its gate, reason and candidate", async () => {
    const client = fakeClient((request) =>
      isVerifierRequest(request)
        ? REJECT_ALL
        : JSON.stringify({ questions: [OAK_QUESTIONS[0], { ...OAK_QUESTIONS[1], quotes: ["?"] }] }),
    );
    const app = testApp({ client });
    const source = await startSource(OAK_RULES);
    await app.register(source.url);
    const rejections = queryAll<{ candidate: string }>(
      app.deps.db,
      "SELECT gate, reason, candidate FROM generation_rejections ORDER BY id",
    );
    expect(rejections).toMatchObject([
      { gate: "verifier", reason: "The section supports no option" },
      { gate: "grounding", reason: expect.stringContaining("too short") },
    ]);
    expect(JSON.parse(rejections[0]!.candidate)).toEqual(OAK_QUESTIONS[0]);
  });
});

describe("a changed document", () => {
  test("an attempt in progress has no score if the rule of each question changed", async () => {
    const app = testApp();
    const { source, slug } = await app.registerAnnex("harbor-lofts");
    const token = await app.invite(slug);
    const { body: before } = await app.call("POST", "/api/attempts", token);

    source.markdown = OAK_RULES;
    const refreshed = await app.ops("POST", `/api/buildings/${slug}/refresh`);
    await app.runDueJobs();
    expect(refreshed.body).toMatchObject({ slug, name: "Harbor Lofts", ready: false });

    // The guest reads the new rules now, so no question of the old version has a fair answer.
    const { body: after } = await app.call("GET", `/api/attempts/${before.id}`, token);
    expect(after.questions).toEqual(
      before.questions.map((asked: object) => ({ ...asked, isVoid: true })),
    );
    await app.answerAll(token, before);
    const submitted = await app.call("POST", `/api/attempts/${before.id}/submit`, token);
    expect(submitted).toMatchObject({ status: 409, body: { error: { code: "attempt_void" } } });
    // The attempt uses up no try. Each guest needs questions for the new version.
    expect((await app.call("GET", "/api/invite", token)).body).toMatchObject({
      currentAttempt: null,
      attemptsRemaining: 3,
    });
    const other = await app.call("POST", "/api/attempts", await app.invite(slug, "GUEST-2"));
    expect(other.status).toBe(503);
  });

  test("the app keeps the stored document if the source fails", async () => {
    const app = testApp();
    const { source, slug } = await app.registerAnnex("harbor-lofts");
    source.status = 500;
    const response = await app.ops("POST", `/api/buildings/${slug}/refresh`);
    expect(response).toMatchObject({
      status: 502,
      body: { error: { code: "source_unavailable" } },
    });
    const { status } = await app.call("POST", "/api/attempts", await app.invite(slug));
    expect(status).toBe(201);
    expect(queryAll(app.deps.db, "SELECT markdown FROM documents")).toEqual([
      { markdown: annexMarkdown("harbor-lofts") },
    ]);
  });
});

describe("a building whose file moves", () => {
  const setup = async () => {
    const app = testApp();
    const { source, slug } = await app.registerAnnex("harbor-lofts");
    const move = (url: string, building = slug) =>
      app.ops("PUT", `/api/buildings/${building}/source`, { url });
    const buildings = async () => (await app.ops("GET", "/api/buildings")).body.buildings;
    return { ...app, source, slug, move, buildings };
  };

  const formerUrls = ({ deps }: { deps: Dependencies }) =>
    queryAll<{ url: string }>(
      deps.db,
      "SELECT source_url AS url FROM former_source_urls WHERE is_released = 0",
    )
      .map(({ url }) => url)
      .toSorted();

  test("keeps its ID, its invites and its statistics at the new URL", async () => {
    const app = await setup();
    const token = await app.invite(app.slug);
    await app.completeQuiz(token, [0]);
    const missed = () => app.ops("GET", `/api/buildings/${app.slug}/missed-questions`);
    const before = (await missed()).body;

    const next = await startSource(annexMarkdown("harbor-lofts"));
    const { status, body } = await app.move(next.url);
    expect(status).toBe(200);
    expect(body).toMatchObject({ slug: app.slug, sourceUrl: next.url, activeQuestions: 19 });
    expect(await app.buildings()).toHaveLength(1);
    expect((await missed()).body).toEqual(before);
    expect((await app.call("GET", "/api/invite", token)).status).toBe(200);
    // The same text makes no new version.
    expect(queryAll(app.deps.db, "SELECT id FROM documents")).toHaveLength(1);

    // The recurring job reads the new URL.
    app.source.status = 404;
    app.wait(61);
    await app.runDueJobs();
    expect(app.jobs("refresh_document")).toMatchObject([
      { status: "queued", lastError: null },
      { status: "succeeded", lastError: null },
    ]);
  });

  test("gets a new document version if the text changed", async () => {
    const app = await setup();
    const next = await startSource(`${annexMarkdown("harbor-lofts")}\n- Keep calm.\n`);
    await app.move(next.url);
    expect(queryAll(app.deps.db, "SELECT building_id FROM documents")).toEqual([
      { building_id: 1 },
      { building_id: 1 },
    ]);
    expect(app.jobs("carry_over_questions")).toHaveLength(1);
  });

  test("keeps the old URL if the new one does not work or has another building", async () => {
    const app = await setup();
    const { source: pine } = await app.registerAnnex("pine-court");
    const broken = await startSource("No heading.");
    expect(await app.move(pine.url)).toMatchObject({
      status: 409,
      body: { error: { code: "source_in_use" } },
    });
    expect((await app.move(broken.url)).status).toBe(422);
    broken.status = 404;
    expect((await app.move(broken.url)).status).toBe(502);
    expect((await app.move("ftp://example.com/r.md")).status).toBe(400);
    expect((await app.move(broken.url, "no-building")).status).toBe(404);
    const path = `/api/buildings/${app.slug}/source`;
    expect((await app.call("PUT", path, null, { url: broken.url })).status).toBe(401);
    expect((await app.buildings())[0].sourceUrl).toBe(app.source.url);
  });

  test("has no private address in production", async () => {
    const app = await setup();
    app.deps.config.source.allowPrivateUrls = false;
    expect((await app.move("https://127.0.0.1/r.md")).status).toBe(422);
  });

  test("gets no second building from a refresh that started before the move", async () => {
    const app = await setup();
    const next = await startSource(annexMarkdown("harbor-lofts"));
    const request = Promise.withResolvers<() => void>();
    const slow = await startServer((_, response) => {
      request.resolve(() => {
        response.writeHead(200, { "content-type": "text/markdown" });
        response.end(annexMarkdown("harbor-lofts"));
      });
    });
    app.deps.db.exec(`UPDATE buildings SET source_url = '${slow}'`);
    const refresh = app.ops("POST", `/api/buildings/${app.slug}/refresh`);
    const answer = await request.promise;
    await app.move(next.url);
    answer();
    expect((await refresh).body.sourceUrl).toBe(next.url);
    expect(await app.buildings()).toHaveLength(1);
  });

  test("gets no second building from a boot that still has the old URL", async () => {
    const app = await setup();
    const next = await startSource(annexMarkdown("harbor-lofts"));
    await app.move(next.url);
    app.source.status = 404; // The boot does not read the old URL.
    app.deps.config.houseRulesUrls = [app.source.url];
    await registerConfiguredBuildings(app.deps);
    expect(app.jobs("register_building")).toEqual([]);
    const { status, body } = await app.ops("POST", "/api/buildings", { url: app.source.url });
    expect({ status, body }).toMatchObject({
      status: 200,
      body: { slug: app.slug, sourceUrl: next.url },
    });
    expect(await app.buildings()).toHaveLength(1);
  });

  test("gets no second building from a registration that started before the move", async () => {
    const app = await setup();
    const next = await startSource(annexMarkdown("harbor-lofts"));
    const request = Promise.withResolvers<() => void>();
    const slow = await startServer((_, response) => {
      request.resolve(() => {
        response.writeHead(200, { "content-type": "text/markdown" });
        response.end(annexMarkdown("harbor-lofts"));
      });
    });
    app.deps.db.exec(`UPDATE buildings SET source_url = '${slow}'`);
    const registration = app.ops("POST", "/api/buildings", { url: slow });
    const answer = await request.promise;
    await app.move(next.url);
    answer();
    expect(await registration).toMatchObject({ status: 200, body: { sourceUrl: next.url } });
    expect(await app.buildings()).toHaveLength(1);
  });

  test("can move back to its old URL, and no other building can use a former URL", async () => {
    const app = await setup();
    const { slug: pine } = await app.registerAnnex("pine-court");
    const next = await startSource(annexMarkdown("harbor-lofts"));
    await app.move(next.url);
    expect(await app.move(app.source.url, pine)).toMatchObject({
      status: 409,
      body: { error: { code: "source_in_use" } },
    });
    expect((await app.move(app.source.url)).body.sourceUrl).toBe(app.source.url);
    expect(await app.buildings()).toHaveLength(2);
  });

  test("releases a URL that it had by mistake", async () => {
    const app = await setup();
    const pine = await startSource(annexMarkdown("pine-court"));
    await app.move(pine.url);
    await app.move(app.source.url);
    expect(formerUrls(app)).toEqual([]);
    const { status, body } = await app.ops("POST", "/api/buildings", { url: pine.url });
    expect({ status, body }).toMatchObject({
      status: 201,
      body: { slug: "pine-court-residences", sourceUrl: pine.url },
    });
  });

  test("remembers each URL of a chain of moves, also after a move back", async () => {
    const app = await setup();
    const [b, c] = [await startSource(app.source.markdown), await startSource(app.source.markdown)];
    await app.move(b.url);
    await app.move(c.url);
    expect(formerUrls(app)).toEqual([app.source.url, b.url].toSorted());

    const other = await setup();
    await other.move(b.url);
    await other.move(other.source.url);
    expect((await other.move(c.url)).status).toBe(200);
    expect(formerUrls(other)).toEqual([other.source.url]);
  });

  describe("and a restart", () => {
    type Moved = Awaited<ReturnType<typeof setup>>;
    /** Boots the app with these values of HOUSE_RULES_URLS, and returns each building. */
    const boot = async ({ deps, buildings }: Moved, ...urls: string[]) => {
      deps.config.houseRulesUrls = urls;
      await registerConfiguredBuildings(deps);
      const views: { slug: string; sourceUrl: string }[] = await buildings();
      return views.map(({ slug, sourceUrl }) => [slug, sourceUrl]);
    };
    const newUrl = async () => (await startSource(annexMarkdown("harbor-lofts"))).url;

    test("makes no second building at each point of A to B to A", async () => {
      const app = await setup();
      const [a, b] = [app.source.url, await newUrl()];
      expect(await boot(app, a)).toEqual([[app.slug, a]]);
      await app.move(b);
      expect(await boot(app, a)).toEqual([[app.slug, b]]);
      expect(await boot(app, b)).toEqual([[app.slug, b]]);
      await app.move(a);
      expect(await boot(app, b)).toEqual([[app.slug, a]]);
      expect(await boot(app, a)).toEqual([[app.slug, a]]);
      // The next move is a normal one, so no other building can use the URL that it leaves.
      await app.move(b);
      expect(await boot(app, a)).toEqual([[app.slug, b]]);
      expect(formerUrls(app)).toEqual([a]);
    });

    test("makes no second building after A to B to C to A", async () => {
      const app = await setup();
      const [a, b, c] = [app.source.url, await newUrl(), await newUrl()];
      const known = [a];
      for (const url of [b, c, a]) {
        await app.move(url);
        known.push(url);
        for (const configured of known) {
          expect(await boot(app, configured)).toEqual([[app.slug, url]]);
        }
      }
    });

    test("gives a URL that the building had by mistake to its own building", async () => {
      const app = await setup();
      const a = app.source.url;
      const { url: b } = await startSource(annexMarkdown("pine-court"));
      const pine = "pine-court-residences";
      await app.move(b);
      await app.move(a);
      const both = [
        [app.slug, a],
        [pine, b],
      ];
      expect(await boot(app, b, a)).toEqual(both);
      // The URL now identifies the other building, also if the variable has no other URL.
      expect(await boot(app, b)).toEqual(both);
      const other = await newUrl();
      await app.move(other, pine);
      await app.move(b, pine);
      expect(await boot(app, other)).toEqual(both);
    });

    test("gives a URL that the building had by mistake to a building that moves there", async () => {
      const app = await setup();
      const { slug: pine } = await app.registerAnnex("pine-court");
      const [a, { url: b }] = [app.source.url, await startSource(annexMarkdown("pine-court"))];
      await app.move(b);
      await app.move(a);
      expect((await app.move(b, pine)).status).toBe(200);
      expect(await boot(app, b)).toEqual([
        [app.slug, a],
        [pine, b],
      ]);
    });
  });

  test("accepts its own URL again", async () => {
    const app = await setup();
    expect(await app.move(app.source.url)).toMatchObject({
      status: 200,
      body: { slug: app.slug, sourceUrl: app.source.url },
    });
    expect(queryAll(app.deps.db, "SELECT * FROM former_source_urls")).toEqual([]);
  });
});

test("a document above a limit gives 422, and the stored document stays in use", async () => {
  const app = testApp();
  const { source, slug } = await app.registerAnnex("harbor-lofts");
  const stored = queryAll(app.deps.db, "SELECT current_document_id FROM buildings");
  const problems = {
    ["## Bikes\n\n- No bikes\n".repeat(101)]: "The document has more than 100 sections.",
    [`## ${"Bikes".repeat(41)}\n\nNo bikes`]: "has a heading with more than 200 characters.",
    [`## Bikes\n\n${"- No bikes\n".repeat(501)}`]: "has more than 500 rules.",
    [`## Bikes\n\nNo ${"bikes ".repeat(400)}`]: "has a rule with more than 2000 characters.",
  };
  const { markdown } = source;
  for (const [text, message] of Object.entries(problems)) {
    source.markdown = `${markdown}\n\n${text}`;
    expect(await app.ops("POST", `/api/buildings/${slug}/refresh`)).toMatchObject({
      status: 422,
      body: { error: { code: "source_rejected", message: expect.stringContaining(message) } },
    });
  }
  source.markdown = `# ${"Oak House ".repeat(21)}\n\n## Bikes\n\nNo bikes.`;
  expect(await app.ops("POST", `/api/buildings/${slug}/refresh`)).toMatchObject({
    status: 422,
    body: { error: { message: "The document has a title with more than 200 characters." } },
  });
  expect(queryAll(app.deps.db, "SELECT current_document_id FROM buildings")).toEqual(stored);
  const { status } = await app.call("POST", "/api/attempts", await app.invite(slug));
  expect(status).toBe(201);
});

describe("invites", () => {
  test("operations creates, lists and revokes an invite", async () => {
    const app = testApp({ env: { PUBLIC_BASE_URL: "https://quiz.example.com/" } });
    const { slug } = await app.registerAnnex("harbor-lofts");
    const { status, body } = await app.ops("POST", `/api/buildings/${slug}/invites`, {
      guestRef: "bk-1001",
    });
    expect(status).toBe(201);
    expect(body).toEqual({
      id: 1,
      guestRef: "BK-1001",
      expiresAt: "2026-07-01T12:00:00.000Z", // 30 days
      url: expect.stringMatching(/^https:\/\/quiz\.example\.com\/q#[\w-]{22}$/),
      booking: {
        guestRef: "BK-1001",
        arrivalDate: null,
        departureDate: null,
        hasCar: "unknown",
        hasPet: "unknown",
        hasChildren: "unknown",
      },
    });

    const list = await app.ops("GET", `/api/buildings/${slug}/invites`);
    expect(list.body.invites).toMatchObject([{ guestRef: "BK-1001", state: "not_started" }]);
    expect(JSON.stringify(list.body)).not.toContain(new URL(body.url).hash.slice(1));

    expect((await app.ops("POST", "/api/invites/1/revoke")).status).toBe(200);
    const after = await app.ops("GET", `/api/buildings/${slug}/invites`);
    expect(after.body.invites).toMatchObject([{ state: "revoked" }]);
  });

  test("a wrong request gives an error", async () => {
    const app = testApp();
    const { slug } = await app.registerAnnex("harbor-lofts");
    const path = `/api/buildings/${slug}/invites`;
    for (const guestRef of ["ab", "a b c", "x".repeat(65), "rés-1", "../etc", undefined]) {
      expect((await app.ops("POST", path, { guestRef })).status).toBe(400);
    }
    const past = { guestRef: "BK-1", expiresAt: "2026-01-01T00:00:00Z" };
    expect((await app.ops("POST", path, past)).status).toBe(400);
    expect((await app.ops("POST", "/api/buildings/no/invites", { guestRef: "BK-1" })).body).toEqual(
      { error: { code: "unknown_building", message: "This building does not exist." } },
    );
    expect((await app.ops("POST", "/api/invites/99/revoke")).status).toBe(404);
  });
});

describe("the operations token", () => {
  test("is necessary", async () => {
    const { call } = testApp();
    for (const token of [null, "wrong", `${OPS_TOKEN}x`]) {
      const response = await call("GET", "/api/buildings", token);
      expect(response).toMatchObject({
        status: 401,
        body: { error: { code: "invalid_ops_token" } },
      });
    }
  });

  test("the routes are off if no token is configured", async () => {
    const { call } = testApp({ env: { OPS_TOKEN: "" } });
    for (const token of [null, "", "undefined"]) {
      const response = await call("GET", "/api/buildings", token);
      expect(response).toMatchObject({
        status: 503,
        body: { error: { code: "ops_token_not_configured" } },
      });
    }
  });
});
