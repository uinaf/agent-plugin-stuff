#!/bin/sh
set -eu
unset OPENROUTER_API_KEY
if [ "${1:-}" = --check ]; then
  cd "$(npm root --global)/@uinaf/agent-plugin-stuff"
  exec node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { loadApiProvider } from "promptfoo";
const model = "anthropic/claude-opus-5.5";
const config = { passthrough: { reasoning: { effort: "high" } } };
const provider = await loadApiProvider(`openrouter:${model}`, { options: { config }, env: { OPENROUTER_API_KEY: "probe" } });
assert.equal(provider.getApiKey(), "probe");
const { body } = await provider.getOpenAiBody("probe");
assert.equal(provider.getApiUrl(), "https://openrouter.ai/api/v1");
assert.equal(body.model, model);
assert.equal(body.reasoning?.effort, "high");
JS
fi
umask 077
mkdir /dev/shm/skillcheck-judge
IFS= read -r key
test -n "$key"
printf %s "$key" >/dev/shm/skillcheck-judge/key
unset key
umask 022
exec skillcheck "$@" </dev/null
