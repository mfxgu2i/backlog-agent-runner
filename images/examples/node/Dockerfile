# package.json と package-lock.json を、この Dockerfile と同じディレクトリに置く
FROM node:22-trixie-slim AS node

FROM backlog-agent-runner-base
RUN rm -rf /usr/local/lib/node_modules/npm
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm

ENV npm_config_cache=/opt/npm-cache
COPY package.json package-lock.json /tmp/project/
RUN cd /tmp/project \
  && npm ci \
  && rm -rf /tmp/project \
  && chmod -R a+rwX /opt/npm-cache /home/agent
