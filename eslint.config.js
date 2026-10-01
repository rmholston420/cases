// @ts-check
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/coverage/**",
      "**/out/**",
      "var/**",
      "evals/private/**",
      "deploy/containers/**"
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" }
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }
      ],
      "no-console": ["error", { allow: ["warn", "error"] }],
      eqeqeq: ["error", "always"],
      "no-restricted-syntax": [
        "error",
        {
          selector: "NewExpression[callee.name=/^(Buffer)$/]",
          message:
            "Use typed identifiers and validated buffers; avoid raw Buffer construction at trust boundaries."
        }
      ]
    }
  },
  {
    // CommonJS config files (dependency-cruiser rules) use module.exports.
    files: ["**/*.cjs"],
    languageOptions: {
      sourceType: "commonjs",
      globals: {
        module: "readonly",
        exports: "readonly",
        require: "readonly",
        process: "readonly"
      }
    }
  },
  {
    // Executable entrypoints (bootstrap scripts, server start, live eval
    // runners) legitimately write to stdout/stderr for operator visibility.
    files: [
      "scripts/**/*",
      "evals/runners/**/*",
      "apps/control-plane/src/start.ts",
      "apps/control-plane/tests/**/*"
    ],
    rules: {
      "no-console": "off"
    }
  },
  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    languageOptions: {
      parserOptions: { project: "./apps/web/tsconfig.json" }
    }
  },
  prettier
);
