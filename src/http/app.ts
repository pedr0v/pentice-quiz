import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { requestId } from "hono/request-id";
import { routePath } from "hono/route";
import { secureHeaders } from "hono/secure-headers";
import { queryOne } from "../db/database.ts";
import type { Dependencies } from "../dependencies.ts";
import { AppError } from "../errors.ts";
import { guestRoutes } from "./guest-routes.ts";
import { operationsRoutes } from "./operations-routes.ts";
import { WEB_FOLDER, webRoutes } from "./web-routes.ts";

const MAX_BODY_BYTES = 16 * 1024;

/** Creates the HTTP app from its dependencies. The tests call it without a network. */
export function createApp(deps: Dependencies, webFolder = WEB_FOLDER): Hono {
  const { db, log } = deps;
  const app = new Hono();

  app.use(requestId());
  app.use(logRequests(log));
  app.use(
    secureHeaders({
      // The pages load nothing from another server, so a script of a third party cannot run.
      contentSecurityPolicy: { defaultSrc: ["'self'"], frameAncestors: ["'none'"] },
    }),
  );
  app.use(
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: () => {
        throw new AppError(413, "body_too_large", "The body is too large.");
      },
    }),
  );
  app.use("/api/*", async (c, next) => {
    await next();
    // The answers of a guest must not stay in a shared cache.
    c.header("Cache-Control", "no-store");
  });

  app.get("/healthz", (c) => c.json({ status: "ok" }));
  app.get("/readyz", (c) => {
    try {
      queryOne(db, "SELECT 1");
      return c.json({ status: "ok" });
    } catch (cause) {
      throw new AppError(503, "database_unavailable", "The database does not answer.", { cause });
    }
  });

  app.route("/api", guestRoutes(deps));
  app.route("/api", operationsRoutes(deps));
  app.route("/", webRoutes(webFolder));

  app.notFound((c) =>
    errorResponse(c, new AppError(404, "not_found", "This route does not exist.")),
  );
  app.onError((error, c) => {
    if (error instanceof AppError) return errorResponse(c, error);
    log({ event: "unexpected_error", requestId: c.get("requestId"), error: error.stack });
    return errorResponse(c, new AppError(500, "internal_error", "An unexpected error occurred."));
  });
  return app;
}

function errorResponse(c: Context, error: AppError): Response {
  if (error.retryAfterSeconds !== undefined) {
    c.header("Retry-After", String(error.retryAfterSeconds));
  }
  const { code, message, details } = error;
  return c.json({ error: { code, message, details } }, error.status);
}

/** Logs the route pattern, not the URL and not the headers, so no token enters the log. */
function logRequests(log: Dependencies["log"]) {
  return createMiddleware(async (c, next) => {
    const startedAt = performance.now();
    await next();
    log({
      event: "request",
      requestId: c.get("requestId"),
      method: c.req.method,
      route: routePath(c, -1),
      status: c.res.status,
      durationMs: Math.round(performance.now() - startedAt),
    });
  });
}
