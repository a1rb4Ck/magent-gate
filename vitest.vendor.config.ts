import { defineConfig } from "vitest/config";

/** Tests that need the five kSuite servers built by `npm run vendor`. */
export default defineConfig({ test: { include: ["test/vendor/**/*.test.ts"], testTimeout: 60_000, hookTimeout: 60_000 } });
