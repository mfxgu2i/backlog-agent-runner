FROM backlog-agent-runner-base
RUN apt-get update \
  && apt-get install -y --no-install-recommends composer php-cli php-curl php-mbstring php-xml php-zip unzip \
  && rm -rf /var/lib/apt/lists/*
