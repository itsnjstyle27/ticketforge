import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In development the SPA and the API share one origin through this proxy, exactly as they do in
// production behind Caddy: the refresh cookie (SameSite=Strict, path /api/v1/auth) just works and
// there is no CORS dance.
const api = process.env.VITE_API_PROXY ?? "http://localhost:4000";
// Override when 5173 is taken; keep CLIENT_ORIGIN in .env in step so socket CORS matches.
const port = Number(process.env.CLIENT_PORT ?? 5173);

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port,
    strictPort: true,
    proxy: {
      "/api": { target: api, changeOrigin: false },
      "/socket.io": { target: api, ws: true },
    },
  },
  build: {
    target: "es2022",
    sourcemap: true,
  },
});
