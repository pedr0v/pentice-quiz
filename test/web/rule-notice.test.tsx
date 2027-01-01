// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { RuleChangesView, SeenRuleChanges, Since } from "../../src/rule-updates/contract.ts";
import { GuestApp } from "../../web/src/guest/guest-app.tsx";
import { testApp } from "../support/test-app.ts";
import { connectBrowser, lostConnection, resetBrowserAfterEach } from "./browser.ts";
import {
  changesView,
  GONE_RULE,
  NEW_RULE,
  PARKING,
  QUIET_HOURS,
  SEVEN_CHANGES,
} from "./rule-fixtures.ts";

resetBrowserAfterEach();
beforeEach(() => {
  window.scrollTo = vi.fn<typeof window.scrollTo>();
  Element.prototype.scrollIntoView = vi.fn<Element["scrollIntoView"]>();
  window.matchMedia = () =>
    Object.assign(new EventTarget(), { matches: false }) as unknown as MediaQueryList;
});

type SeenAnswer = () => Response | Promise<Response>;

/** Opens the link of a guest. The answers of the rule updates come from the fixtures. */
async function setup(
  ruleChanges: RuleChangesView | null,
  { ready = true, onSeen }: { ready?: boolean; onSeen?: SeenAnswer } = {},
) {
  const app = testApp();
  const { slug } = await app.registerAnnex("harbor-lofts");
  const token = await app.invite(slug, "HL-48213");
  const browser = connectBrowser(app);
  const state = { ruleChanges, ready };
  browser.fail = async ({ url }) => {
    if (url === "/api/rule-changes/seen") return onSeen!();
    if (url !== "/api/invite") return null;
    const { body } = await app.call("GET", url, token);
    return Response.json({ ...body, ...state });
  };
  render(<GuestApp token={token} />);
  await screen.findByRole("heading", { level: 1 });
  return { browser, state };
}

const seen = (ruleChanges: RuleChangesView | null, status = 200): Response => {
  const body: SeenRuleChanges = { ruleChanges };
  if (status === 200) return Response.json(body);
  const error = { code: "rule_changes_moved", message: "The list changed.", details: body };
  return Response.json({ error }, { status });
};

const notice = (name: string) => screen.getByRole("region", { name });
const noNotice = () => expect(screen.queryByRole("region")).toBeNull();
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
/** The texts of the error elements: one of the notice and one of the start screen. */
const alerts = () => screen.getAllByRole("alert").map(({ textContent }) => textContent);
const startTitle = () => screen.getByRole("heading", { level: 1, name: /Six questions/ });

describe("the text of the notice", () => {
  test.each<[Since, string]>([
    [{ channel: "message", date: "2026-12-28" }, "Since your link was created on December 28."],
    [{ channel: "update", date: "2027-01-04" }, "Since our update on January 4."],
    [{ channel: "page", date: "2027-01-04" }, "Since you last checked on January 4."],
    [{ channel: "migration", date: "2027-01-02" }, "Since January 2."],
  ])("names the starting point %o", async (since, text) => {
    await setup(changesView([QUIET_HOURS], { since }));
    expect(within(notice("One house rule changed.")).getByText(text)).toBeTruthy();
  });

  test("the date does not depend on the time zone of the browser", async () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    await setup(changesView([QUIET_HOURS], { since: { channel: "update", date: "2027-01-01" } }));
    expect(screen.getByText("Since our update on January 1.")).toBeTruthy();
    vi.unstubAllEnvs();
  });

  test("shows the new text, the old text and the paragraph, in the order of the screen", async () => {
    await setup(changesView([QUIET_HOURS, PARKING]));
    const region = notice("Two house rules changed.");
    const [quiet, parking] = within(region).getAllByRole("listitem");
    expect(quiet!.textContent).toBe(
      "NoiseQuiet hours are 9:00 PM to 8:00 AM every day." +
        "Before: Quiet hours are 10:00 PM to 8:00 AM every day.",
    );
    expect(within(quiet!).getByText("9:00 PM").tagName).toBe("STRONG");
    expect(within(quiet!).getByText("10:00 PM").tagName).toBe("DEL");
    expect(parking!.textContent).toContain("In full now: The building has 8 parking spots");
    expect(region.textContent).toMatch(/changed\.Since your link.*Noise.*Parking.*Got it/);
    // The notice is above the heading, and it starts the screen for a screen reader.
    expect(region.compareDocumentPosition(startTitle())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(document.activeElement!.textContent).toBe("Two house rules changed.");
    expect(alerts()).toEqual(["", ""]);
  });

  test("a new rule and a rule that is gone have a label, and no old text", async () => {
    await setup(changesView([NEW_RULE, GONE_RULE]));
    const [added, removed] = screen.getAllByRole("listitem").map(({ textContent }) => textContent);
    expect(added).toBe("AmenitiesNew rule: The roof terrace is closed on Mondays for cleaning.");
    expect(removed).toBe("Deposits and damagesNo longer a rule: Lost key cards cost $25 each.");
  });

  test("a context that is equal to the rule does not show", async () => {
    const now = {
      ...NEW_RULE.now!,
      context: "The roof terrace is closed on Mondays for cleaning.",
    };
    await setup(changesView([{ before: null, now }]));
    expect(screen.getAllByText(/The roof terrace is closed/)).toHaveLength(1);
  });

  test("the title has a word for ten changes and a number for more", async () => {
    const many = Array.from({ length: 11 }, (_, index) => ({
      before: null,
      now: { ...NEW_RULE.now!, ruleKey: `rule ${index}` },
    }));
    const { state } = await setup(changesView(many.slice(1)), { ready: false });
    expect(notice("Ten house rules changed.")).toBeTruthy();
    state.ruleChanges = changesView(many);
    click("Try again");
    expect(await screen.findByRole("region", { name: "11 house rules changed." })).toBeTruthy();
  });

  test("more than five changes need one action to show all", async () => {
    await setup(changesView(SEVEN_CHANGES));
    const region = within(notice("Seven house rules changed."));
    expect(region.getAllByRole("listitem")).toHaveLength(5);
    click("Show all 7 changes");
    expect(region.getAllByRole("listitem")).toHaveLength(7);
    expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
    expect(document.activeElement).toBe(region.getAllByRole("listitem")[5]);
  });

  test("five changes show without this action", async () => {
    await setup(changesView(SEVEN_CHANGES.slice(0, 5)));
    expect(within(screen.getByRole("region")).getAllByRole("listitem")).toHaveLength(5);
    expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
  });
});

