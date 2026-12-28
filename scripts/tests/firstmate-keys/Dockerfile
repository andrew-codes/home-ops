# One image for every stand-in: real OpenSSH and Ansible, and PowerShell for the Windows ones.
FROM mcr.microsoft.com/powershell:lts-debian-bookworm
ENV LANG=C.UTF-8 LC_ALL=C.UTF-8
RUN apt-get update -qq \
  && apt-get install -y -qq --no-install-recommends ansible-core git lsof openssh-client openssh-server python3 >/dev/null \
  && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
  && mkdir -p /run/sshd \
  && ln -s "$(command -v pwsh)" /usr/local/bin/powershell
