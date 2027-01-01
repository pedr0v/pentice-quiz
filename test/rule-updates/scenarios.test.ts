import { expect, test } from "vitest";
import type { AnnexBuilding } from "../../eval/sets.ts";
import { replaced, ruleUpdatesApp } from "../support/rule-updates.ts";

/*
 * Each scenario is one edit of an annex file, with fixed audiences and no model. It names the
 * bookings that must have a pending update.
 */

const FACTS = (value: "yes" | "no") => ({ hasCar: value, hasPet: value, hasChildren: value });
const STAY = { arrivalDate: "2026-06-10", departureDate: "2026-06-20" };

/** The seven bookings. Only the first four can have an update. */
async function setup(annex: AnnexBuilding) {
  const app = await ruleUpdatesApp(annex);
  await app.book("ALL-YES", { ...STAY, ...FACTS("yes") });
  await app.book("ALL-NO", { ...STAY, ...FACTS("no") });
  await app.book("UNKNOWN", STAY);
  // The link of this guest expires before the change, and the guest has a car only.
  const expiresAt = "2026-06-01T12:00:30Z";
  await app.book("EXPIRED-LINK", { ...STAY, ...FACTS("no"), hasCar: "yes", expiresAt });
  await app.book("STAY-OVER", { departureDate: "2026-05-31", ...FACTS("yes") });
  await app.book("NO-DATES-REVOKED", FACTS("yes"));
  expect((await app.ops("POST", "/api/invites/6/revoke")).status).toBe(200);
  return app;
}

const NOBODY: string[] = [];
const EVERYONE = ["ALL-NO", "ALL-YES", "EXPIRED-LINK", "UNKNOWN"];
const CAR = ["ALL-YES", "EXPIRED-LINK", "UNKNOWN"];
const PET_OR_CHILDREN = ["ALL-YES", "UNKNOWN"];

const swap = (before: string, after: string) => (text: string) => replaced(text, before, after);
const PARKING_ITEMS = /(- The building has \*\*8[^]*?)(- Street parking[^]*?)(?=\n## )/;

type Scenario = [name: string, annex: AnnexBuilding, edit: (text: string) => string, who: string[]];

const SCENARIOS: Scenario[] = [
  ["the garage price", "harbor-lofts", swap("$18 per night", "$22 per night"), CAR],
  ["the quiet hours", "harbor-lofts", swap("**10:00 PM to 8:00 AM**", "9 PM to 8 AM"), EVERYONE],
  [
    "the garage price and the gym hours",
    "harbor-lofts",
    (text) => swap("6:00 AM to 11:00 PM", "7:00 AM to 11:00 PM")(swap("$18", "$22")(text)),
    EVERYONE,
  ],
  [
    "the rule on towed cars is gone",
    "harbor-lofts",
    swap("- A car parked in the garage without a booking is towed at the owner's expense.\n", ""),
    CAR,
  ],
  [
    "a new parking rule",
    "harbor-lofts",
    swap("## Smoking and pets", "- No spot is for a truck.\n\n## Smoking and pets"),
    CAR,
  ],
  [
    "the letter case of the Wi-Fi name",
    "harbor-lofts",
    swap("HarborLofts-Guest", "Harborlofts-guest"),
    EVERYONE,
  ],
  [
    "the rule on service animals",
    "harbor-lofts",
    swap("sent before arrival", "sent 2 days before"),
    EVERYONE,
  ],
  [
    "the order of the parking rules",
    "harbor-lofts",
    (text) => text.replace(PARKING_ITEMS, "$2\n$1"),
    NOBODY,
  ],
  ["no bold text", "harbor-lofts", (text) => text.replaceAll("**", ""), NOBODY],
  ["numbers in place of bullets", "harbor-lofts", (text) => text.replace(/^- /gm, "1. "), NOBODY],
  ["the title", "harbor-lofts", swap("# Harbor Lofts — House Rules", "# Harbor Lofts"), NOBODY],
  ["the introduction", "harbor-lofts", swap("24-unit building", "30-unit building"), NOBODY],
  ["the name of a section", "harbor-lofts", swap("## Noise", "## Quiet hours"), NOBODY],
  [
    "a rule in another section",
    "harbor-lofts",
    (text) =>
      swap(
        "## Amenities\n\n",
        "## Amenities\n\n- Parties and events are not allowed in any unit or on the roof terrace.\n",
      )(
        swap(
          "- Parties and events are not allowed in any unit or on the roof terrace.\n",
          "",
        )(text),
      ),
    NOBODY,
  ],
  ["the weight of a dog", "pine-court", swap("15 kg", "10 kg"), PET_OR_CHILDREN],
  [
    "the age at the pool",
    "pine-court",
    swap("Children under 12", "Children under 14"),
    PET_OR_CHILDREN,
  ],
  [
    "the age of a guest alone",
    "pine-court",
    swap("Guests under 18", "Guests under 21"),
    PET_OR_CHILDREN,
  ],
  ["the day of the pool", "pine-court", swap("on Mondays", "on Tuesdays"), EVERYONE],
  ["the price of a second car", "pine-court", swap("$12 per night", "$15 per night"), CAR],
  ["other line wraps", "pine-court", (text) => text.replace(/(?<=\S)\n(?=[^\n#])/g, " "), NOBODY],
  [
    "the dog fee and the second car",
    "pine-court",
    (text) => swap("$30 per stay", "$35 per stay")(swap("$12 per night", "$15 per night")(text)),
    CAR,
  ],
];

test.each(SCENARIOS)("%s (%s)", async (_, annex, edit, who) => {
  const app = await setup(annex);
  expect(edit(app.original)).not.toBe(app.original);
  await app.publish(edit(app.original));
  await app.book("NEW", { ...STAY, ...FACTS("yes") });

  // Before the review, each booking with a stay that is not over waits, and nobody gets an update.
  expect(await app.updates()).toMatchObject({
    waiting: who.length === 0 ? [] : EVERYONE,
    ready: [],
  });
  await app.decideAll();
  expect(await app.updates()).toMatchObject({ review: [], waiting: [] });
  expect(await app.pending()).toEqual(who);
});
