import { expect, test } from "vitest";
import type { LlmRequest } from "../../src/llm/client.ts";
import { fakeClient, type FakeReply, lastMessage } from "../support/fake-llm.ts";
import { replaced, ruleUpdatesApp, sideText } from "../support/rule-updates.ts";

const PRICE = "$18 per night";
const QUIET = "**10:00 PM to 8:00 AM** every day";

const isAudienceRequest = ({ messages }: LlmRequest) =>
  messages[0]!.content.startsWith("You sort the house rules");

/** Labels a rule with the word "spot" as `car`, and each other rule as `everyone`. */
function readRules(request: LlmRequest): string {
  const lines = [...lastMessage(request).matchAll(/^(\d+): heading .*, text (".*")$/gm)];
  const audiences = lines.map(([, rule, text]) => ({
    rule: Number(rule),
    audience: /\bspot\b/.test(JSON.parse(text!) as string) ? "car" : "everyone",
  }));
  return JSON.stringify({ audiences });
}

/** The app with a model that answers only the audience requests. The seed bank gives the quiz. */
async function setup(
  answer: (request: LlmRequest) => FakeReply = readRules,
  env?: Record<string, string>,
) {
  const client = fakeClient((request) =>
    isAudienceRequest(request) ? answer(request) : new Error("This test has no generator."),
  );
  const app = await ruleUpdatesApp("harbor-lofts", env, client);
  const audienceRequests = () => client.requests.filter(isAudienceRequest);
  const jobs = () => app.jobs("suggest_audiences").map(({ status }) => status);
  /** Each rule of the review list with its suggestion. */
  const suggestions = async () =>
    (await app.updates()).review
      .flatMap(({ before, now }) => [before, now])
      .filter((rule) => rule !== null)
      .map((rule) => [sideText(rule), rule.suggestion, rule.audience]);
  const newPrice = replaced(app.original, PRICE, "$22 per night");
  return { ...app, audienceRequests, jobs, suggestions, newPrice };
}

test("a new version with a booking gives one job, and the desk shows the suggestions", async () => {
  const app = await setup();
  await app.book("CAR", { hasCar: "yes" });
  await app.publish(app.newPrice);
  expect(app.jobs()).toEqual(["queued"]);

  await app.runDueJobs();
  expect(app.jobs()).toEqual(["succeeded"]);
  expect(app.audienceRequests()).toHaveLength(1);
  expect(await app.suggestions()).toEqual([
    [expect.stringContaining("$18"), "car", null],
    [expect.stringContaining("$22"), "car", null],
  ]);
  // A suggestion decides nothing: no guest has a preview.
  expect(await app.pending()).toEqual([]);
});

test("a version without a booking that gets the change makes no job and no call", async () => {
  const app = await setup();
  await app.publish(app.newPrice);
  await app.runDueJobs();
  expect(app.jobs()).toEqual([]);
  expect(app.audienceRequests()).toHaveLength(0);
});

test("without an API key there is no job", async () => {
  const app = await ruleUpdatesApp();
  await app.book("CAR", { hasCar: "yes" });
  await app.publish(replaced(app.original, PRICE, "$22 per night"));
  expect(app.jobs("suggest_audiences")).toEqual([]);
});

test("the job does not read a rule that a person decided", async () => {
  const app = await setup();
  await app.book("CAR", { hasCar: "yes" });
  await app.publishReviewed(app.newPrice);
  await app.runDueJobs();
  expect(app.jobs()).toEqual(["succeeded"]);
  expect(app.audienceRequests()).toHaveLength(0);
  expect(await app.pending()).toEqual(["CAR"]);
});

test("one job reads 200 rules at most, and more rules give no retry", async () => {
  const app = await setup();
  await app.book("CAR", { hasCar: "yes" });
  const added = Array.from({ length: 210 }, (_, index) => `- Spot ${index} is for guests.\n`);
  await app.publish(`${app.original}\n${added.join("")}`);
  await app.runDueJobs();
  expect(app.jobs()).toEqual(["succeeded"]);
  const counts = app
    .audienceRequests()
    .map((request) => lastMessage(request).match(/^\d+: heading/gm)!.length);
  expect(counts).toEqual([40, 40, 40, 40, 40]);
  expect((await app.suggestions()).filter(([, suggestion]) => suggestion === null)).toHaveLength(
    10,
  );
});

test("a rule that no call read because of the call limit gives no retry", async () => {
  let failed = 0;
  const app = await setup(
    (request) => {
      // Each batch needs 3 calls: an invalid answer, an invalid repair, and the next model.
      failed += 1;
      return failed % 3 === 0 ? readRules(request) : "Malformed";
    },
    { LLM_MAX_CALLS_PER_RUN: "10" },
  );
  await app.book("CAR", { hasCar: "yes" });
  const added = Array.from({ length: 200 }, (_, index) => `- Spot ${index} is for guests.\n`);
  await app.publish(`${app.original}\n${added.join("")}`);
  await app.runDueJobs();
  expect(app.audienceRequests()).toHaveLength(12);
  expect(app.jobs()).toEqual(["succeeded"]);
  expect((await app.suggestions()).filter(([, suggestion]) => suggestion === null)).toHaveLength(
    40,
  );
});

test("a building gets 6 jobs at most in a day, also if its rules change each hour", async () => {
  const app = await setup();
  await app.book("CAR", { hasCar: "yes", departureDate: "2026-06-20" });
  for (let hour = 1; hour <= 9; hour++) {
    await app.publish(replaced(app.original, PRICE, `$${20 + hour} per night`));
    await app.runDueJobs();
    app.wait(50);
  }
  expect(app.jobs()).toHaveLength(6);
  app.wait(24 * 60);
  await app.publish(replaced(app.original, PRICE, "$50 per night"));
  expect(app.jobs()).toHaveLength(7);
});

