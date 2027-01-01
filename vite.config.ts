import uinaf, { env, ignorePatterns } from "@uinaf/oxlint-config/vite-plus";
import { defineConfig } from "vite-plus";

const stableShell = {
  env: ["CI", "NODE_ENV"],
  untrackedEnv: ["INIT_CWD", "SHLVL"],
};

const graphInputs = [
  ".node-version",
  "package.json",
  "pnpm-lock.yaml",
  "tsconfig.json",
  "vite.config.ts",
];

export default defineConfig({
  run: {
    tasks: {
      format: {
        cache: {
          ...stableShell,
          input: [
            ...graphInputs,
            ".github/**",
            "docs/**",
            "scripts/**",
            "src/**",
            "test/**",
            "*.md",
          ],
        },
        command: "vp fmt --check",
      },
      lint: {
        cache: {
          ...stableShell,
          input: [...graphInputs, "scripts/**", "src/**", "test/**/*.ts"],
        },
        command: "vp lint",
      },
      pack: {
        cache: {
          ...stableShell,
          input: [...graphInputs, "src/**"],
          output: ["dist/**"],
        },
        command: "vp pack",
      },
      test: {
        cache: {
          ...stableShell,
          input: [...graphInputs, "dist/**", "src/**", "scripts/**", "docs/usage.md", "test/**"],
          output: [],
        },
        command: "vp test run --exclude test/consumer.test.ts",
        dependsOn: ["pack"],
      },
      consumer: {
        cache: {
          ...stableShell,
          input: [
            ...graphInputs,
            "CONTRIBUTING.md",
            "dist/**",
            "test/consumer.test.ts",
            "test/opencode.ts",
            "test/fixtures/clean/**",
          ],
          output: [],
        },
        command: "vp test run test/consumer.test.ts",
        dependsOn: ["pack"],
      },
      "node-pin": {
        cache: {
          ...stableShell,
          input: [".node-version", "container/Dockerfile", "scripts/check-node-pin.ts"],
          output: [],
        },
        command: "node scripts/check-node-pin.ts",
      },
      ready: {
        cache: false,
        command: 'node -e ""',
        dependsOn: ["consumer", "format", "lint", "node-pin", "test"],
      },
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
      "typescript/no-unsafe-return": "error",
      "typescript/no-unsafe-member-access": "error",
      "typescript/no-unsafe-type-assertion": "error",
      "typescript/no-unsafe-assignment": "error",
      "typescript/no-unsafe-call": "error",
    },
    overrides: [
      {
        files: ["test/**/*.ts"],
        rules: {
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-call": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-return": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
    ],
  },

  staged: {
    "*": "vp check --fix",
  },
});
