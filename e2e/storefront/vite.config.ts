import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const publicUrl = process.env.E2E_STOREFRONT_URL;
const root = fileURLToPath(new URL(".", import.meta.url));

const storefront = fileURLToPath(new URL("../../packages/storefront/src/", import.meta.url));

export default defineConfig({
  root,
  resolve: { alias: { "@monei-js/saleor": `${storefront}index.ts` } },
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: true,
    allowedHosts: publicUrl ? ["storefront", new URL(publicUrl).hostname] : ["storefront"],
    fs: { allow: [root, storefront] },
    proxy: {
      "/graphql/": {
        target: "http://saleor-api.saleor.test:8000",
        changeOrigin: true,
      },
    },
  },
});
