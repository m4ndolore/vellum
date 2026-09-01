import { defineConfig } from "vite";

// The web app talks to the local AI proxy (server/ai.mjs) on :8787.
// Proxying keeps the Anthropic key server-side and lets us later swap the
// proxy target for Anymouse's AI Gateway without touching the front end.
export default defineConfig({
  server: {
    port: Number(process.env.VELLUM_WEB_PORT || 5178),
    proxy: {
      "/api": {
        // VELLUM_AI_PORT lets a second dev stack (or a test server on a spare
        // port) run beside the everyday one without editing tracked config.
        target: `http://localhost:${process.env.VELLUM_AI_PORT || 8787}`,
        changeOrigin: true,
      },
    },
  },
});
