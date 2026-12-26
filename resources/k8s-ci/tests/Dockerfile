# Stands in for the CI VM: Ubuntu 24.04 with systemd.
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv python3 python3-apt ca-certificates kmod iproute2 iptables openssh-server
# A privileged container shares the Docker VM's binfmt_misc. On boot systemd-binfmt would flush every
# registration there and add only python3.12, which takes Rosetta and qemu from every other container.
RUN systemctl mask systemd-binfmt.service proc-sys-fs-binfmt_misc.automount proc-sys-fs-binfmt_misc.mount
CMD ["/sbin/init"]
