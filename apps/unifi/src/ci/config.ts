import { MACBOOK_ENV, NODE_PORT_ENV } from "./settings"

const IPV4 =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/

const normalizeMac = (mac: string): string => mac.trim().toLowerCase()

/** Who may open a connection into the CI network. */
interface CiSources {
  macbook: string[]
  k8sMain: string[]
}

/** The new Proxmox node, as its 1Password item names it, or the port given by hand. */
interface NodeRef {
  address: string
  hostname: string
  port?: { switchMac: string; port: number } | undefined
}

const addresses = (label: string, value: string | undefined): string[] => {
  const ips = (value ?? "")
    .split(",")
    .map((ip) => ip.trim())
    .filter((ip) => ip !== "")
  if (ips.length === 0) {
    throw new Error(`${label} is empty. Set it to an IPv4 address.`)
  }
  for (const ip of ips) {
    if (!IPV4.test(ip)) {
      throw new Error(`${label} has "${ip}", which is not an IPv4 address.`)
    }
  }
  return ips
}

const parseCiSources = (input: {
  macbookIps: string | undefined
  k8sIp: string
}): CiSources => ({
  macbook: addresses(MACBOOK_ENV, input.macbookIps),
  k8sMain: addresses("k8s/ip", input.k8sIp),
})

const parseNodePort = (value: string | undefined): NodeRef["port"] => {
  if (!value) {
    return undefined
  }
  const match = /^((?:[0-9a-f]{2}:){5}[0-9a-f]{2})\/([1-9]\d*)$/.exec(
    normalizeMac(value),
  )
  if (!match) {
    throw new Error(
      `${NODE_PORT_ENV} must be <switch mac>/<port>, such as ac:8b:a9:00:00:01/3.`,
    )
  }
  return { switchMac: match[1] as string, port: Number(match[2]) }
}

export type { CiSources, NodeRef }
export { IPV4, normalizeMac, parseCiSources, parseNodePort }
