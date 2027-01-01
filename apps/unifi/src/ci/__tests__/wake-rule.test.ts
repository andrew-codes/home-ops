// Intent (the captain's ask): the router check connects to the node only when
// the controller lists no client for it and no port is named, once, and reads
// the list at most six more times. Checked over every list of up to two rows.
import type { NodeRef } from "../config"
import { parseNodePort } from "../config"
import { observeRunner } from "../observe"
import { NODE, fakeController, fakeReach } from "../test-support/controller"
import { wakeNode } from "../wake"
import { SWITCH } from "../../storage/test-support/fixtures"

const at = { sw_mac: SWITCH, sw_port: 6 }
const identities = [
  { matches: true, row: { ip: NODE.address } },
  { matches: true, row: { hostname: NODE.hostname.toUpperCase() } },
  { matches: false, row: { ip: "10.9.0.99", hostname: "other" } },
]
const places = [at, { sw_mac: SWITCH }, { sw_port: 6 }, {}]
const rows = identities.flatMap(({ matches, row }) =>
  places.map((place) => ({
    matches,
    row: { mac: "02:00:00:00:00:40", ...row, ...place },
  })),
)
const lists = [
  [],
  ...rows.map((row) => [row]),
  ...rows.flatMap((first) => rows.map((second) => [first, second])),
]
const nodes: NodeRef[] = [NODE, { ...NODE, port: parseNodePort(`${SWITCH}/6`) }]

test("connects only for a node with no row and no named port", async () => {
  const controller = fakeController()
  const observed = await observeRunner(controller.session)
  const wrong: string[] = []
  for (const node of nodes) {
    for (const list of lists) {
      const clients = list.map(({ row }) => row)
      controller.state.clients = clients
      const reach = fakeReach()
      await wakeNode(controller.session, { ...observed, clients }, node, reach)
      const absent = !node.port && !list.some(({ matches }) => matches)
      if (
        reach.connected.length !== (absent ? 1 : 0) ||
        reach.pauses.length > 6
      ) {
        wrong.push(JSON.stringify({ port: node.port, clients }))
      }
    }
  }
  expect(wrong).toEqual([])
  expect(lists).toHaveLength(157)
})
