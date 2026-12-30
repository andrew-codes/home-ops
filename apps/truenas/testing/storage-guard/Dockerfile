# The lab of src/deploy/__tests__/storage-guard.test.ts: Debian, as TrueNAS is,
# with the real nft and ansible-playbook.
FROM debian:trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ansible-core iproute2 iputils-ping nftables python3 sudo \
  && rm -rf /var/lib/apt/lists/*
