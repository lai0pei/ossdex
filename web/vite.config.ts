import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

// `npm run dev` proxies /api and /mcp to OSSDEX_API_URL (read from the repo-root .env or web/.env),
// defaulting to the local server. Example: OSSDEX_API_URL=https://ossdex.julian.space
export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, "..", "OSSDEX_"), ...loadEnv(mode, ".", "OSSDEX_") };
  const target = (env.OSSDEX_API_URL || "http://127.0.0.1:8200").replace(/\/+$/, "");
  const proxy = { target, changeOrigin: true, secure: true };
  return {
    plugins: [react()],
    server: { port: 5173, proxy: { "/api": proxy, "/mcp": proxy } },
  };
});
