# A separate "server" for the live test: its own Docker daemon, reached over SSH with a password, like a fresh VPS.
FROM docker:29-dind
RUN apk add --no-cache openssh-server && ssh-keygen -A \
  && printf 'PermitRootLogin yes\nPasswordAuthentication yes\nAllowTcpForwarding yes\nAllowStreamLocalForwarding yes\n' > /etc/ssh/sshd_config.d/live.conf \
  && (grep -q '^Include /etc/ssh/sshd_config.d' /etc/ssh/sshd_config || echo 'Include /etc/ssh/sshd_config.d/*.conf' >> /etc/ssh/sshd_config) \
  && echo 'root:live-test-only' | chpasswd
ENV DOCKER_TLS_CERTDIR=
ENTRYPOINT ["sh", "-c", "/usr/sbin/sshd && exec dockerd-entrypoint.sh dockerd"]
