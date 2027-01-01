import uinaf, { env, ignorePatterns } from "@uinaf/oxlint-config/vite-plus";
import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      build: "vp pack",
      check: "vp check",
      test: { command: "vp test run", dependsOn: ["build"] },
      "node-pin": "node scripts/check-node-pin.ts",
      ready: { command: [], dependsOn: ["check", "node-pin", "test"] },
    },
  },

  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["node_modules/**", "dist/**", "test/fixtures/**"],
  },

  pack: {
    entry: [
      "src/cli.ts",
      "src/rulecheck.ts",
      "src/plugincheck.ts",
      "src/transform.ts",
      "src/opencode-provider.ts",
      "src/skill-evidence.ts",
      "src/run-check.ts",
    ],
    unbundle: true,
    platform: "node",
    format: ["esm"],
    fixedExtension: false,
    dts: false,
    sourcemap: false,
  },

  fmt: {
    ignorePatterns: ["dist/**", "test/fixtures/**", "pnpm-lock.yaml"],
  },

  lint: {
    extends: [uinaf],
    env,
    ignorePatterns: [...ignorePatterns, "dist/**", "test/fixtures/**"],
    rules: {
      "anti-slop/no-runtime-typeof": "off",
      "anti-slop/no-unknown-parameters": "off",
      "anti-slop/require-safety-comment-for-type-assertion": "off",
      "quality/no-known-value-widening": "off",
      "quality/no-conditional-empty-object-spread": "off",
      "quality/no-unsafe-dictionary-type": "off",
      "quality/no-object-parameters": "off",
      "no-console": "off",
      "quality/no-unknown-returns": "off",
      "typescript/no-unsafe-return": "off",
      "typescript/no-unsafe-member-access": "off",
      "typescript/no-unsafe-type-assertion": "off",
      "typescript/no-unsafe-assignment": "off",
      "typescript/no-unsafe-call": "error",
    },
    overrides: [
      {
        files: ["test/trials.test.ts"],
        rules: { "typescript/no-unsafe-call": "off" },
      },
    ],
  },

  staged: {
    "*": "vp check --fix",
  },
});
