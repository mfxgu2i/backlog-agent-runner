# build context は、対象プロジェクトの package.json と package-lock.json のあるディレクトリ
FROM backlog-agent-runner-base

ENV npm_config_cache=/opt/npm-cache
COPY package.json package-lock.json /tmp/project/
RUN cd /tmp/project \
  && npm ci \
  && rm -rf /tmp/project \
  && chmod -R a+rwX /opt/npm-cache /home/agent
