// Only for the oracles; `bun test` runs everything in test/.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["oracles/**/*.oracle.ts"] },
});
