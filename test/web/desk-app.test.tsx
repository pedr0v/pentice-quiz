// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, test } from "vitest";
import { annexHouseRules } from "../../eval/sets.ts";
import { retireActiveQuestion, RULE_CHANGED } from "../../src/db/questions.ts";
import { honestClient } from "../support/fake-llm.ts";
import { OPS_TOKEN, testApp } from "../support/test-app.ts";
import { DeskApp } from "../../web/src/desk/desk-app.tsx";
import { connectBrowser, lostConnection, resetBrowserAfterEach } from "./browser.ts";

resetBrowserAfterEach();
beforeEach(() => {
  // The test DOM has the element, but not its methods.
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
});

function setup(env?: Record<string, string>) {
  const app = testApp({ env });
  // The page compares the dates of the API with the clock of the browser.
  app.clock.now = new Date();
  const browser = connectBrowser(app);
  function open(path = "/desk") {
    sessionStorage.setItem("pentice.operations", OPS_TOKEN);
    window.history.replaceState(null, "", path);
    return render(<DeskApp />);
  }
  return { ...app, browser, open };
}

const heading = (name: string | RegExp) => screen.findByRole("heading", { name });
const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const table = async (name: string) => within(await screen.findByRole("region", { name }));

describe("the operations token", () => {
  test("a wrong token shows a message, and the right one opens the page", async () => {
    const { registerAnnex, browser } = setup();
    await registerAnnex("harbor-lofts");
    browser.requests.length = 0;
    window.history.replaceState(null, "", "/desk");
    render(<DeskApp />);
    type("Operations token", "wrong-token");
    click("Open the front desk");
    expect(await screen.findByText(/This token is not right/)).toBeTruthy();
    expect(sessionStorage.getItem("pentice.operations")).toBeNull();

    type("Operations token", OPS_TOKEN);
    click("Open the front desk");
    await heading("No guest at Harbor Lofts has finished the quiz yet.");
    expect(sessionStorage.getItem("pentice.operations")).toBe(OPS_TOKEN);
    expect(JSON.stringify(browser.requests)).not.toContain(OPS_TOKEN);
  });

  test("a saved token that does not work any more gives the form again", async () => {
    setup();
    sessionStorage.setItem("pentice.operations", "old-token");
    render(<DeskApp />);
    expect(await screen.findByLabelText("Operations token")).toBeTruthy();
    expect(screen.getByText("This token does not work any more.")).toBeTruthy();
  });

  test("a lost connection does not forget the token", async () => {
    const { browser, open } = setup();
    browser.fail = lostConnection;
    open();
    expect(await screen.findByText(/We cannot reach the server/)).toBeTruthy();
    expect(sessionStorage.getItem("pentice.operations")).toBe(OPS_TOKEN);
  });
});

test("without a building, the page has only the form that adds one", async () => {
  const { open } = setup();
  open();
  await heading("Add your first building.");
  expect(within(screen.getByRole("banner")).getByRole("img", { name: "Pentice" })).toBeTruthy();
  expect(screen.getByLabelText(/Link to the house rules/)).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
});

