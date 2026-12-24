import type { UnifiSession } from "./session"

// DHCP reservations of the Network application: the `rest/user` records of the clients it
// has seen carry `use_fixedip` and `fixed_ip`. Only the fields used here are typed; every
// write sends just the fields it changes, which the controller merges into the record.
const base = "/proxy/network/api/s/default"

interface UnifiKnownClient {
  _id: string
  mac: string
  name?: string
  hostname?: string
  use_fixedip?: boolean
  fixed_ip?: string
  network_id?: string
  [key: string]: unknown
}

interface Envelope<T> {
  data: T[]
}

const listKnownClients = async (
  session: UnifiSession,
): Promise<UnifiKnownClient[]> =>
  (await session.get<Envelope<UnifiKnownClient>>(`${base}/rest/user`)).data

/** Reserves `address` for a known client on a network. */
const reserveAddress = async (
  session: UnifiSession,
  clientId: string,
  reservation: { address: string; networkId: string },
): Promise<void> => {
  await session.put(`${base}/rest/user/${clientId}`, {
    use_fixedip: true,
    fixed_ip: reservation.address,
    network_id: reservation.networkId,
  })
}

export type { UnifiKnownClient }
export { listKnownClients, reserveAddress }
