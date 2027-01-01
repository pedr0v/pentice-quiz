import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import {
  createAttempt,
  saveAnswer,
  submitAttempt,
  viewAttempt,
  viewHouseRules,
  viewInvite,
} from "../attempts/attempts.ts";
import type { Dependencies } from "../dependencies.ts";
import { AppError } from "../errors.ts";
import { repairQuestionBank } from "../generation/carry-over.ts";
import { authenticateInvite, type Invite } from "../invites/invites.ts";
import { markChangesSeen, viewRuleChanges } from "../rule-updates/updates.ts";
import {
  answerSchema,
  bearerToken,
  createAttemptSchema,
  parseBody,
  parseInput,
  positionSchema,
  seenChangesSchema,
  uuidSchema,
} from "./requests.ts";

type GuestEnv = { Variables: { invite: Invite } };

/** The routes behind the invite link. The invite token identifies the building and the booking. */
export function guestRoutes(deps: Dependencies): Hono<GuestEnv> {
  const { db, config, now } = deps;
  const routes = new Hono<GuestEnv>();

  const requireInvite = createMiddleware<GuestEnv>(async (c, next) => {
    const token = bearerToken(c);
    if (token === null) throw new AppError(401, "invalid_invite", "This invite link is not valid.");
    c.set("invite", authenticateInvite(db, now(), token));
    await next();
  });
  routes.use("/invite", requireInvite);
  routes.use("/rules", requireInvite);
  routes.use("/attempts/*", requireInvite);
  routes.use("/rule-changes/*", requireInvite);

  routes.get("/invite", (c) => {
    const invite = c.get("invite");
    const moment = now();
    // The guest sees the changes also if the quiz is not ready.
    return c.json({
      ...viewInvite(db, config.quiz, moment, invite),
      ...viewRuleChanges(db, moment, invite),
    });
  });

  routes.post("/rule-changes/seen", async (c) => {
    const { fingerprint } = await parseBody(c, seenChangesSchema);
    return c.json(markChangesSeen(db, now(), c.get("invite"), fingerprint));
  });

  routes.get("/rules", (c) => c.json(viewHouseRules(db, c.get("invite"))));

  routes.post("/attempts", async (c) => {
    const options = await parseBody(c, createAttemptSchema);
    const invite = c.get("invite");
    try {
      const { attemptId, created } = createAttempt(db, config.quiz, now(), invite, options);
      return c.json(viewAttempt(db, now(), invite, attemptId), created ? 201 : 200);
    } catch (error) {
      if (error instanceof AppError && error.code === "quiz_not_ready") {
        repairQuestionBank(deps, invite.buildingId);
      }
      throw error;
    }
  });

  routes.get("/attempts/:id", (c) => {
    const id = parseInput(uuidSchema, c.req.param("id"));
    return c.json(viewAttempt(db, now(), c.get("invite"), id));
  });

  routes.put("/attempts/:id/answers/:position", async (c) => {
    const id = parseInput(uuidSchema, c.req.param("id"));
    const position = parseInput(positionSchema, c.req.param("position"));
    const { optionIds } = await parseBody(c, answerSchema);
    saveAnswer(db, now(), c.get("invite"), id, { position, optionIds });
    return c.json({ position, selectedOptionIds: optionIds });
  });

  routes.post("/attempts/:id/submit", (c) => {
    const id = parseInput(uuidSchema, c.req.param("id"));
    submitAttempt(db, now(), c.get("invite"), id);
    return c.json(viewAttempt(db, now(), c.get("invite"), id));
  });

  return routes;
}