describe("guests and rules", () => {
  test("a new building has empty states", async () => {
    const { open, registerAnnex } = setup();
    await registerAnnex("harbor-lofts");
    open();
    await heading("No guest at Harbor Lofts has finished the quiz yet.");
    expect(screen.getByText(/Nothing to show yet/)).toBeTruthy();
    expect(screen.getByText(/No quiz link yet/)).toBeTruthy();
  });

  test("the headline names the two most missed sections", async () => {
    const { open, registerAnnex, invite, completeQuiz } = setup({ MISSED_MIN_ANSWERS: "1" });
    const { slug } = await registerAnnex("harbor-lofts");
    const { questions } = await completeQuiz(await invite(slug, "HL-1"), [0, 1]);
    open();
    const names = questions.slice(0, 2).map(({ section }) => section.toLowerCase());
    const title = await heading(/^Most missed at Harbor Lofts: /);
    expect([names.join(", "), names.toReversed().join(", ")]).toContain(
      title.textContent.replace(/^Most missed at Harbor Lofts: (.*)\.$/, "$1"),
    );
    expect(screen.getByText(/^1 guest finished the quiz, and 1 passed/)).toBeTruthy();
    expect(screen.getAllByText("100%")).toHaveLength(2);
    expect(screen.queryByText("Few answers")).toBeNull();
  });

  test("with few answers, the headline makes no claim and each rule has a mark", async () => {
    const { open, registerAnnex, invite, completeQuiz } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    await completeQuiz(await invite(slug, "HL-1"), [0, 1]);
    open();
    await heading("Quiz results at Harbor Lofts.");
    expect(screen.getAllByText("Few answers")).toHaveLength(2);
  });

  test("the table shows each state of a guest", async () => {
    const { open, registerAnnex, invite, completeQuiz, call, ops, wait } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    await completeQuiz(await invite(slug, "PASSED-1"));
    await completeQuiz(await invite(slug, "FAILED-1"), [0, 1, 2, 3, 4, 5]);
    const token = await invite(slug, "OPEN-1");
    const { body } = await call("POST", "/api/attempts", token);
    await call("PUT", `/api/attempts/${body.id}/answers/0`, token, { optionIds: ["a"] });
    await invite(slug, "NEW-1");
    await invite(slug, "OFF-1");
    const { body: list } = await ops("GET", `/api/buildings/${slug}/invites`);
    await ops("POST", `/api/invites/${list.invites[0].id}/revoke`);
    wait(0);
    open();
    const guests = await table("Guests");
    const row = (name: string) =>
      guests.getByRole("row", { name: new RegExp(`^${name}`) }).textContent;
    expect(row("PASSED-1")).toMatch(/Today, .*100%PassedNone1/);
    expect(row("FAILED-1")).toMatch(/0%Not passedBrief at check-in/);
    expect(row("OPEN-1")).toMatch(/Started todayNot finished1 of 6 answered0/);
    expect(row("NEW-1")).toMatch(/Link created todayNot started0Turn off link/);
    expect(row("OFF-1")).toMatch(/Link is off$/);
  });

  test("the desk reads each missed rule of a guest who passed", async () => {
    const { open, registerAnnex, invite, completeQuiz } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    const attempt = await completeQuiz(await invite(slug, "PASSED-1"), [5]);
    if (!("result" in attempt)) throw new Error("The result is missing");
    const { questions, result } = attempt;
    open();
    const guests = await table("Guests");
    const row = guests.getByRole("row", { name: /^PASSED-1/ });
    expect(row.textContent).toMatch(/79%PassedBrief at check-in/);
    expect(guests.queryByRole("list")).toBeNull();

    const show = guests.getByRole("button", { name: "Show rules of PASSED-1" });
    expect(show.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(show);
    const list = guests.getByRole("list", { name: "Rules that PASSED-1 missed" });
    expect(show.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(show.getAttribute("aria-controls")!)!.contains(list)).toBe(true);
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(list.textContent).toContain(questions[5]!.prompt);
    expect(list.textContent).toContain("Wrong");
    for (const quote of result.questions[5]!.quotes) expect(list.textContent).toContain(quote);

    fireEvent.click(guests.getByRole("button", { name: "Hide rules of PASSED-1" }));
    expect(guests.queryByRole("list")).toBeNull();
  });

  test("the page shows more guests on request, and keeps them after a change", async () => {
    const { open, registerAnnex, invite, completeQuiz, browser } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    for (let index = 10; index < 38; index++) await invite(slug, `NEW-${index}`);
    await completeQuiz(await invite(slug, "DONE-1"), [0]);
    open();
    const guests = await table("Guests");
    expect(guests.getAllByRole("row")).toHaveLength(1 + 25);
    expect(screen.getByText("25 of 29 shown")).toBeTruthy();
    expect(screen.getByText(/^1 guest finished the quiz, and 1 passed/)).toBeTruthy();

    click("Show more guests");
    await waitFor(() => expect(guests.getAllByRole("row")).toHaveLength(1 + 29));
    // The button is gone, so the focus goes to the first new guest.
    expect(screen.queryByRole("button", { name: "Show more guests" })).toBeNull();
    await waitFor(() => expect(document.activeElement!.textContent).toBe("NEW-13"));

    browser.requests.length = 0;
    click("Turn off link of NEW-10");
    click("Turn off link");
    expect(await screen.findByText("Link is off")).toBeTruthy();
    expect(guests.getAllByRole("row")).toHaveLength(1 + 29);
    expect(browser.count("GET", /attempts/)).toBe(2);
  });

  test("a guest who moves up between two pages is not lost", async () => {
    const { open, registerAnnex, invite, call } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    const tokens = [];
    for (let index = 10; index < 37; index++) tokens.push(await invite(slug, `NEW-${index}`));
    open();
    const guests = await table("Guests");
    // NEW-10 is on the second page until the quiz starts.
    await call("POST", "/api/attempts", tokens[0]);
    click("Show more guests");
    expect(await screen.findByText("26 of 27 shown")).toBeTruthy();
    click("Show more guests");
    await waitFor(() => expect(guests.getAllByRole("row")).toHaveLength(1 + 27));
    await waitFor(() => expect(document.activeElement!.textContent).toBe("NEW-10"));
    expect(screen.queryByRole("button", { name: "Show more guests" })).toBeNull();

    // A guest who comes later does not take the focus.
    await call("POST", "/api/attempts", await invite(slug, "LATER-1"));
    click("Turn off link of NEW-20");
    click("Turn off link");
    await waitFor(() => expect(guests.getAllByRole("row")).toHaveLength(1 + 28));
    await act(async () => {}); // Runs the effects of the last render.
    expect(document.activeElement!.textContent).not.toBe("LATER-1");
  });

  test("an error during the read of more guests keeps the list", async () => {
    const { open, registerAnnex, invite, browser } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    for (let index = 10; index < 36; index++) await invite(slug, `NEW-${index}`);
    open();
    const guests = await table("Guests");
    browser.fail = lostConnection;
    click("Show more guests");
    expect(await screen.findByText(/We cannot reach the server/)).toBeTruthy();
    expect(guests.getAllByRole("row")).toHaveLength(1 + 25);
    browser.fail = null;
    click("Show more guests");
    await waitFor(() => expect(guests.getAllByRole("row")).toHaveLength(1 + 26));
  });

  test("a new guest does not take the focus after an error", async () => {
    const { open, registerAnnex, invite, call, browser } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    for (let index = 10; index < 36; index++) await invite(slug, `NEW-${index}`);
    open();
    const guests = await table("Guests");
    browser.fail = lostConnection;
    click("Show more guests");
    expect(await screen.findByText(/We cannot reach the server/)).toBeTruthy();
    browser.fail = null;
    await call("POST", "/api/attempts", await invite(slug, "LATER-1"));
    click("Turn off link of NEW-20");
    click("Turn off link");
    await guests.findByRole("row", { name: /^LATER-1/ });
    await act(async () => {}); // Runs the effects of the last render.
    expect(document.activeElement!.textContent).not.toBe("LATER-1");
  });

  test("an answer that is partly right has its own word", async () => {
    const { open, registerAnnex, invite, completeQuiz, deps } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    await completeQuiz(await invite(slug, "PART-1"), [0]);
    deps.db.exec(`DROP TRIGGER answers_update_only_in_progress;
      UPDATE answers SET outcome = 'partial', points = 2 WHERE position = 0`);
    open();
    const guests = await table("Guests");
    fireEvent.click(guests.getByRole("button", { name: "Show rules of PART-1" }));
    expect(guests.getByRole("list").textContent).toContain("Partly right");
  });

  test("an attempt without a question that counts did not run out of time", async () => {
    const { open, registerAnnex, invite, call, ops, wait } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    await call("POST", "/api/attempts", await invite(slug, "LATE-1"));
    wait(73 * 60);
    const token = await invite(slug, "VOID-1");
    const { body: attempt } = await call("POST", "/api/attempts", token);
    const prompts = attempt.questions.map(({ prompt }: { prompt: string }) => prompt);
    const { body } = await ops("GET", `/api/buildings/${slug}/questions`);
    for (const { id, prompt } of body.questions) {
      if (prompts.includes(prompt)) {
        await ops("POST", `/api/questions/${id}/retire`, { reason: "Two options are true" });
      }
    }
    await call("POST", `/api/attempts/${attempt.id}/submit`, token);
    await call("GET", "/api/invite", await invite(slug, "LATE-1"));
    open();
    const guests = await table("Guests");
    const row = (name: RegExp) => guests.getByRole("row", { name }).textContent;
    expect(row(/^VOID-1/)).toMatch(/Not finishedWe removed its questions0/);
    expect(row(/^LATE-1/)).toMatch(/Not finishedRan out of time0/);
  });

  test("an open row closes if a retake leaves no missed rule", async () => {
    const { open, registerAnnex, invite, completeQuiz, ops } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    const token = await invite(slug, "RETAKE-1");
    const { questions } = await completeQuiz(token, [0, 1, 2]);
    open();
    const guests = await table("Guests");
    fireEvent.click(guests.getByRole("button", { name: "Show rules of RETAKE-1" }));
    expect(guests.getAllByRole("listitem")).toHaveLength(3);

    // The bank keeps the quiz and 2 more questions, so the retake asks the 3 missed rules again.
    const { body } = await ops("GET", `/api/buildings/${slug}/questions`);
    const others = body.questions.filter(
      ({ prompt }: { prompt: string }) => !questions.some((item) => item.prompt === prompt),
    );
    for (const { id } of others.slice(2)) {
      await ops("POST", `/api/questions/${id}/retire`, { reason: "Not necessary" });
    }
    await completeQuiz(token, [], true);
    type(/Booking code/, "HL-2");
    click("Create link");
    await waitFor(() => expect(guests.queryByRole("list")).toBeNull());
    const row = guests.getByRole("row", { name: /^RETAKE-1/ });
    expect(row.textContent).toMatch(/100%PassedNone2/);
    expect(row.className).toBe("");
  });

  test("an expired attempt is not a try", async () => {
    const { open, registerAnnex, invite, completeQuiz, call, wait } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    const token = await invite(slug, "TRIES-1");
    await call("POST", "/api/attempts", token);
    wait(73 * 60);
    await completeQuiz(token);
    await completeQuiz(token, [], true);
    open();
    const guests = await table("Guests");
    expect(guests.getByRole("row", { name: /^TRIES-1/ }).textContent).toMatch(/None2/);
  });

  test("a new link shows one time, and the person can turn it off", async () => {
    const { open, registerAnnex, ops } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    open();
    await heading("Guests");
    type(/Booking code/, "hl-48240");
    click("Create link");
    const link = await screen.findByLabelText<HTMLInputElement>("Quiz link for HL-48240");
    expect(link.value).toMatch(/\/q#[\w-]{22}$/);
    expect(screen.getByText(/We cannot show this link again/)).toBeTruthy();
    click("Done");
    expect(screen.queryByLabelText("Quiz link for HL-48240")).toBeNull();

    click("Turn off link of HL-48240");
    click("Turn off link");
    expect(await screen.findByText("Link is off")).toBeTruthy();
    const { body } = await ops("GET", `/api/buildings/${slug}/invites`);
    expect(body.invites).toMatchObject([{ state: "revoked" }]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("the retire action needs a reason and removes the rule", async () => {
    const { open, registerAnnex, invite, completeQuiz, ops } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    const { questions } = await completeQuiz(await invite(slug), [0]);
    open();
    const { prompt } = questions[0]!;
    await heading(prompt);
    click(`Retire question: ${prompt}`);
    const reason = screen.getByLabelText<HTMLTextAreaElement>("Why do you retire it?");
    expect(reason.required).toBe(true);
    type("Why do you retire it?", "The rule is not clear");
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Retire question" }),
    );
    await waitFor(() => expect(screen.queryByRole("heading", { name: prompt })).toBeNull());
    const { body } = await ops("GET", `/api/buildings/${slug}/questions`);
    expect(body.questions).toContainEqual(
      expect.objectContaining({ prompt, retiredReason: "The rule is not clear" }),
    );
  });
});

describe("the question bank", () => {
  test("a seeded building names the reviewed set, its missing check and a failed job", async () => {
    const { open, registerAnnex } = setup();
    await registerAnnex("harbor-lofts");
    open("/desk/questions");
    await heading("19 questions are ready for Harbor Lofts.");
    expect(
      screen.getByText(
        "All ready questions come from the reviewed set. " +
          "They passed the automatic checks, but the checker model did not read them.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("The checks have rejected no question.")).toBeTruthy();
    const questions = await table("Questions");
    expect(questions.getAllByRole("row")).toHaveLength(11); // The header and 10 questions
    click("Show all 19");
    expect(questions.getAllByRole("row")).toHaveLength(20);
    const jobs = await table("Background jobs");
    expect(jobs.getByText("No LLM API key is set")).toBeTruthy();
    expect(jobs.getByText("Check the house rules for changes")).toBeTruthy();
  });

  test("the reasons of the rejections show with the largest first", async () => {
    const { sections } = annexHouseRules("harbor-lofts");
    const [section] = sections;
    const candidate = (prompt: string, change: object = {}) => ({
      section: section!.name,
      prompt,
      options: ["4:00 PM", "3:00 PM", "2:00 PM", "1:00 PM"],
      correct: [0],
      quotes: ["Guests may enter the sauna."],
      ...change,
    });
    const app = testApp({
      client: honestClient([
        candidate("When can a guest enter?"),
        candidate("When can a guest leave?"),
        candidate("Three options only here?", { options: ["1", "2", "3"] }),
      ] as never),
    });
    connectBrowser(app);
    await app.registerAnnex("harbor-lofts");
    sessionStorage.setItem("pentice.operations", OPS_TOKEN);
    window.history.replaceState(null, "", "/desk/questions");
    render(<DeskApp />);
    await heading("Why 3 questions were rejected");
    expect(
      screen.getByText(/The models wrote 3 questions\. The checks kept 0 and rejected 3\./),
    ).toBeTruthy();
    const labels = screen.getAllByText(/^(Wrong shape|The quote is not in the house rules)$/);
    expect(labels.map(({ textContent }) => textContent)).toEqual([
      "The quote is not in the house rules",
      "Wrong shape",
    ]);
    // The example is the last question that the check stopped.
    expect(screen.getByText("“When can a guest leave?”")).toBeTruthy();
  });

  test("a bank with no retired question shows no list of them", async () => {
    const { open, registerAnnex } = setup();
    await registerAnnex("harbor-lofts");
    open("/desk/questions");
    await table("Questions");
    expect(screen.queryByRole("region", { name: "Retired questions" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Retired questions" })).toBeNull();
    expect(screen.getAllByText(/A retired question keeps its history/)).toHaveLength(1);
  });

  test("a question that a person retires moves to the list with its date and its reason", async () => {
    const { open, registerAnnex, ops } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    const { body } = await ops("GET", `/api/buildings/${slug}/questions`);
    const { prompt, section } = body.questions[0];
    open("/desk/questions");
    const active = await table("Questions");
    click("Show all 19");
    expect(active.getByText(prompt)).toBeTruthy();
    click(`Retire: ${prompt}`);
    const reason = "<b>Two options</b> are true & <img src=x>";
    type("Why do you retire it?", reason);
    click("Retire question");

    const retired = await table("Retired questions");
    const [, row, ...others] = retired.getAllByRole("row");
    expect(others).toEqual([]);
    expect([...row!.children].map(({ textContent }) => textContent)).toEqual([
      section,
      prompt,
      "Today",
      reason,
    ]);
    expect(row!.querySelector("b, img")).toBeNull();
    expect(retired.queryByRole("button")).toBeNull();
    expect(active.getAllByRole("row")).toHaveLength(1 + 18);
    expect(active.queryByText(prompt)).toBeNull();
    expect(screen.getAllByText(/A retired question keeps its history/)).toHaveLength(1);
  });

  test("a question that the app retires shows a readable reason", async () => {
    const { open, registerAnnex, ops, runDueJobs } = setup();
    const { slug, source } = await registerAnnex("harbor-lofts");
    source.markdown = source.markdown.replace(/^- .*$/gm, "$& Not on Mondays.");
    await ops("POST", `/api/buildings/${slug}/refresh`);
    await runDueJobs();
    open("/desk/questions");
    const retired = await table("Retired questions");
    expect(retired.getAllByRole("cell", { name: "The house rules changed" })).not.toEqual([]);
    expect(screen.getByText(/, newest first\./).textContent).toMatch(
      /^\d+ of \d+, newest first\. A retired question keeps its history and leaves new quizzes\.$/,
    );
    expect(document.body.textContent).not.toContain(RULE_CHANGED);
  });

  test("the newest retired question comes first", async () => {
    const { open, registerAnnex, ops, deps } = setup();
    const { slug } = await registerAnnex("harbor-lofts");
    const { body } = await ops("GET", `/api/buildings/${slug}/questions`);
    const [first, second, third] = body.questions;
    // The order of the bank and its opposite are both wrong here.
    const retire = ({ id }: { id: number }, day: string) =>
      retireActiveQuestion(deps.db, new Date(`${day}T12:00:00.000Z`), id, "Unclear rule");
    retire(first, "2020-03-10");
    retire(second, "2020-03-12");
    retire(third, "2020-03-08");
    open("/desk/questions");
    const retired = await table("Retired questions");
    const rows = retired.getAllByRole("row").slice(1);
    expect(
      rows.map(({ children }) => [children[1]!.textContent, children[2]!.textContent]),
    ).toEqual([
      [second.prompt, "Mar 12, 2020"],
      [first.prompt, "Mar 10, 2020"],
      [third.prompt, "Mar 8, 2020"],
    ]);
  });

  test("a long list of runs says that it has only the latest runs", async () => {
    const { open, registerAnnex, deps } = setup();
    await registerAnnex("harbor-lofts");
    const addRun = () =>
      deps.db.exec(`INSERT INTO generation_runs (document_id, strategy, status, started_at)
        VALUES (1, 'by_risk', 'completed', '2026-06-01T12:00:00.000Z')`);
    for (let count = 0; count < 24; count++) addRun();
    const page = open("/desk/questions");
    await heading("Generation runs");
    expect(screen.queryByText(/latest runs/)).toBeNull();
    page.unmount();
    addRun();
    open("/desk/questions");
    expect(await screen.findByText("The list has the 25 latest runs.")).toBeTruthy();
  });

  test("the person starts a generation with a strategy, and reads the rules again", async () => {
    const { open, registerAnnex, browser, wait } = setup();
    await registerAnnex("harbor-lofts");
    open("/desk/questions");
    await heading("Generation runs");
    expect(screen.getByText(/This text is new\./)).toBeTruthy();
    type("What the new questions cover", "by_risk");
    click("Write questions");
    expect(await screen.findByText(/The job is in the queue/)).toBeTruthy();
    expect(browser.requests).toContainEqual({
      method: "POST",
      url: "/api/buildings/harbor-lofts/generations",
      body: { strategy: "by_risk" },
    });
    expect(await screen.findByText("Write questions on the riskiest rules")).toBeTruthy();

    wait(1);
    click("Read the house rules now");
    await waitFor(() => expect(browser.count("POST", /refresh$/)).toBe(1));
    expect(await screen.findByText(/No change since today\./)).toBeTruthy();
  });

  test("the building selector changes the data and the URL", async () => {
    const { open, registerAnnex } = setup();
    await registerAnnex("harbor-lofts");
    await registerAnnex("pine-court");
    open("/desk/questions?building=pine-court-residences");
    await heading(/ready for Pine Court Residences/);
    type("Building", "harbor-lofts");
    await heading(/ready for Harbor Lofts/);
    expect(window.location.search).toBe("?building=harbor-lofts");
    expect(screen.getByRole("link", { name: "Guests and rules" }).getAttribute("href")).toBe(
      "/desk?building=harbor-lofts",
    );
  });
});
