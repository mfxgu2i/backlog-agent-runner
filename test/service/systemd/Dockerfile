FROM node:26-trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends git systemd systemd-sysv dbus dbus-user-session libpam-systemd \
  && rm -rf /var/lib/apt/lists/*
RUN useradd --create-home --uid 1500 runner
CMD ["/sbin/init"]
