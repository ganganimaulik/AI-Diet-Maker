import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "whatsapp-worker.js",
    "src/lib/compile-prompt.js",
    "src/lib/ingredient-library.js",
    "src/lib/ingredient-store.js",
    "src/lib/compute-config-hash.js",
    "src/lib/models.js",
    "src/lib/plan-cache.js",
    "src/lib/gemini.js",
    "src/lib/generation-runner.js",
    "src/lib/verify-plan.js",
    "src/lib/ai-complete.js",
    "src/lib/agent-tools.js",
    "src/lib/agent-complete.js",
    "src/lib/agent-prompt.js",
    "src/lib/agent-proposals.js",
    "src/lib/chat-turns.js",
    "src/lib/chat-turn-runner.js",
    "src/lib/builder-ops.js",
    "src/lib/verification-runner.js",
    "scripts/**",
    ".wwebjs_auth/**",
  ]),
]);

export default eslintConfig;
