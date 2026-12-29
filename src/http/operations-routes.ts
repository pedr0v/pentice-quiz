import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { expireAttempts } from "../attempts/attempts.ts";
import { moveBuilding, refreshBuilding, registerBuilding } from "../buildings/register.ts";
import { type Building, findBuilding, getBuilding, listBuildings } from "../db/buildings.ts";
import { listActiveQuestions } from "../db/questions.ts";
import { MIN_QUIZ_LENGTH } from "../domain/selection.ts";
import type { Dependencies } from "../dependencies.ts";
import { AppError } from "../errors.ts";
import { requestGeneration } from "../generation/run.ts";
import { createInvite, listInvites, revokeInvite } from "../invites/invites.ts";
import { listJobs } from "../jobs/queue.ts";
import { listGuestResults } from "../operations/guest-results.ts";
import { listMissedQuestions } from "../operations/missed-questions.ts";
import {
  listGenerationRuns,
  listQuestionBank,
  retireQuestion,
} from "../operations/question-bank.ts";
import {
  bearerToken,
  createInviteSchema,
  generationSchema,
  guestPageSchema,
  idSchema,
  listJobsSchema,
  missedQuestionsSchema,
  parseBody,
  parseInput,
  retireQuestionSchema,
  runPageSchema,
  slugSchema,
  sourceSchema,
} from "./requests.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The routes for operations and the front desk. One shared token protects them. */
export function operationsRoutes(deps: Dependencies): Hono {
  const { db, config, now } = deps;
  const routes = new Hono();

  const requireOpsToken = createMiddleware(async (c, next) => {
    if (config.opsToken === undefined) {
      const message = "The operations routes are off. Set OPS_TOKEN to use them.";
      throw new AppError(503, "ops_token_not_configured", message);
    }
    const token = bearerToken(c);
    if (token === null || !isSameToken(token, config.opsToken)) {
      throw new AppError(401, "invalid_ops_token", "The operations token is missing or wrong.");
    }
    await next();
  });
  routes.use("/buildings/*", requireOpsToken);
  routes.use("/invites/*", requireOpsToken);
  routes.use("/questions/*", requireOpsToken);
  routes.use("/jobs", requireOpsToken);

  const getBuildingBySlug = (slug: string): Building => {
    const building = findBuilding(db, parseInput(slugSchema, slug));
    if (!building) throw new AppError(404, "unknown_building", "This building does not exist.");
    return building;
  };

  const viewBuilding = (building: Building) => {
    const activeQuestions = listActiveQuestions(db, building.currentDocumentId).length;
    return {
      slug: building.slug,
      name: building.name,
      sourceUrl: building.sourceUrl,
      lastCheckedAt: building.lastCheckedAt,
      rulesChangedAt: building.rulesChangedAt,
      activeQuestions,
      ready: activeQuestions >= MIN_QUIZ_LENGTH,
    };
  };

  routes.get("/buildings", (c) => c.json({ buildings: listBuildings(db).map(viewBuilding) }));

  routes.post("/buildings", async (c) => {
    const { url } = await parseBody(c, sourceSchema);
    const { building, created } = await registerBuilding(deps, url);
    return c.json(viewBuilding(building), created ? 201 : 200);
  });

  routes.post("/buildings/:slug/refresh", async (c) => {
    const { id } = getBuildingBySlug(c.req.param("slug"));
    await refreshBuilding(deps, id, { skipsCooldown: true });
    return c.json(viewBuilding(getBuilding(db, id)));
  });

  routes.put("/buildings/:slug/source", async (c) => {
    const { id } = getBuildingBySlug(c.req.param("slug"));
    const { url } = await parseBody(c, sourceSchema);
    return c.json(viewBuilding(await moveBuilding(deps, id, url)));
  });

  routes.get("/buildings/:slug/invites", (c) => {
    const building = getBuildingBySlug(c.req.param("slug"));
    expireAttempts(db, now());
    return c.json({ invites: listInvites(db, now(), building.id) });
  });

  routes.post("/buildings/:slug/invites", async (c) => {
    const building = getBuildingBySlug(c.req.param("slug"));
    const { guestRef, ...input } = await parseBody(c, createInviteSchema);
    const expiresAt = input.expiresAt ?? new Date(now().getTime() + config.inviteTtlDays * DAY_MS);
    if (expiresAt <= now()) {
      throw new AppError(400, "invalid_request", "The expiry must be in the future.");
    }
    const { id, token } = createInvite(db, now(), { buildingId: building.id, guestRef, expiresAt });
    // A browser does not send the fragment (#) to a server, so no access log holds the token.
    const url = `${config.publicBaseUrl}/q#${token}`;
    return c.json({ id, guestRef, expiresAt: expiresAt.toISOString(), url }, 201);
  });

  routes.post("/invites/:id/revoke", (c) => {
    const id = parseInput(idSchema, c.req.param("id"));
    revokeInvite(db, now(), id);
    return c.json({ id, state: "revoked" });
  });

  routes.get("/buildings/:slug/attempts", (c) => {
    const building = getBuildingBySlug(c.req.param("slug"));
    expireAttempts(db, now());
    const page = parseInput(guestPageSchema, c.req.query());
    return c.json(listGuestResults(db, building.id, page));
  });

  routes.get("/buildings/:slug/missed-questions", (c) => {
    const building = getBuildingBySlug(c.req.param("slug"));
    const options = parseInput(missedQuestionsSchema, c.req.query());
    return c.json(
      listMissedQuestions(db, building.id, {
        ...options,
        minAnswers: config.quiz.missedMinAnswers,
      }),
    );
  });

  routes.get("/buildings/:slug/questions", (c) => {
    const building = getBuildingBySlug(c.req.param("slug"));
    return c.json({ questions: listQuestionBank(db, building.currentDocumentId) });
  });

  routes.post("/questions/:id/retire", async (c) => {
    const id = parseInput(idSchema, c.req.param("id"));
    const { reason } = await parseBody(c, retireQuestionSchema);
    retireQuestion(deps, id, reason);
    return c.json({ id, retired: true });
  });

  routes.get("/buildings/:slug/generations", (c) => {
    const building = getBuildingBySlug(c.req.param("slug"));
    const page = parseInput(runPageSchema, c.req.query());
    return c.json(listGenerationRuns(db, building.id, page));
  });

  routes.post("/buildings/:slug/generations", async (c) => {
    const { currentDocumentId: documentId } = getBuildingBySlug(c.req.param("slug"));
    const { strategy } = await parseBody(c, generationSchema);
    const queued = requestGeneration(deps, { documentId, strategy });
    // The job is pending in both cases, so the caller reads GET /api/jobs.
    return c.json({ strategy, queued }, 202);
  });

  routes.get("/jobs", (c) => {
    const { status, building } = parseInput(listJobsSchema, c.req.query());
    const buildingId = building === undefined ? undefined : getBuildingBySlug(building).id;
    return c.json({ jobs: listJobs(db, { status, buildingId }) });
  });

  return routes;
}

/** The hashes have the same length, so the compare time does not depend on the token. */
function isSameToken(given: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}
