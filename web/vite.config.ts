import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/** The same page addresses as `src/http/web-routes.ts`, for `npm run dev:web`. */
const PAGES = new Map([
  ["/q", "/guest.html"],
  ["/desk", "/desk.html"],
  ["/desk/questions", "/desk.html"],
]);

const pageAddresses: Plugin = {
  name: "page-addresses",
  configureServer({ middlewares }) {
    middlewares.use((request, response, next) => {
      const { pathname, search } = new URL(request.url ?? "/", "http://localhost");
      if (pathname === "/") {
        response.writeHead(302, { location: "/desk" }).end();
        return;
      }
      const page = PAGES.get(pathname);
      if (page) request.url = page + search;
      next();
    });
  },
};

export default defineConfig({
  root: path("."),
  plugins: [react(), pageAddresses],
  build: {
    outDir: path("../dist"),
    emptyOutDir: true,
    // An inlined font would be a data URL, and the content policy does not permit one.
    assetsInlineLimit: 0,
    rolldownOptions: { input: { guest: path("guest.html"), desk: path("desk.html") } },
  },
  // `npm run dev:web` serves the pages and sends the API calls to the running app.
  server: { proxy: { "/api": "http://localhost:3000" } },
});
