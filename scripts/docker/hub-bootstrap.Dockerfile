FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install --yes --no-install-recommends \
      apache2 \
      ca-certificates \
      certbot \
      curl \
      docker-compose-v2 \
      docker.io \
      iproute2 \
      openssl \
      python3-minimal \
      shellcheck

COPY deploy/ubuntu /workspace/deploy/ubuntu
COPY package.json package-lock.json /release-fixture/
COPY deploy/docker /release-fixture/deploy/docker
COPY deploy/ubuntu /release-fixture/deploy/ubuntu

CMD ["sleep", "infinity"]
