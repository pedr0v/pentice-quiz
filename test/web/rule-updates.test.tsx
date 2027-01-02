// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type {
  Audience,
  BookingView,
  ReviewChange,
  ReviewRule,
  RuleSide,
  RuleUpdatesView,
} from "../../src/rule-updates/contract.ts";
import { DeskApp } from "../../web/src/desk/desk-app.tsx";
import { OPS_TOKEN, testApp } from "../support/test-app.ts";
import { connectBrowser, lostConnection, resetBrowserAfterEach } from "./browser.ts";
import {
  booking,
  decidedRule,
  FEE,
  GONE_RULE,
  handoff,
  NEW_RULE,
  PARKING,
  QUIET_HOURS,
  readyUpdate,
  sentUpdate,
  toReview,
  updatesView,
} from "./rule-fixtures.ts";

const SLUG = "harbor-lofts";
const API = `/api/buildings/${SLUG}`;
const writeText = vi.fn<Clipboard["writeText"]>();

resetBrowserAfterEach();
beforeEach(() => {
  writeText.mockReset().mockResolvedValue();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  // The test DOM has the element, but not its methods.
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
});

type Answers = Record<string, () => Response>;

/**
 * Opens the desk. The bookings and the rule updates come from the fixtures. `answers` has the answer
 * for each call that changes something, and it can change `state` as the server does.
 */
async function setup(updates: Partial<RuleUpdatesView> = {}, bookings: BookingView[] = []) {
  const app = testApp();
  app.clock.now = new Date();
  await app.registerAnnex(SLUG);
  for (const { guestRef } of bookings) await app.invite(SLUG, guestRef);
  const browser = connectBrowser(app);
  const state = { updates: updatesView(updates), bookings };
  const answers: Answers = {};
  browser.fail = ({ method, url }) => {
    if (method === "GET" && url === `${API}/rule-updates`) return Response.json(state.updates);
    if (method === "GET" && url === `${API}/bookings`) {
      return Response.json({ bookings: state.bookings });
    }
    return answers[`${method} ${url.replace(API, "")}`]?.() ?? null;
  };
  sessionStorage.setItem("pentice.operations", OPS_TOKEN);
  window.history.replaceState(null, "", "/desk");
  render(<DeskApp />);
  await screen.findByRole("heading", { name: "Decided rules" });
  const sent = (path: string) =>
    browser.requests.filter(({ url }) => url === API + path).map(({ body }) => body);
  return { browser, state, answers, sent };
}

const conflict = (code: string, message: string) =>
  Response.json({ error: { code, message } }, { status: 409 });
const group = (name: string) => within(screen.getByRole("group", { name }));
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const focused = () => document.activeElement!.textContent;

