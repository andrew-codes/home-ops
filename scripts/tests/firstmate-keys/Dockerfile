# One image for every stand-in: real OpenSSH and Ansible, and PowerShell for the Windows ones.
FROM mcr.microsoft.com/powershell:lts-debian-bookworm
ENV LANG=C.UTF-8 LC_ALL=C.UTF-8
RUN apt-get update -qq \
  && apt-get install -y -qq --no-install-recommends ansible-core git iproute2 lsof libatomic1 openssh-client openssh-server procps python3 sudo >/dev/null \
  && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
  && mkdir -p /run/sshd \
  && ln -s "$(command -v pwsh)" /usr/local/bin/powershell
# For the PBS deploy, which the rehearsal runs through Yarn and Nx.
COPY --from=node:26.15.1-bookworm /usr/local/bin/node /usr/local/bin/node
