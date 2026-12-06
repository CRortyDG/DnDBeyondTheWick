import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // `npm run coverage` turns this on; scripts/coverage-check.mjs reads coverage/coverage-final.json.
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}", "worker/**/*.ts"],
      exclude: ["**/*.d.ts"],
      reporter: ["json", "json-summary", "text-summary"],
      reportsDirectory: "coverage",
    },
  },
});
