FROM backlog-agent-runner-base

COPY claude.ts /opt/agent/fake-agent/
RUN rm /usr/local/bin/claude \
  && printf '#!/bin/sh\nexec node /opt/agent/fake-agent/claude.ts "$@"\n' > /usr/local/bin/claude \
  && chmod 755 /usr/local/bin/claude
