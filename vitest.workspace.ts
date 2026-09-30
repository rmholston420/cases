import { defineConfig } from "vitest/config";

export default [
  defineConfig({
    test: {
      name: "unit",
      environment: "node",
      passWithNoTests: true,
      include: [
        "apps/control-plane/src/**/*.unit.test.ts",
        "apps/control-plane/tests/unit/**/*.test.ts",
        "packages/*/src/**/*.unit.test.ts",
        "scripts/**/*.unit.test.ts"
      ]
    }
  }),
  defineConfig({
    test: {
      name: "contract",
      environment: "node",
      passWithNoTests: true,
      include: [
        "apps/control-plane/tests/contract/**/*.test.ts",
        "packages/contracts/tests/**/*.test.ts"
      ]
    }
  }),
  defineConfig({
    test: {
      name: "integration",
      environment: "node",
      passWithNoTests: true,
      hookTimeout: 30000,
      testTimeout: 60000,
      include: [
        "apps/control-plane/tests/integration/**/*.test.ts",
        "packages/*/tests/integration/**/*.test.ts"
      ]
    }
  }),
  defineConfig({
    test: {
      name: "live",
      environment: "node",
      passWithNoTests: true,
      hookTimeout: 30000,
      testTimeout: 180000,
      include: ["evals/tests/**/*.test.ts"]
    }
  })
];
