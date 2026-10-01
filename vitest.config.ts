import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: [
            "apps/control-plane/src/**/*.unit.test.ts",
            "apps/control-plane/tests/unit/**/*.test.ts",
            "apps/web/src/**/*.test.ts",
            "packages/*/src/**/*.unit.test.ts",
            "scripts/**/*.unit.test.ts"
          ]
        }
      },
      {
        test: {
          name: "contract",
          environment: "node",
          include: [
            "apps/control-plane/tests/contract/**/*.test.ts",
            "packages/contracts/tests/**/*.test.ts"
          ]
        }
      },
      {
        test: {
          name: "integration",
          environment: "node",
          // Files bind fixed loopback ports (var/config/ports.json);
          // files must not run concurrently.
          fileParallelism: false,
          hookTimeout: 30000,
          testTimeout: 60000,
          include: [
            "apps/control-plane/tests/integration/**/*.test.ts",
            "packages/*/tests/integration/**/*.test.ts"
          ]
        }
      },
      {
        test: {
          name: "live",
          environment: "node",
          hookTimeout: 30000,
          testTimeout: 180000,
          include: ["evals/tests/**/*.test.ts"]
        }
      }
    ]
  }
});
