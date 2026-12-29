import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import {
  createAttempt,
  saveAnswer,
  submitAttempt,
  viewAttempt,
  viewInvite,
} from "../attempts/attempts.ts";
import type { Dependencies } from "../dependencies.ts";
import { AppError } from "../errors.ts";
import { authenticateInvite, type Invite } from "../invites/invites.ts";
import {
  answerSchema,
  bearerToken,
  createAttemptSchema,
  parseBody,
  parseInput,
  positionSchema,
  uuidSchema,
} from "./requests.ts";

type GuestEnv = { Variables: { invite: Invite } };

/** The routes behind the invite link. The invite token identifies the building and the booking. */
export function guestRoutes({ db, config, now }: Dependencies): Hono<GuestEnv> {
  const routes = new Hono<GuestEnv>();

  const requireInvite = createMiddleware<GuestEnv>(async (c, next) => {
    const token = bearerToken(c);
    if (token === null) throw new AppError(401, "invalid_invite", "This invite link is not valid.");
    c.set("invite", authenticateInvite(db, now(), token));
    await next();
  });
  routes.use("/invite", requireInvite);
  routes.use("/attempts/*", requireInvite);

  routes.get("/invite", (c) => c.json(viewInvite(db, config.quiz, now(), c.get("invite"))));

  routes.post("/attempts", async (c) => {
    const { retake } = await parseBody(c, createAttemptSchema);
    const invite = c.get("invite");
    const { attemptId, created } = createAttempt(db, config.quiz, now(), invite, { retake });
    return c.json(viewAttempt(db, now(), invite, attemptId), created ? 201 : 200);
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