describe("the booking of a guest", () => {
  test("the form of a new link sends the fields that the person set", async () => {
    const { sent, answers } = await setup();
    answers["POST /invites"] = () =>
      Response.json({ id: 1, guestRef: "HL-1", expiresAt: new Date(), url: "http://x/q#t" });
    const change = (label: string | RegExp, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    for (const label of ["Car", "Pet", "Children"]) {
      const select = screen.getByLabelText<HTMLSelectElement>(label);
      expect(select.selectedOptions[0]!.textContent).toBe("Not known");
      expect([...select.options].map(({ text }) => text)).toEqual(["Yes", "No", "Not known"]);
    }
    change(/Booking code/, "HL-1");
    change("Arrival date", "2027-01-04");
    change("Departure date", "2027-01-08");
    change("Car", "yes");
    change("Pet", "no");
    click("Create link");
    await screen.findByLabelText("Quiz link for HL-1");
    const fields = { arrivalDate: "2027-01-04", departureDate: "2027-01-08" };
    // "Not known" stays out of the call, so it cannot delete a fact of a booking that exists.
    expect(sent("/invites")).toEqual([
      { guestRef: "HL-1", ...fields, hasCar: "yes", hasPet: "no" },
    ]);
    expect(screen.getByLabelText<HTMLInputElement>("Arrival date").value).toBe("");

    change(/Booking code/, "HL-1");
    // The first action ends after the page reads its lists again. Before that, a click does nothing.
    await waitFor(() => expect(button("Create link").getAttribute("aria-disabled")).toBe("false"));
    click("Create link");
    await waitFor(() => expect(sent("/invites")).toHaveLength(2));
    expect(sent("/invites")[1]).toEqual({ guestRef: "HL-1" });
  });

  test("the list shows the stay and the facts, and the person changes them", async () => {
    const year = new Date().getFullYear();
    const stored = booking("HL-1", { departureDate: `${year}-03-08`, hasCar: "no" });
    const { browser, state, answers, sent } = await setup({}, [stored]);
    const row = await screen.findByRole("row", { name: /^HL-1/ });
    expect(row.textContent).toContain("Until Mar 8");
    expect(row.textContent).toContain("Car: no, Pet: not known, Children: not known");

    answers["PUT /bookings/HL-1"] = () => {
      state.bookings = [{ ...stored, departureDate: null, hasCar: "yes" }];
      return Response.json(state.bookings[0]);
    };
    click("Change booking HL-1");
    const dialog = within(screen.getByRole("dialog", { name: "Booking HL-1" }));
    fireEvent.change(dialog.getByLabelText("Departure date"), { target: { value: "" } });
    fireEvent.change(dialog.getByLabelText("Car"), { target: { value: "yes" } });
    const reads = browser.count("GET", /rule-updates$/);
    fireEvent.click(dialog.getByRole("button", { name: "Save booking" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent("/bookings/HL-1")).toEqual([{ departureDate: null, hasCar: "yes" }]);
    expect(row.textContent).toContain("No dates");
    expect(row.textContent).toContain("Car: yes");
    // The facts decide who gets an update, so the page reads the updates again.
    expect(browser.count("GET", /rule-updates$/)).toBe(reads + 1);
  });

  test("the dialog sends only the changed field, so a later fact of another desk stays", async () => {
    const { state, answers, sent } = await setup({}, [booking("HL-1", { hasCar: "no" })]);
    fireEvent.click(await screen.findByRole("button", { name: "Change booking HL-1" }));
    answers["PUT /bookings/HL-1"] = () => {
      // Another desk set the car after this page read the list.
      const next = booking("HL-1", { departureDate: "2031-01-08", hasCar: "yes" });
      state.bookings = [next];
      return Response.json(next);
    };
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Departure date"), { target: { value: "2031-01-08" } });
    click("Save booking");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent("/bookings/HL-1")).toEqual([{ departureDate: "2031-01-08" }]);
    expect(screen.getByRole("row", { name: /^HL-1/ }).textContent).toContain("Car: yes");
  });

  test("the dialog without a change closes and sends nothing", async () => {
    const { browser } = await setup({}, [booking("HL-1", { hasCar: "no" })]);
    fireEvent.click(await screen.findByRole("button", { name: "Change booking HL-1" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Car"), { target: { value: "yes" } });
    fireEvent.change(dialog.getByLabelText("Car"), { target: { value: "no" } });
    click("Save booking");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(browser.count("PUT", /./)).toBe(0);
  });

  test("a refused change stays in the dialog with its reason", async () => {
    const { answers } = await setup({}, [booking("HL-1")]);
    answers["PUT /bookings/HL-1"] = () =>
      Response.json({ error: { code: "invalid_request", message: "Bad dates." } }, { status: 400 });
    fireEvent.click(await screen.findByRole("button", { name: "Change booking HL-1" }));
    fireEvent.change(within(screen.getByRole("dialog")).getByLabelText("Car"), {
      target: { value: "yes" },
    });
    click("Save booking");
    expect(await within(screen.getByRole("dialog")).findByText("Bad dates.")).toBeTruthy();
  });
});

test("a version with too many rules shows a message", async () => {
  await setup({ tooManyRules: true, waiting: ["HL-1"] });
  expect(await screen.findByText(/is too large to compare/)).toBeTruthy();
});

test("each empty list says so", async () => {
  await setup();
  expect(group("To review").getByText("No change waits for a review.")).toBeTruthy();
  expect(screen.queryByText(/is too large to compare/)).toBeNull();
  expect(group("Ready to send").getByText("No update is ready to send.")).toBeTruthy();
  expect(
    group("Copied, not marked as sent").getByText("No copied text waits for its dispatch."),
  ).toBeTruthy();
  expect(group("Sent").getByText("No update is on record yet.")).toBeTruthy();
  expect(screen.getByText("No rule has a decision yet.")).toBeTruthy();
});

test("an error of the rule updates keeps the results of the quiz", async () => {
  const app = testApp();
  await app.registerAnnex(SLUG);
  connectBrowser(app).fail = ({ url }) =>
    url.endsWith("/rule-updates") ? Response.json({}, { status: 500 }) : null;
  sessionStorage.setItem("pentice.operations", OPS_TOKEN);
  render(<DeskApp />);
  expect(await screen.findByText("The server has a problem.")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Guests" })).toBeTruthy();
});

describe("the review list", () => {
  const decision = ({ ruleKey, section }: RuleSide, audience: Audience) => ({
    ruleKey,
    fingerprint: `${section}: ${ruleKey}`,
    audience,
  });
  const approve = (index: number) =>
    group("To review").getAllByRole<HTMLButtonElement>("button", { name: "Approve" })[index]!;
  const choice = (index: number, name: RegExp) =>
    within(
      group("To review").getAllByRole("group", { name: "Who gets this change?" })[index]!,
    ).getByRole<HTMLInputElement>("radio", { name });

  test("shows a change with its marked words, and nothing is selected", async () => {
    await setup({ review: [toReview(QUIET_HOURS)], waiting: ["HL-1"] });
    const list = group("To review");
    expect(list.getByText("1 booking waits for this review.")).toBeTruthy();
    expect(list.getByText("9:00 PM").tagName).toBe("STRONG");
    expect(list.getByText("10:00 PM").tagName).toBe("DEL");
    const radios = list.getAllByRole<HTMLInputElement>("radio");
    expect(radios.map(({ parentElement }) => parentElement!.textContent)).toEqual([
      "Each guest",
      "Guests with a car",
      "Guests with a pet",
      "Guests with children",
    ]);
    expect(radios.some(({ checked }) => checked)).toBe(false);
    expect(list.queryByText("Suggested")).toBeNull();
    expect(approve(0).disabled).toBe(true);
    expect(button("Approve all").disabled).toBe(true);
  });

  test("a suggestion is selected and marked, and it decides nothing", async () => {
    const { browser } = await setup({
      review: [toReview(PARKING, { suggestion: "car" })],
      waiting: ["HL-1", "HL-2", "HL-3"],
    });
    expect(screen.getByText("3 bookings wait for this review.")).toBeTruthy();
    expect(choice(0, /car ?Suggested$/).checked).toBe(true);
    expect(browser.count("POST", /rule-audiences$/)).toBe(0);
    // The mark stays at the suggestion when the person selects another audience.
    fireEvent.click(choice(0, /^Each guest$/));
    expect(choice(0, /^Each guest$/).checked).toBe(true);
    expect(choice(0, /Suggested$/).checked).toBe(false);
  });

  test("the approval stores one audience for the two sides of the change", async () => {
    const { state, answers, sent } = await setup({
      review: [toReview(PARKING), toReview(NEW_RULE)],
      waiting: ["HL-1"],
    });
    answers["POST /rule-audiences"] = () => {
      state.updates = updatesView({ review: [toReview(NEW_RULE)], waiting: ["HL-1"] });
      return Response.json({ decided: 2 });
    };
    fireEvent.click(choice(0, /car$/));
    fireEvent.click(approve(0));
    expect(await screen.findByText("The change is approved.")).toBeTruthy();
    expect(sent("/rule-audiences")).toEqual([
      {
        decisions: [decision(PARKING.now!, "car"), decision(PARKING.before!, "car")],
      },
    ]);
    expect(group("To review").queryByText("$22")).toBeNull();
    expect(focused()).toBe("To review");
  });

  test("the approval of the list needs a selection for each change and sends one call", async () => {
    const { state, answers, sent } = await setup({
      review: [toReview(PARKING, { suggestion: "car" }), toReview(NEW_RULE), toReview(GONE_RULE)],
      waiting: ["HL-1"],
    });
    answers["POST /rule-audiences"] = () => {
      state.updates = updatesView();
      return Response.json({ decided: 4 });
    };
    fireEvent.click(choice(1, /^Each guest$/));
    expect(button("Approve all").disabled).toBe(true);
    fireEvent.click(choice(2, /^Each guest$/));
    expect(button("Approve all").disabled).toBe(false);
    click("Approve all");
    expect(await screen.findByText("3 changes are approved.")).toBeTruthy();
    expect(sent("/rule-audiences")).toEqual([
      {
        decisions: [
          decision(PARKING.now!, "car"),
          decision(PARKING.before!, "car"),
          decision(NEW_RULE.now!, "everyone"),
          decision(GONE_RULE.before!, "everyone"),
        ],
      },
    ]);
    expect(screen.getByText("No change waits for a review.")).toBeTruthy();
  });

  test("a long list goes to the server in parts that its body limit permits", async () => {
    const review = Array.from({ length: 200 }, (_, index) => {
      const ruleKey = String(index).padStart(64, "0");
      return toReview(
        { before: null, now: { ...NEW_RULE.now!, ruleKey } },
        { suggestion: "children", fingerprint: ruleKey },
      );
    });
    const { answers, sent } = await setup({ review, waiting: ["HL-1"] });
    answers["POST /rule-audiences"] = () => Response.json({ decided: 1 });
    click("Approve all");
    expect(await screen.findByText("200 changes are approved.")).toBeTruthy();
    const bodies = sent("/rule-audiences") as { decisions: { ruleKey: string }[] }[];
    expect(bodies).toHaveLength(3);
    expect(bodies.flatMap(({ decisions }) => decisions)).toHaveLength(200);
    expect(
      new Set(bodies.flatMap(({ decisions }) => decisions.map((item) => item.ruleKey))).size,
    ).toBe(200);
    for (const body of bodies) expect(JSON.stringify(body).length).toBeLessThan(16 * 1024);
  });

  test("the decisions of one rule stay in one call", async () => {
    // After the first call, the server can need no second decision of the same rule.
    const review = Array.from({ length: 200 }, (_, index) => {
      const ruleKey = `key ${index % 150}`;
      const now = { ...NEW_RULE.now!, ruleKey, section: `Part ${index}` };
      return toReview({ before: null, now }, { suggestion: "children" });
    });
    const { answers, sent } = await setup({ review, waiting: ["HL-1"] });
    answers["POST /rule-audiences"] = () => Response.json({ decided: 1 });
    click("Approve all");
    expect(await screen.findByText("200 changes are approved.")).toBeTruthy();
    const bodies = sent("/rule-audiences") as { decisions: { ruleKey: string }[] }[];
    expect(bodies.flatMap(({ decisions }) => decisions)).toHaveLength(200);
    const keys = bodies.flatMap(({ decisions }) => [
      ...new Set(decisions.map(({ ruleKey }) => ruleKey)),
    ]);
    expect(keys).toHaveLength(150);
  });

  test("one rule below two headings sends the fingerprint of each side", async () => {
    const section = "Garage";
    const other = {
      before: { ...PARKING.before!, section },
      now: { ...PARKING.now!, ruleKey: "another price", section },
    };
    const { answers, sent } = await setup({
      review: [toReview(PARKING), toReview(other)],
      waiting: ["HL-1", "HL-2"],
    });
    answers["POST /rule-audiences"] = () => Response.json({ decided: 3 });
    fireEvent.click(choice(0, /car$/));
    // The second change has the answer for its old text only.
    expect(button("Approve all").disabled).toBe(true);
    const form = group("To review").getByRole("group", { name: "Who does the new text apply to?" });
    fireEvent.click(within(form).getByRole("radio", { name: /car$/ }));
    click("Approve all");
    expect(await screen.findByText("2 changes are approved.")).toBeTruthy();
    expect(sent("/rule-audiences")).toEqual([
      {
        decisions: [PARKING.now!, PARKING.before!, other.before, other.now].map((side) =>
          decision(side, "car"),
        ),
      },
    ]);
  });

  test.each(["Approve", "Approve all"])(
    "%s after a change of the list shows the new list without a selection",
    async (name) => {
      const { state, answers } = await setup({ review: [toReview(PARKING)], waiting: ["HL-1"] });
      answers["POST /rule-audiences"] = () => {
        const now = { ...PARKING.now!, section: "Parking and payments" };
        state.updates = updatesView({
          review: [toReview({ ...PARKING, now })],
          waiting: ["HL-1"],
        });
        return conflict("review_moved", "The text of the server.");
      };
      fireEvent.click(choice(0, /car$/));
      click(name);
      const message = "The house rules changed while this page was open. Check the list again.";
      expect(await screen.findByText(message)).toBeTruthy();
      expect(group("To review").getByText("Parking and payments")).toBeTruthy();
      expect(screen.queryByText("The text of the server.")).toBeNull();
      nothingSelected(0);
      expect(focused()).toBe("To review");
    },
  );

  test("a side that has an audience is named", async () => {
    const change = toReview(PARKING);
    const before = { ...change.before!, audience: "car" as const };
    await setup({ review: [{ ...change, before }], waiting: ["HL-1"] });
    expect(
      screen.getByText("The old text already has a decision: guests with a car."),
    ).toBeTruthy();
    expect(approve(0).disabled).toBe(true);
  });

  test.each(["Approve", "Approve all"])(
    "%s never sends a side that has a decision, and the item shows that decision",
    async (name) => {
      const change = toReview(PARKING);
      const before = { ...change.before!, audience: "everyone" } as const;
      const { answers, sent } = await setup({ review: [{ ...change, before }], waiting: ["HL-1"] });
      answers["POST /rule-audiences"] = () => Response.json({ decided: 1 });
      expect(screen.getByText("The old text already has a decision: each guest.")).toBeTruthy();
      fireEvent.click(choice(0, /car$/));
      click(name);
      expect(await screen.findByText("The change is approved.")).toBeTruthy();
      expect(sent("/rule-audiences")).toEqual([{ decisions: [decision(PARKING.now!, "car")] }]);
    },
  );

  test("a choice for a decided rule in one change does not count in another change", async () => {
    // The old text of the first change has a decision. It is open in the second one.
    const first = toReview(PARKING);
    const decided = { ...first.before!, audience: "everyone" } as const;
    const second = toReview({
      before: { ...PARKING.before!, section: "Garage" },
      now: { ...PARKING.now!, ruleKey: "another price", section: "Garage" },
    });
    await setup({ review: [{ ...first, before: decided }, second], waiting: ["HL-1"] });
    fireEvent.click(choice(0, /car$/));
    expect(choice(1, /car$/).checked).toBe(false);
  });

  const nothingSelected = (index: number) => {
    const form = group("To review").getAllByRole("group", { name: "Who gets this change?" })[
      index
    ]!;
    const radios = within(form).getAllByRole<HTMLInputElement>("radio");
    expect(radios.map(({ checked }) => checked)).toEqual([false, false, false, false]);
    expect(approve(index).disabled).toBe(true);
    expect(button("Approve all").disabled).toBe(true);
  };

  test("the suggestion of a side that has a decision selects nothing", async () => {
    const change = toReview(PARKING);
    const before = { ...change.before!, audience: "everyone", suggestion: "pet" } as const;
    await setup({ review: [{ ...change, before }], waiting: ["HL-1"] });
    nothingSelected(0);
    expect(screen.queryByText("Suggested")).toBeNull();
    expect(screen.getByText("The old text already has a decision: each guest.")).toBeTruthy();
  });

  test("the suggestion of the side without a decision counts", async () => {
    const change = toReview(PARKING, { suggestion: "car" });
    const before = { ...change.before!, audience: "everyone", suggestion: "pet" } as const;
    await setup({ review: [{ ...change, before }], waiting: ["HL-1"] });
    expect(choice(0, /car ?Suggested$/).checked).toBe(true);
    expect(screen.getAllByText("Suggested")).toHaveLength(1);
  });

  test("the earlier choice of a person is selected after a change of the heading", async () => {
    const { answers, sent } = await setup({
      review: [toReview(PARKING, { decidedBefore: "everyone" })],
      waiting: ["HL-1"],
    });
    expect(choice(0, /^Each guest ?Your earlier choice$/).checked).toBe(true);
    expect(screen.queryByText("Suggested")).toBeNull();
    answers["POST /rule-audiences"] = () => Response.json({ decided: 2 });
    click("Approve all");
    expect(await screen.findByText("The change is approved.")).toBeTruthy();
    expect(sent("/rule-audiences")).toEqual([
      { decisions: [decision(PARKING.now!, "everyone"), decision(PARKING.before!, "everyone")] },
    ]);
  });

  describe("two sides without a decision", () => {
    const ONE = "Who gets this change?";
    const NEW = "Who does the new text apply to?";
    const OLD = "Who did the old text apply to?";
    const split = (index = 0) =>
      group("To review").getAllByRole<HTMLInputElement>("checkbox", {
        name: "The old text has another audience",
      })[index]!;
    const questions = () =>
      group("To review")
        .getAllByRole("group")
        .map((form) => form.querySelector("legend")!.textContent);
    const answer = (question: string, name: RegExp) =>
      within(
        group("To review").getAllByRole("group", { name: question })[0]!,
      ).getByRole<HTMLInputElement>("radio", { name });
    const selected = (question: string) =>
      within(group("To review").getByRole("group", { name: question }))
        .getAllByRole<HTMLInputElement>("radio")
        .filter(({ checked }) => checked)
        .map(({ parentElement }) => parentElement!.textContent);
    type Known = Partial<Pick<ReviewRule, "suggestion" | "decidedBefore">>;
    const fee = (before: Known, now: Known): ReviewChange => {
      const change = toReview(FEE);
      return { before: { ...change.before!, ...before }, now: { ...change.now!, ...now } };
    };
    const open = async (...review: ReviewChange[]) => {
      const app = await setup({ review, waiting: ["HL-1"] });
      app.answers["POST /rule-audiences"] = () => Response.json({ decided: 1 });
      return app;
    };

    test("two different suggestions give two questions, and each side gets its own", async () => {
      const { sent } = await open(fee({ suggestion: "everyone" }, { suggestion: "car" }));
      expect(questions()).toEqual([NEW, OLD]);
      expect(selected(NEW)).toEqual(["Guests with a carSuggested"]);
      expect(selected(OLD)).toEqual(["Each guestSuggested"]);
      expect(split().checked).toBe(true);
      expect(screen.getByText("Each guest gets this change.")).toBeTruthy();
      fireEvent.click(approve(0));
      expect(await screen.findByText("The change is approved.")).toBeTruthy();
      expect(sent("/rule-audiences")).toEqual([
        { decisions: [decision(FEE.now!, "car"), decision(FEE.before!, "everyone")] },
      ]);
    });

    test("the earlier choice for one side does not replace the suggestion for the other", async () => {
      await open(fee({ decidedBefore: "everyone", suggestion: "pet" }, { suggestion: "car" }));
      expect(selected(NEW)).toEqual(["Guests with a carSuggested"]);
      expect(selected(OLD)).toEqual(["Each guestYour earlier choice"]);
    });

    test("two different earlier choices give two questions", async () => {
      await open(fee({ decidedBefore: "pet" }, { decidedBefore: "car" }));
      expect(selected(NEW)).toEqual(["Guests with a carYour earlier choice"]);
      expect(selected(OLD)).toEqual(["Guests with a petYour earlier choice"]);
      expect(
        screen.getByText("Guests with a car and guests with a pet get this change."),
      ).toBeTruthy();
    });

    test("an earlier choice and an equal suggestion give one question", async () => {
      await open(fee({ decidedBefore: "car" }, { suggestion: "car" }));
      expect(questions()).toEqual([ONE]);
      expect(selected(ONE)).toEqual(["Guests with a carYour earlier choice"]);
    });

    test("a suggestion for one side only does not count for the other side", async () => {
      await open(fee({}, { suggestion: "car" }));
      expect(selected(NEW)).toEqual(["Guests with a carSuggested"]);
      expect(selected(OLD)).toEqual([]);
      expect(approve(0).disabled).toBe(true);
      expect(button("Approve all").disabled).toBe(true);
    });

    test("the same suggestion gives one question, and the person splits it", async () => {
      const { sent } = await open(fee({ suggestion: "car" }, { suggestion: "car" }));
      expect(questions()).toEqual([ONE]);
      expect(split().checked).toBe(false);
      fireEvent.click(split());
      expect(questions()).toEqual([NEW, OLD]);
      expect(screen.queryByText(/this change\.$/)).toBeNull();
      fireEvent.click(answer(OLD, /pet$/));
      expect(
        screen.getByText("Guests with a car and guests with a pet get this change."),
      ).toBeTruthy();
      fireEvent.click(answer(OLD, /^Each guest$/));
      expect(screen.getByText("Each guest gets this change.")).toBeTruthy();
      fireEvent.click(approve(0));
      expect(await screen.findByText("The change is approved.")).toBeTruthy();
      expect(sent("/rule-audiences")).toEqual([
        { decisions: [decision(FEE.now!, "car"), decision(FEE.before!, "everyone")] },
      ]);
    });

    test("a second use of the control gives the two sides the audience of the new text", async () => {
      const { sent } = await open(fee({ suggestion: "everyone" }, { suggestion: "car" }));
      fireEvent.click(answer(NEW, /pet$/));
      fireEvent.click(split());
      expect(questions()).toEqual([ONE]);
      expect(selected(ONE)).toEqual(["Guests with a pet"]);
      fireEvent.click(approve(0));
      expect(await screen.findByText("The change is approved.")).toBeTruthy();
      expect(sent("/rule-audiences")).toEqual([
        { decisions: [decision(FEE.now!, "pet"), decision(FEE.before!, "pet")] },
      ]);
    });

    test("the approval needs an answer to each of the two questions", async () => {
      await open(fee({}, {}));
      fireEvent.click(choice(0, /car$/));
      expect(approve(0).disabled).toBe(false);
      // The old text has another audience, so the answer for the new text does not count for it.
      fireEvent.click(split());
      expect(selected(NEW)).toEqual(["Guests with a car"]);
      expect(selected(OLD)).toEqual([]);
      expect(approve(0).disabled).toBe(true);
      expect(button("Approve all").disabled).toBe(true);
      fireEvent.click(answer(OLD, /^Each guest$/));
      expect(approve(0).disabled).toBe(false);
      expect(button("Approve all").disabled).toBe(false);
    });

    test("the approval of the list sends each side one time with its own audience", async () => {
      const { sent } = await open(
        fee({ suggestion: "everyone" }, { suggestion: "car" }),
        toReview(QUIET_HOURS, { suggestion: "everyone" }),
      );
      click("Approve all");
      expect(await screen.findByText("2 changes are approved.")).toBeTruthy();
      expect(sent("/rule-audiences")).toEqual([
        {
          decisions: [
            decision(FEE.now!, "car"),
            decision(FEE.before!, "everyone"),
            decision(QUIET_HOURS.now!, "everyone"),
            decision(QUIET_HOURS.before!, "everyone"),
          ],
        },
      ]);
    });

    test("an answer for a common rule counts only for that rule in another change", async () => {
      // Two bookings have different delivered versions and the same current version.
      const text = (ruleKey: string) => ({ ...FEE.before!, ruleKey });
      const [V1, V2, V3] = [text("$50, each guest"), text("$50, pets"), text("$60, pets")];
      const { sent } = await open(
        toReview({ before: V1, now: V3 }),
        toReview({ before: V2, now: V3 }),
      );
      fireEvent.click(choice(1, /pet$/));
      expect(questions()).toEqual([NEW, OLD, ONE]);
      expect(selected(NEW)).toEqual(["Guests with a pet"]);
      expect(selected(OLD)).toEqual([]);
      expect(approve(0).disabled).toBe(true);
      expect(approve(1).disabled).toBe(false);
      expect(button("Approve all").disabled).toBe(true);

      fireEvent.click(answer(OLD, /^Each guest$/));
      click("Approve all");
      expect(await screen.findByText("2 changes are approved.")).toBeTruthy();
      expect(sent("/rule-audiences")).toEqual([
        { decisions: [decision(V3, "pet"), decision(V1, "everyone"), decision(V2, "pet")] },
      ]);
    });

    test("an answer from before a new read of the house rules counts only for its text", async () => {
      const { state, answers } = await open(fee({}, {}));
      fireEvent.click(choice(0, /car$/));
      const later = { ...FEE.now!, ruleKey: "a later fee" };
      answers["POST /refresh"] = () => {
        state.updates = updatesView({
          review: [toReview({ before: FEE.before, now: later })],
          waiting: ["HL-1"],
        });
        return Response.json({});
      };
      click("Read the house rules now");
      await waitFor(() => expect(questions()).toEqual([NEW, OLD]));
      expect(selected(NEW)).toEqual([]);
      expect(selected(OLD)).toEqual(["Guests with a car"]);
      expect(approve(0).disabled).toBe(true);
      expect(button("Approve all").disabled).toBe(true);
    });

    test("two equal answers keep the two questions open", async () => {
      await open(fee({ suggestion: "everyone" }, { suggestion: "car" }));
      fireEvent.click(answer(OLD, /car$/));
      expect(questions()).toEqual([NEW, OLD]);
      expect(answer(OLD, /car$/).checked).toBe(true);
      expect(approve(0).disabled).toBe(false);
    });

    test("an answer for one side never answers for the other side in another change", async () => {
      const older = { before: { ...FEE.before!, ruleKey: "an older fee" }, now: FEE.now };
      await open(fee({}, {}), toReview(older));
      fireEvent.click(split(0));
      fireEvent.click(answer(NEW, /car$/));
      fireEvent.click(answer(OLD, /^Each guest$/));
      expect(questions()).toEqual([NEW, OLD, NEW, OLD]);
      expect(approve(0).disabled).toBe(false);
      // The older text has no answer yet.
      expect(approve(1).disabled).toBe(true);
      expect(button("Approve all").disabled).toBe(true);
    });

    test("a change with one open side has no control to split it", async () => {
      const change = toReview(FEE);
      await open({ ...change, before: { ...change.before!, audience: "everyone" } });
      expect(questions()).toEqual([ONE]);
      expect(group("To review").queryByRole("checkbox")).toBeNull();
    });
  });

  test("an approved audience selects nothing when the text changes again", async () => {
    const next = { ...PARKING.now!, ruleKey: "a later price" };
    const { state, answers } = await setup({ review: [toReview(PARKING)], waiting: ["HL-1"] });
    answers["POST /rule-audiences"] = () => {
      const change = toReview({ before: PARKING.now, now: next });
      const before = { ...change.before!, audience: "car" } as const;
      state.updates = updatesView({ review: [{ ...change, before }], waiting: ["HL-1"] });
      return Response.json({ decided: 2 });
    };
    fireEvent.click(choice(0, /car$/));
    fireEvent.click(approve(0));
    expect(await screen.findByText("The change is approved.")).toBeTruthy();
    nothingSelected(0);
  });

  test("a rule that comes back to the review after its approval has no selection", async () => {
    const { state, answers } = await setup({ review: [toReview(PARKING)], waiting: ["HL-1"] });
    answers["POST /rule-audiences"] = () => {
      // The heading of the two sides changed, so the server asks again.
      const { before, now } = toReview(PARKING);
      const section = "Garage";
      const change = { before: { ...before!, section }, now: { ...now!, section } };
      state.updates = updatesView({ review: [change], waiting: ["HL-1"] });
      return Response.json({ decided: 2 });
    };
    fireEvent.click(choice(0, /car$/));
    fireEvent.click(approve(0));
    expect(await screen.findByText("The change is approved.")).toBeTruthy();
    expect(group("To review").getByText("Garage")).toBeTruthy();
    nothingSelected(0);
  });

  test("an error keeps the change and its selection", async () => {
    const { answers } = await setup({ review: [toReview(PARKING)], waiting: ["HL-1"] });
    answers["POST /rule-audiences"] = lostConnection;
    fireEvent.click(choice(0, /car$/));
    fireEvent.click(approve(0));
    expect(await screen.findByText(/We cannot reach the server/)).toBeTruthy();
    expect(choice(0, /car$/).checked).toBe(true);
  });
});

describe("the updates that are ready to send", () => {
  const guest = booking("HL-1", {
    arrivalDate: "2031-01-04",
    departureDate: "2031-01-08",
    hasPet: "no",
  });
  const update = readyUpdate(guest, [QUIET_HOURS, PARKING], ["car"]);
  const COPY = "Copy the text for HL-1";
  const start = () => setup({ ready: [update] });

  test("an item has the booking, the changes, the text and the unknown fact", async () => {
    await start();
    const list = group("Ready to send");
    expect(list.getByText("HL-1")).toBeTruthy();
    expect(list.getByText("Jan 4, 2031 to Jan 8, 2031")).toBeTruthy();
    expect(list.getByText("Car: not known").className).toBe("badge attention");
    expect(list.getByText("Pet: no").className).toBe("count");
    expect(list.getByText("$22").tagName).toBe("STRONG");
    expect(document.querySelector("pre")!.textContent).toBe(update.text);
  });

  test("the copy stores the handoff first, and it copies the text of the answer", async () => {
    const { state, answers, sent } = await start();
    answers["POST /rule-updates/handoffs"] = () => {
      expect(writeText).not.toHaveBeenCalled();
      state.updates = updatesView({ handoffs: [handoff(7, "HL-1", [QUIET_HOURS])] });
      return Response.json({ id: 7, text: "The stored text" }, { status: 201 });
    };
    click(COPY);
    expect(await screen.findByText(/^The text for HL-1 is copied\./)).toBeTruthy();
    expect(sent("/rule-updates/handoffs")).toEqual([
      { guestRef: "HL-1", fingerprint: "list of HL-1" },
    ]);
    expect(writeText.mock.calls).toEqual([["The stored text"]]);
    expect(group("Copied, not marked as sent").getByText("HL-1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: COPY })).toBeNull();
    expect(focused()).toBe("Ready to send");
  });

  test("a browser that refuses the clipboard does not lose the text", async () => {
    const { answers } = await start();
    writeText.mockRejectedValue(new Error("Not allowed"));
    answers["POST /rule-updates/handoffs"] = () => Response.json({ id: 7, text: "T" });
    click(COPY);
    expect(await screen.findByText(/^Your browser did not copy the text for HL-1\./)).toBeTruthy();
  });

  test.each([
    ["rule_changes_moved", /^The update for HL-1 changed, so nothing is copied\./],
    ["handoff_open", /^HL-1 already has a copied text\./],
  ])("a 409 %s copies nothing and reads the lists again", async (code, text) => {
    const { browser, answers } = await start();
    answers["POST /rule-updates/handoffs"] = () => conflict(code, "From the server");
    const reads = browser.count("GET", /rule-updates$/);
    click(COPY);
    expect(await screen.findByText(text)).toBeTruthy();
    expect(writeText).not.toHaveBeenCalled();
    expect(browser.count("GET", /rule-updates$/)).toBe(reads + 1);
  });

  test("an error of the handoff copies nothing", async () => {
    const { answers } = await start();
    answers["POST /rule-updates/handoffs"] = lostConnection;
    click(COPY);
    expect(await screen.findByText(/We cannot reach the server/)).toBeTruthy();
    expect(writeText).not.toHaveBeenCalled();
  });
});

describe("the copied texts", () => {
  const item = handoff(7, "HL-1", [QUIET_HOURS]);
  const start = () => setup({ handoffs: [item] });
  const list = () => group("Copied, not marked as sent");

  test("an item has its time and its text, and the person copies it again", async () => {
    const { browser } = await start();
    expect(list().getByText(/^Copied .*, \d+:\d\d [AP]M$/)).toBeTruthy();
    expect(document.querySelector("pre")!.textContent).toBe(item.text);
    click("Copy again: HL-1");
    expect(await list().findByText("Copied.")).toBeTruthy();
    expect(writeText.mock.calls).toEqual([[item.text]]);
    expect(browser.count("POST", /./)).toBe(0);
  });

  const OUTDATED =
    "The house rules or this booking changed after the copy. Do not send this text. If you sent it before, mark it as sent. If the app refuses that, discard the text.";

  test("a current text has no warning", async () => {
    await start();
    expect(screen.queryByText(OUTDATED)).toBeNull();
    expect(button("Copy again: HL-1")).toBeTruthy();
  });

  test("a text that is not current has a warning, and the person cannot copy it again", async () => {
    await setup({ handoffs: [{ ...item, outdated: true }] });
    expect(list().getByText(OUTDATED)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy again: HL-1" })).toBeNull();
    expect(button("Mark as sent: HL-1")).toBeTruthy();
    expect(button("Discard: HL-1")).toBeTruthy();
  });

  test("a text that is marked as sent moves to the records", async () => {
    const { state, answers } = await start();
    answers["POST /rule-updates/handoffs/7/sent"] = () => {
      state.updates = updatesView({ sent: [sentUpdate("HL-1", "update", [QUIET_HOURS])] });
      return Response.json({ deliveryId: 3 });
    };
    click("Mark as sent: HL-1");
    expect(await screen.findByText("The update for HL-1 is marked as sent.")).toBeTruthy();
    expect(group("Sent").getByText("HL-1")).toBeTruthy();
    expect(focused()).toBe("Copied, not marked as sent");
  });

  test("a conflict shows its reason on the item and keeps the discard", async () => {
    const { state, answers } = await start();
    answers["POST /rule-updates/handoffs/7/sent"] = () => {
      const sent = [sentUpdate("HL-1", "page", [QUIET_HOURS])];
      state.updates = updatesView({ handoffs: [item], sent });
      return conflict("delivery_conflict", "Another delivery came after the copy.");
    };
    click("Mark as sent: HL-1");
    expect(await list().findByText("Another delivery came after the copy.")).toBeTruthy();
    expect(list().getByText("HL-1")).toBeTruthy();
    expect(group("Sent").getByText("The guest selected Got it")).toBeTruthy();

    answers["POST /rule-updates/handoffs/7/discard"] = () => {
      state.updates = updatesView();
      return Response.json({ id: 7, discarded: true });
    };
    click("Discard: HL-1");
    expect(await screen.findByText("The text for HL-1 is discarded.")).toBeTruthy();
    expect(list().queryByText("HL-1")).toBeNull();
  });
});

test.each([
  ["Mark as sent: HL-1", "sent", "handoff_discarded", "A person discarded this text before."],
  ["Discard: HL-1", "discard", "handoff_sent", "A person marked this text as sent before."],
])("%s, after another person closed the text", async (action, path, code, message) => {
  const { state, answers } = await setup({ handoffs: [handoff(7, "HL-1", [QUIET_HOURS])] });
  answers[`POST /rule-updates/handoffs/7/${path}`] = () => {
    state.updates = updatesView();
    return conflict(code, message);
  };
  click(action);
  expect(await screen.findByText(`HL-1: ${message}`)).toBeTruthy();
  expect(screen.getByText("No copied text waits for its dispatch.")).toBeTruthy();
});

test("the records name the channel, the time and the number of changes", async () => {
  const sent = [
    sentUpdate("HL-1", "update", [QUIET_HOURS]),
    sentUpdate("HL-2", "page", [QUIET_HOURS, PARKING]),
  ];
  await setup({ sent });
  const [first, second] = group("Sent").getAllByRole("listitem");
  expect(first!.textContent).toMatch(/^HL-1Marked as sent.+M1 change$/);
  expect(second!.textContent).toMatch(/^HL-2The guest selected Got it.+M2 changes$/);
});

describe("the decided rules", () => {
  test("are closed, and the person changes an audience with a save", async () => {
    const rule = decidedRule(QUIET_HOURS.now!, "everyone");
    const { state, answers, sent } = await setup({ decided: [rule] });
    expect(document.querySelector<HTMLDetailsElement>(".decided")!.open).toBe(false);
    expect(document.querySelector(".decided")!.textContent).toContain(
      "A new audience counts for the next updates. A guest who already got an update of this version does not get the rule again.",
    );
    answers["POST /rule-audiences"] = () => {
      state.updates = updatesView({ decided: [{ ...rule, audience: "children" }] });
      return Response.json({ decided: 1 });
    };
    const select = screen.getByLabelText<HTMLSelectElement>("Who gets this rule");
    expect(select.value).toBe("everyone");
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    fireEvent.change(select, { target: { value: "children" } });
    expect(sent("/rule-audiences")).toEqual([]);
    click("Save");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
    expect(sent("/rule-audiences")).toEqual([
      { decisions: [{ ruleKey: rule.ruleKey, audience: "children" }] },
    ]);
    expect(select.value).toBe("children");
    expect(document.activeElement).toBe(select);
  });
});

test("the person reads the house rules now, and the new changes show", async () => {
  const { browser, state, answers } = await setup();
  const refresh = Promise.withResolvers<void>();
  const answerOf = browser.fail!;
  browser.fail = async (request) => {
    if (request.url === `${API}/refresh`) await refresh.promise;
    return answerOf(request);
  };
  answers["POST /refresh"] = () => {
    state.updates = updatesView({ review: [toReview(QUIET_HOURS)], waiting: ["HL-1"] });
    return Response.json({});
  };
  click("Read the house rules now");
  fireEvent.click(await screen.findByRole("button", { name: "Reading the house rules…" }));
  refresh.resolve();
  expect(await group("To review").findByText("9:00 PM")).toBeTruthy();
  expect(await screen.findByRole("button", { name: "Read the house rules now" })).toBeTruthy();
  expect(browser.count("POST", /refresh$/)).toBe(1);

  answers["POST /refresh"] = lostConnection;
  click("Read the house rules now");
  expect(await screen.findByText(/We cannot reach the server/)).toBeTruthy();
  expect(group("To review").getByText("9:00 PM")).toBeTruthy();
});

describe("the time zone", () => {
  test("the person changes it, and the lists are read again", async () => {
    const { browser, state, answers } = await setup();
    expect(screen.getByText(/Stay dates use the time zone America\/Chicago\./)).toBeTruthy();
    answers["PUT /time-zone"] = () => {
      state.updates = updatesView({ timeZone: "America/Denver" });
      return Response.json({});
    };
    click("Change the time zone");
    fireEvent.change(screen.getByLabelText("Time zone of Harbor Lofts"), {
      target: { value: "America/Denver" },
    });
    click("Save");
    expect(await screen.findByText(/the time zone America\/Denver\./)).toBeTruthy();
    expect(browser.requests).toContainEqual({
      method: "PUT",
      url: `${API}/time-zone`,
      body: { timeZone: "America/Denver" },
    });
    await waitFor(() => expect(screen.queryByLabelText(/^Time zone of/)).toBeNull());
  });

  test("a zone that the browser does not list stays selected", async () => {
    await setup({ timeZone: "Etc/GMT+6" });
    click("Change the time zone");
    expect(screen.getByLabelText<HTMLSelectElement>(/^Time zone of/).value).toBe("Etc/GMT+6");
  });
});
