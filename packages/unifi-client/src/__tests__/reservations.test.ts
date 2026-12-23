import { listKnownClients, reserveAddress } from "../reservations"
import type { UnifiSession } from "../session"

// Intent: HOO-529 part form-cluster. unifi:node-address-apply and the cluster check read and
// write the controller's DHCP reservations: the records of `rest/user` with use_fixedip and fixed_ip.
describe("DHCP reservations", () => {
  test("reads the known clients, reserved or not, from rest/user", async () => {
    const get = jest.fn(async () => ({
      data: [
        {
          _id: "a1",
          mac: "aa:bb:cc:00:00:01",
          name: "pve-next",
          use_fixedip: true,
          fixed_ip: "192.0.2.5",
        },
        { _id: "a2", mac: "aa:bb:cc:00:00:02", hostname: "node-b" },
      ],
    }))

    const clients = await listKnownClients({ get } as unknown as UnifiSession)

    expect(get).toHaveBeenCalledWith("/proxy/network/api/s/default/rest/user")
    expect(clients.map((client) => client.mac)).toEqual([
      "aa:bb:cc:00:00:01",
      "aa:bb:cc:00:00:02",
    ])
  })

  test("writes the reservation of one client and nothing else about it", async () => {
    const put = jest.fn(async () => ({ data: [] }))

    await reserveAddress({ put } as unknown as UnifiSession, "a2", {
      address: "192.0.2.6",
      networkId: "net1",
    })

    expect(put).toHaveBeenCalledWith(
      "/proxy/network/api/s/default/rest/user/a2",
      { use_fixedip: true, fixed_ip: "192.0.2.6", network_id: "net1" },
    )
  })
})