describe("the screens of the notice", () => {
  test("no change gives no notice, and the heading has the focus", async () => {
    await setup(null);
    noNotice();
    expect(document.activeElement).toBe(startTitle());
  });

  test("the screen without a ready quiz has the notice, its rules link and its action", async () => {
    await setup(changesView([QUIET_HOURS]), { ready: false, onSeen: () => seen(null) });
    expect(screen.getByRole("heading", { name: "The quiz is not ready yet." })).toBeTruthy();
    expect(notice("One house rule changed.")).toBeTruthy();
    click("Read the house rules");
    await screen.findByRole("heading", { name: "Harbor Lofts — House Rules" });
    click("Back to the start");
    await screen.findByRole("heading", { name: "The quiz is not ready yet." });
    click("Got it");
    await waitFor(noNotice);
    expect(screen.getByRole("heading", { name: "The quiz is not ready yet." })).toBeTruthy();
  });

  test("a quiz that stops to be ready at the start keeps the notice", async () => {
    const { browser } = await setup(changesView([QUIET_HOURS]));
    browser.fail = () =>
      Response.json({ error: { code: "quiz_not_ready", message: "" } }, { status: 503 });
    click("Start the quiz");
    await screen.findByRole("heading", { name: "The quiz is not ready yet." });
    expect(notice("One house rule changed.")).toBeTruthy();
  });

  test("the start screen has one link to the house rules, and a way back to the notice", async () => {
    await setup(changesView([QUIET_HOURS]));
    click("Read the house rules");
    await screen.findByRole("heading", { name: "Harbor Lofts — House Rules" });
    noNotice();
    click("Back to the start");
    expect(await screen.findByRole("region", { name: "One house rule changed." })).toBeTruthy();
  });
});

describe("the action of the notice", () => {
  test("sends the fingerprint one time, and the notice goes away", async () => {
    let answer!: (response: Response) => void;
    const { browser } = await setup(changesView([QUIET_HOURS, PARKING]), {
      onSeen: () => new Promise<Response>((resolve) => (answer = resolve)),
    });
    click("Got it");
    fireEvent.click(await screen.findByRole("button", { name: "Saving…" }));
    await act(async () => answer(seen(null)));
    noNotice();
    expect(browser.requests.filter(({ method }) => method === "POST")).toEqual([
      { method: "POST", url: "/api/rule-changes/seen", body: { fingerprint: "list of 2" } },
    ]);
    expect(document.activeElement).toBe(startTitle());
    // The link of the start screen is there again.
    expect(screen.getByRole("button", { name: "Read the house rules" })).toBeTruthy();
  });

  test.each([200, 409])(
    "a new list in the answer %i takes the place of the old one",
    async (status) => {
      const next = changesView([QUIET_HOURS, PARKING], { fingerprint: "new list" });
      const { browser } = await setup(changesView([QUIET_HOURS]), {
        onSeen: () => seen(next, status),
      });
      click("Got it");
      await screen.findByRole("region", { name: "Two house rules changed." });
      expect(alerts()).toEqual(["", ""]);
      expect(document.activeElement!.textContent).toBe("Two house rules changed.");

      click("Got it");
      await waitFor(() => expect(browser.count("POST", /seen$/)).toBe(2));
      expect(browser.requests.at(-1)!.body).toEqual({ fingerprint: "new list" });
    },
  );

  test("a 409 without a list closes the notice", async () => {
    await setup(changesView([QUIET_HOURS]), { onSeen: () => seen(null, 409) });
    click("Got it");
    await waitFor(noNotice);
  });

  test("a lost connection keeps the notice and says what to do", async () => {
    await setup(changesView([QUIET_HOURS]), { onSeen: lostConnection });
    click("Got it");
    expect(await screen.findByText("Check your internet connection and try again.")).toBeTruthy();
    expect(notice("One house rule changed.").textContent).toContain("Got it");
  });

  test("a late answer does not move a guest who started the quiz", async () => {
    let answer!: (response: Response) => void;
    await setup(changesView([QUIET_HOURS]), {
      onSeen: () => new Promise<Response>((resolve) => (answer = resolve)),
    });
    click("Got it");
    click("Start the quiz");
    await screen.findByRole("img", { name: "Question 1 of 6" });
    const [option] = screen.getByRole("group").querySelectorAll("input");
    option!.focus();
    await act(async () => answer(seen(null)));
    expect(document.activeElement).toBe(option);
  });
});
