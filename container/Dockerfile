FROM node:26.15.1-bookworm-slim@sha256:7aca44a7e957ff8170d0ea1fcfdc4c5828cd31927abd829007d4e5b668ad207e

ARG SKILLCHECK_VERSION

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git jq python3 ripgrep \
  && rm -rf /var/lib/apt/lists/*

RUN npm install --global \
    "@uinaf/agent-plugin-stuff@${SKILLCHECK_VERSION}" \
    "promptfoo@^0.123.1" \
    "@anthropic-ai/claude-agent-sdk@^0.3.281" \
    "@openai/codex-sdk@^0.156.1" \
  && npm cache clean --force

# SAFETY: fail the build if npm skipped an SDK's optional platform binary; nested promptfoo copies would otherwise mask it until runtime.
RUN root="$(npm root --global)" arch="$(node -p process.arch)" \
  && for pkg in "@anthropic-ai/claude-agent-sdk @anthropic-ai/claude-agent-sdk-linux-$arch" \
    "@openai/codex-sdk @openai/codex-linux-$arch"; do \
    set -- $pkg; \
    test -d "$root/$1/node_modules/$2" || test -d "$root/$2" \
      || { echo "missing $2 for $1; rebuild with --no-cache" >&2; exit 1; }; \
  done

COPY agent-wrapper.sh /usr/local/libexec/skillcheck/agent-wrapper.sh
RUN find "$(npm root --global)" -type f \( -path "*/codex-linux-*/bin/codex" -o -path "*/claude-agent-sdk-linux-*/claude" \) \
    -exec sh -c 'mv "$1" "$1.real" && cp /usr/local/libexec/skillcheck/agent-wrapper.sh "$1" && chmod 755 "$1"' _ {} \; \
  && test -n "$(find "$(npm root --global)" -path "*/codex-linux-*/bin/codex.real" -print -quit)" \
  && test -n "$(find "$(npm root --global)" -path "*/claude-agent-sdk-linux-*/claude.real" -print -quit)"

COPY openrouter-judge.sh /usr/local/bin/skillcheck-openrouter
COPY openrouter.mjs /usr/local/lib/node_modules/@uinaf/agent-plugin-stuff/openrouter.mjs

RUN chmod 755 /usr/local/bin/skillcheck-openrouter \
  && useradd --create-home --uid 1002 agent \
  && install -d -m 700 /srv /var/lib/skillcheck/promptfoo \
  && install -d -m 755 /etc/skillcheck/codex \
  && git config --system --add safe.directory '*'

ENV SKILLCHECK_ISOLATED=1 \
  SKILLCHECK_AGENT_UID=1002 \
  SKILLCHECK_AGENT_GID=1002 \
  CODEX_HOME=/etc/skillcheck/codex \
  PROMPTFOO_CONFIG_DIR=/var/lib/skillcheck/promptfoo

WORKDIR /srv/work
ENTRYPOINT ["skillcheck"]
