import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AppError } from "../errors.ts";

/** The output folder of `npm run build`. */
export const WEB_FOLDER = join(import.meta.dirname, "../../dist");

/** The guest page, the front desk pages and their files. The pages read all data from the API. */
export function webRoutes(folder: string): Hono {
  const routes = new Hono();
  if (!existsSync(folder)) {
    const notBuilt = () => {
      throw new AppError(503, "web_not_built", "The web pages do not exist. Run npm run build.");
    };
    for (const path of ["/", "/q", "/desk", "/desk/questions"]) routes.get(path, notBuilt);
    return routes;
  }

  const page = (file: string) =>
    serveStatic({
      root: folder,
      path: file,
      // The page names the current files, so a browser must always ask for it again.
      onFound: (_, c: Context) => c.header("Cache-Control", "no-cache"),
    });
  routes.get("/", (c) => c.redirect("/desk"));
  routes.get("/q", page("guest.html"));
  routes.get("/desk", page("desk.html"));
  routes.get("/desk/questions", page("desk.html"));
  routes.get(
    "/assets/*",
    serveStatic({
      root: folder,
      // The name of each file holds a hash of its content.
      onFound: (_, c: Context) => c.header("Cache-Control", "public, max-age=31536000, immutable"),
    }),
  );
  return routes;
}
