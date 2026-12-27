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

/**
 * The Proxmox node the k8s-main VM is meant to run on, once `move-node` has moved it there
 * (src/provision/move-node.yml). Terraform's target_node names it. Until the move, the VM is
 * on pve-next, and a different target plans an in-place update that the provider sends as a
 * live migration of the running VM, so `provision` refuses unless the VM is on this node.
 */
const vmNode = "pve-node-2"

/**
 * The ID of the Ubuntu cloud-image template on vmNode, which pve-prepare builds there. A clone
 * needs its template on the node it runs on, and a template's disk sits on that node's local
 * storage, so pve-next's template cannot serve vmNode. The ID must be free in the cluster;
 * pve-prepare refuses it when another guest holds it.
 */
const vmTemplateId = "9001"

export { nodeHostname, vmIdFromIp, vmNode, vmTemplateId }