test("the limit of one building does not stop the job of another one", async () => {
  const app = await setup();
  await app.book("CAR", { hasCar: "yes" });
  for (let version = 1; version <= 7; version++) {
    await app.publish(replaced(app.original, PRICE, `$${20 + version} per night`));
    await app.runDueJobs();
  }
  const { slug, source } = await app.registerAnnex("pine-court");
  await app.ops("POST", `/api/buildings/${slug}/invites`, { guestRef: "PINE" });
  source.markdown = replaced(source.markdown, "$12 per night", "$15 per night");
  await app.ops("POST", `/api/buildings/${slug}/refresh`);
  expect(app.jobs()).toHaveLength(7);
});

test("the same rule text in a later version makes no second call", async () => {
  const app = await setup();
  await app.book("CAR", { hasCar: "yes" });
  await app.publish(app.newPrice);
  await app.runDueJobs();
  expect(app.audienceRequests()).toHaveLength(1);

  // The second version keeps the new price and changes the quiet hours.
  await app.publish(replaced(app.newPrice, QUIET, "**9:00 PM to 8:00 AM** every day"));
  await app.runDueJobs();
  expect(app.jobs()).toEqual(["succeeded", "succeeded"]);
  const [, second] = app.audienceRequests();
  expect(lastMessage(second!)).toContain("9:00 PM");
  expect(lastMessage(second!)).toContain("10:00 PM");
  expect(lastMessage(second!)).not.toContain("$22");
});

test("a model failure leaves the review list complete, and the job waits for its retry", async () => {
  const app = await setup(() => new Error("The provider is down."));
  await app.book("CAR", { hasCar: "yes" });
  await app.publish(app.newPrice);
  await app.runDueJobs();
  expect(app.jobs()).toEqual(["queued"]);
  expect(await app.suggestions()).toEqual([
    [expect.stringContaining("$18"), null, null],
    [expect.stringContaining("$22"), null, null],
  ]);
  // A person decides without a suggestion, and the update is ready.
  await app.decideAll();
  expect(await app.pending()).toEqual(["CAR"]);
});

test("the hourly refresh adds no second job for a version in a day, and a person can", async () => {
  const app = await setup(() => new Error("The provider is down."));
  await app.book("CAR", { hasCar: "yes" });
  await app.publish(app.newPrice);
  const publishedAt = app.clock.now.getTime();
  // The waits between the five attempts are 30 s, 2 min, 8 min and 32 min.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await app.runDueJobs();
    app.wait(35);
  }
  expect(app.jobs()).toEqual(["failed"]);
  // The next hourly refresh finds the failed job of this version.
  app.wait(30);
  await app.runDueJobs();
  // The hourly refresh read the same version two times or more in this time.
  const { buildings } = (await app.ops("GET", "/api/buildings")).body;
  const hoursAfterPublish = (Date.parse(buildings[0].lastCheckedAt) - publishedAt) / 3_600_000;
  expect(hoursAfterPublish).toBeGreaterThan(3);
  expect(app.jobs()).toEqual(["failed"]);

  expect((await app.ops("POST", `${app.path}/refresh`)).status).toBe(200);
  expect(app.jobs()).toEqual(["queued", "failed"]);
});

test("a rule that the model leaves out gives no retry, and it stays without a suggestion", async () => {
  const app = await setup((request) => {
    const { audiences } = JSON.parse(readRules(request)) as { audiences: unknown[] };
    // Such an answer is valid, so it gets no repair request.
    return JSON.stringify({ audiences: audiences.slice(0, 1) });
  });
  await app.book("CAR", { hasCar: "yes" });
  await app.publish(app.newPrice);
  await app.runDueJobs();
  expect(app.jobs()).toEqual(["succeeded"]);
  const given = (await app.suggestions()).map(([, suggestion]) => suggestion);
  expect(given.toSorted()).toEqual(["car", null]);
  expect(app.audienceRequests()).toHaveLength(1);
});

test("one job reads 200 rules at most, also if the model always leaves out one rule", async () => {
  const LEFT_OUT = "Spot 0 ";
  const app = await setup((request) => {
    const { audiences } = JSON.parse(readRules(request)) as { audiences: { rule: number }[] };
    const line = lastMessage(request)
      .split("\n")
      .find((text) => text.includes(LEFT_OUT));
    return JSON.stringify({
      audiences: audiences.filter(({ rule }) => !line?.startsWith(`${rule}:`)),
    });
  });
  const spots = (from: number) =>
    Array.from({ length: 363 }, (_, index) => `- Spot ${from + index} is for guests.\n`).join("");
  const document = (from: number) => `# Oak\n\n## Parking\n\n${spots(from)}`;
  await app.publish(document(1000));
  await app.book("CAR", { hasCar: "yes" });
  await app.publish(document(0));
  expect((await app.updates()).review).toHaveLength(726);
  // The waits between five attempts are less than an hour.
  for (let attempt = 0; attempt < 5; attempt++) {
    await app.runDueJobs();
    app.wait(33);
  }
  const counts = app
    .audienceRequests()
    .map((request) => lastMessage(request).match(/^\d+: heading/gm)!.length);
  expect(counts.reduce((sum, count) => sum + count, 0)).toBe(200);
  expect(app.jobs()).toEqual(["succeeded"]);
});
