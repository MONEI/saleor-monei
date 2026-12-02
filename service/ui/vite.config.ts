import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  // This bundle runs entirely in the browser. Macaw's "use client" directives have no effect.
  build: { rolldownOptions: { checks: { moduleLevelDirective: false } } },
});
