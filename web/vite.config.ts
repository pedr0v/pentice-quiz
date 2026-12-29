import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
  root: path("."),
  plugins: [react()],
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
