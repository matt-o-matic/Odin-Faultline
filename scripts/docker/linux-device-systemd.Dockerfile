FROM ubuntu:24.04

ARG FAULTLINE_TEST_AMD64_RUNTIME=false

ENV container=docker
ENV DEBIAN_FRONTEND=noninteractive

RUN if [ "$FAULTLINE_TEST_AMD64_RUNTIME" = "true" ]; then \
      dpkg --add-architecture amd64; \
      sed -i '/^Components:/a Architectures: arm64' \
        /etc/apt/sources.list.d/ubuntu.sources; \
      printf '%s\n' \
        'deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] http://archive.ubuntu.com/ubuntu noble main universe restricted multiverse' \
        'deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] http://archive.ubuntu.com/ubuntu noble-updates main universe restricted multiverse' \
        'deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] http://archive.ubuntu.com/ubuntu noble-backports main universe restricted multiverse' \
        'deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] http://security.ubuntu.com/ubuntu noble-security main universe restricted multiverse' \
        > /etc/apt/sources.list.d/ubuntu-amd64.list; \
    fi \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      dbus \
      dbus-user-session \
      openssl \
      socat \
      sudo \
      systemd \
      systemd-sysv \
      util-linux \
    && if [ "$FAULTLINE_TEST_AMD64_RUNTIME" = "true" ]; then \
      apt-get install -y --no-install-recommends \
        libc6:amd64 \
        libstdc++6:amd64; \
    fi \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 1001 --shell /bin/bash faultline \
    && printf 'faultline ALL=(root) NOPASSWD: ALL\n' \
      > /etc/sudoers.d/faultline-e2e \
    && chmod 0440 /etc/sudoers.d/faultline-e2e

RUN systemctl mask \
      dev-hugepages.mount \
      sys-fs-fuse-connections.mount \
      systemd-remount-fs.service

STOPSIGNAL SIGRTMIN+3

CMD ["/sbin/init"]
