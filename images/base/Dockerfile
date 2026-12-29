FROM node:26-trixie-slim

# GnuTLS 版の squid では、LLM の API への TLS の接続に失敗する
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git squid-openssl \
  && rm -rf /var/lib/apt/lists/*
RUN git config --system --add safe.directory '*'
RUN npm install -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@2.1.358 \
  && rm -rf /root/.npm
RUN mkdir -p /opt/agent/bin && cp /usr/local/bin/node /opt/agent/bin/node
RUN printf '#!/bin/sh\nexec /opt/agent/bin/node /opt/agent/src/container/run-agent.ts\n' > /usr/local/bin/run-agent \
  && chmod 755 /usr/local/bin/run-agent

WORKDIR /opt/agent
COPY package.json npm-shrinkwrap.json ./
RUN npm ci --omit=dev \
  && rm -rf /root/.npm
COPY images/base/mcp.json ./
COPY images/base/system-prompt.md images/base/project-search-prompt.md images/base/
COPY images/base/squid.conf images/base/llm-relay.conf images/base/
COPY --chmod=755 images/base/run-proxy images/base/wait-for-proxy /usr/local/bin/
COPY src/shared src/shared/
COPY src/container src/container/
RUN chmod -R u=rwX,go=rX /opt/agent

COPY images/base/skills /home/agent/.claude/skills/
RUN chmod -R u=rwX,go=rX /home/agent/.claude/skills \
  && chmod 1777 /home/agent /home/agent/.claude
ENV HOME=/home/agent DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
