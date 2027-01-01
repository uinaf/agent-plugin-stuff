ARG NODE_VERSION
FROM node:${NODE_VERSION}-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214

ARG SKILLCHECK_VERSION
ARG OPENCODE_VERSION=2.6.7

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git jq python3 ripgrep \
  && rm -rf /var/lib/apt/lists/*

# SAFETY: npm can skip the script that selects OpenCode's platform binary; the version check then fails the build.
RUN npm install --global \
    "@uinaf/agent-plugin-stuff@${SKILLCHECK_VERSION}" \
    "@opencode/cli@${OPENCODE_VERSION}" \
    "promptfoo@^0.128.0" \
  && npm cache clean --force \
  && opencode --version | grep -F "${OPENCODE_VERSION}"

RUN useradd --create-home --uid 1002 agent \
  && install -d -m 700 /srv /var/lib/skillcheck/promptfoo \
  && git config --system --add safe.directory '*'

ENV SKILLCHECK_ISOLATED=1 \
  SKILLCHECK_AGENT_UID=1002 \
  SKILLCHECK_AGENT_GID=1002 \
  SKILLCHECK_OPENCODE_CONFIG=/etc/skillcheck/opencode.json \
  PROMPTFOO_CONFIG_DIR=/var/lib/skillcheck/promptfoo

WORKDIR /srv/work
ENTRYPOINT ["skillcheck"]
