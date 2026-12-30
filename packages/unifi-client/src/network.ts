import type { UnifiSession } from "./session"

// The controller API of the Network application behind a UDM, the same
// `/proxy/network/api/s/<site>` family the guest registrar already speaks.
// Ubiquiti's official Integration API can create a network (management
// UNMANAGED) but has no write for switch port profiles or port overrides in
// 11.1.61, so one session covers both here. Field names below are the ones the
// legacy API returns; only fields the callers use are typed, the rest is kept
// as is on every write.
const SITE = "default"
const base = `/proxy/network/api/s/${SITE}`

interface Envelope<T> {
  meta?: { rc?: string; msg?: string }
  data: T[]
}

interface UnifiNetwork {
  _id: string
  name: string
  purpose: string
  enabled?: boolean
  vlan_enabled?: boolean
  vlan?: number | string
  networkgroup?: string
  ip_subnet?: string
  [key: string]: unknown
}

interface UnifiPortProfile {
  _id: string
  name: string
  forward?: string
  native_networkconf_id?: string
  tagged_vlan_mgmt?: string
  isolation?: boolean
  attr_no_delete?: boolean
  [key: string]: unknown
}

interface PortOverride {
  port_idx: number
  portconf_id?: string
  [key: string]: unknown
}

/**
 * The configuration of a device, as `stat/device` returns it. The controller
 * answers HTTP 404 api.err.NotFound to a GET of `rest/device`: that path takes
 * only writes to one device (`rest/device/<id>`). Art-of-WiFi's UniFi API
 * client lists devices from `stat/device` and writes them to `rest/device/<id>`.
 */
interface UnifiDeviceConfig {
  _id: string
  mac: string
  name?: string
  model?: string
  type?: string
  /** `stat/device` also lists devices that are not adopted. */
  adopted?: boolean
  port_overrides?: PortOverride[]
  [key: string]: unknown
}

interface UnifiPortState {
  port_idx: number
  name?: string
  up?: boolean
  /** Negotiated link speed in Mbit/s (0 when the link is down). */
  speed?: number
  media?: string
  portconf_id?: string
  native_networkconf_id?: string
  is_uplink?: boolean
  [key: string]: unknown
}

/** The live state of a device, as the `stat/device` endpoint reports it. */
interface UnifiDeviceState {
  mac: string
  name?: string
  model?: string
  type?: string
  version?: string
  port_table?: UnifiPortState[]
  [key: string]: unknown
}

interface UnifiClientRecord {
  mac: string
  ip?: string
  name?: string
  hostname?: string
  network?: string
  sw_mac?: string
  sw_port?: number
  [key: string]: unknown
}

interface SysInfo {
  version: string
  build?: string
  name?: string
  [key: string]: unknown
}

const list = async <T>(session: UnifiSession, path: string): Promise<T[]> =>
  (await session.get<Envelope<T>>(`${base}/${path}`)).data

const create = async <T>(
  session: UnifiSession,
  path: string,
  body: unknown,
): Promise<T> => {
  const [created] = (await session.post<Envelope<T>>(`${base}/${path}`, body))
    .data
  if (!created) {
    throw new Error(`The controller created nothing for ${path}.`)
  }
  return created
}

const getSysInfo = async (session: UnifiSession): Promise<SysInfo> => {
  const [info] = await list<SysInfo>(session, "stat/sysinfo")
  return info
}

const listNetworks = (session: UnifiSession): Promise<UnifiNetwork[]> =>
  list<UnifiNetwork>(session, "rest/networkconf")

const createNetwork = (
  session: UnifiSession,
  network: Omit<UnifiNetwork, "_id">,
): Promise<UnifiNetwork> =>
  create<UnifiNetwork>(session, "rest/networkconf", network)

const updateNetwork = async (
  session: UnifiSession,
  id: string,
  patch: Partial<UnifiNetwork>,
): Promise<void> => {
  await session.put(`${base}/rest/networkconf/${id}`, patch)
}

const deleteNetwork = async (
  session: UnifiSession,
  id: string,
): Promise<void> => {
  await session.delete(`${base}/rest/networkconf/${id}`)
}

const listPortProfiles = (session: UnifiSession): Promise<UnifiPortProfile[]> =>
  list<UnifiPortProfile>(session, "rest/portconf")

const createPortProfile = (
  session: UnifiSession,
  profile: Omit<UnifiPortProfile, "_id">,
): Promise<UnifiPortProfile> =>
  create<UnifiPortProfile>(session, "rest/portconf", profile)

const updatePortProfile = async (
  session: UnifiSession,
  id: string,
  patch: Partial<UnifiPortProfile>,
): Promise<void> => {
  await session.put(`${base}/rest/portconf/${id}`, patch)
}

const deletePortProfile = async (
  session: UnifiSession,
  id: string,
): Promise<void> => {
  await session.delete(`${base}/rest/portconf/${id}`)
}

const listDeviceConfigs = (
  session: UnifiSession,
): Promise<UnifiDeviceConfig[]> =>
  list<UnifiDeviceConfig>(session, "stat/device")

const listDeviceStates = (session: UnifiSession): Promise<UnifiDeviceState[]> =>
  list<UnifiDeviceState>(session, "stat/device")

/**
 * Replaces the whole `port_overrides` list of a device. Callers pass the list
 * they read with every entry they do not own left untouched: the controller
 * replaces the list, it does not merge it.
 */
const setPortOverrides = async (
  session: UnifiSession,
  deviceId: string,
  portOverrides: PortOverride[],
): Promise<void> => {
  await session.put(`${base}/rest/device/${deviceId}`, {
    port_overrides: portOverrides,
  })
}

const listClients = (session: UnifiSession): Promise<UnifiClientRecord[]> =>
  list<UnifiClientRecord>(session, "stat/sta")

export type {
  PortOverride,
  SysInfo,
  UnifiClientRecord,
  UnifiDeviceConfig,
  UnifiDeviceState,
  UnifiNetwork,
  UnifiPortProfile,
  UnifiPortState,
}
export {
  SITE,
  createNetwork,
  createPortProfile,
  deleteNetwork,
  deletePortProfile,
  getSysInfo,
  listClients,
  listDeviceConfigs,
  listDeviceStates,
  listNetworks,
  listPortProfiles,
  setPortOverrides,
  updateNetwork,
  updatePortProfile,
}
