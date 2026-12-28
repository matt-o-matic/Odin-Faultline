FROM node:22-bookworm-slim AS build

RUN apt-get update \
    && apt-get install --yes --no-install-recommends \
      ca-certificates \
      g++ \
      libtss2-dev \
      libtss2-tcti-swtpm0 \
      make \
      python3 \
      swtpm \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace

COPY package.json package-lock.json ./
COPY apps/agent-cli/package.json apps/agent-cli/package.json
COPY apps/console/package.json apps/console/package.json
COPY apps/desktop/package.json apps/desktop/package.json
COPY apps/mobile/package.json apps/mobile/package.json
COPY packages/agent-runtime/package.json packages/agent-runtime/package.json
COPY packages/broker-client/package.json packages/broker-client/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/device-lifecycle/package.json packages/device-lifecycle/package.json
COPY packages/installer-core/package.json packages/installer-core/package.json
COPY packages/local-manager/package.json packages/local-manager/package.json
COPY packages/platform-crypto/package.json packages/platform-crypto/package.json
COPY packages/platform-crypto-native/package.json packages/platform-crypto-native/package.json
COPY packages/platform-paths/package.json packages/platform-paths/package.json
COPY services/agent-host/package.json services/agent-host/package.json
COPY services/broker/package.json services/broker/package.json
COPY services/developer-agent/package.json services/developer-agent/package.json
COPY services/lifecycle-runner/package.json services/lifecycle-runner/package.json
COPY services/monitor-agent/package.json services/monitor-agent/package.json
COPY services/portal-host/package.json services/portal-host/package.json
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY . .
RUN npm run build -w @faultline/platform-crypto-native
RUN native=/workspace/packages/platform-crypto-native/build/Release \
    && triplet="$(gcc -dumpmachine)" \
    && for library in \
      libtss2-esys.so.0 \
      libtss2-sys.so.1 \
      libtss2-mu.so.0 \
      libtss2-rc.so.0 \
      libtss2-tctildr.so.0 \
      libtss2-tcti-device.so.0 \
      libtss2-tcti-swtpm.so.0; do \
        cp "/usr/lib/$triplet/$library" "$native/$library"; \
      done

FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install --yes --no-install-recommends \
      ca-certificates \
      swtpm \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
COPY --from=build /workspace /workspace

CMD ["bash", "scripts/docker/run-linux-tpm-conformance.sh"]
