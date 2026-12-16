/**
 * The Kubernetes node name. Workloads pin to it (`kubernetes.io/hostname:
 * k8s-main` in deployments/ and the local PV node affinity), so it is fixed
 * rather than derived from the environment name.
 */
const nodeHostname = "k8s-main"

/**
 * Proxmox guest ID of the k8s-main VM. The IP-derived ID (10.2.0.144 -> 20144)
 * belongs to the old LXC container, and guest IDs are unique on a Proxmox host,
 * so the VM takes the same number behind a `1`. The container was destroyed on
 * 2026-12-15, but its backups still carry that number.
 */
const vmIdFromIp = (ip: string): string => `1${ip.split(".").slice(1).join("")}`

export { nodeHostname, vmIdFromIp }
