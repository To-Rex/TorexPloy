# A bare machine for the Kubernetes live test: systemd and sshd with a password, like a fresh VPS, and nothing of
# Kubernetes. The panel installs k3s on it over SSH. What is written here only stands in for what a VPS has and a
# container lacks: a disk that is not overlayfs, a machine id of its own, and the address of the test registry.
FROM debian:13-slim
ENV container=docker
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv dbus openssh-server curl ca-certificates iproute2 iputils-ping kmod procps \
 && rm -rf /var/lib/apt/lists/* \
 && systemctl mask systemd-udevd.service systemd-udev-trigger.service systemd-binfmt.service systemd-modules-load.service getty.target console-getty.service \
 && echo 'ReadKMsg=no' >> /etc/systemd/journald.conf \
 && printf 'PermitRootLogin yes\nPasswordAuthentication yes\nAllowTcpForwarding yes\n' > /etc/ssh/sshd_config.d/live.conf \
 && echo 'root:live-test-only' | chpasswd && systemctl enable ssh.service \
 # Pods mount volumes into each other: the root must be a shared mount, as it is on a real machine.
 && printf '[Unit]\nDefaultDependencies=no\nBefore=sysinit.target\n[Service]\nType=oneshot\nExecStart=/bin/mount --make-rshared /\n[Install]\nWantedBy=sysinit.target\n' > /etc/systemd/system/shared-mounts.service && systemctl enable shared-mounts.service \
 # k3s picks the systemd cgroup driver when it sees this variable, which does not work inside a container.
 && printf 'INVOCATION_ID=\n' > /etc/default/k3s && cp /etc/default/k3s /etc/default/k3s-agent \
 && mkdir -p /etc/rancher/k3s/config.yaml.d \
 # A runner's disk is nearly full by design; the kubelet would evict pods at its usual 15 %.
 && printf 'kubelet-arg+:\n  - "eviction-hard=imagefs.available<1%%,nodefs.available<1%%"\n  - "eviction-minimum-reclaim=imagefs.available=1%%,nodefs.available=1%%"\n' > /etc/rancher/k3s/config.yaml.d/10-live.yaml \
 && printf 'mirrors:\n  "kube-registry:5000":\n    endpoint:\n      - "http://kube-registry:5000"\n' > /etc/rancher/k3s/registries.yaml \
 && : > /etc/machine-id
# k3s refuses to keep its data on the overlay filesystem of a container.
VOLUME ["/var/lib/rancher", "/var/lib/kubelet", "/var/lib/cni", "/var/log"]
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
