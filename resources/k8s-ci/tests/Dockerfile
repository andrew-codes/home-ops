# Stands in for the CI VM: Ubuntu 24.04 with systemd.
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv python3 python3-apt ca-certificates kmod iproute2 iptables openssh-server
CMD ["/sbin/init"]
