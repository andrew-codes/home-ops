import { chmodSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import path from "node:path"
import { readConfig } from "./policy.mts"
import { REQUEST_LIMIT } from "./protocol.mts"
import { Runner } from "./runner.mts"

// The service. It listens on a Unix socket only; who may connect is decided by
// the socket's group, and the one program in that group is the SSH gateway.
const configFile = process.argv[2]
const socket = path.join(readConfig(configFile).runtime, "runner.sock")
const runner = new Runner(configFile)

// A deploy restarts the service, so a new revision is on record before any
// request arrives.
try {
  runner.observePolicy()
} catch {
  // Every request reads the policy again and is refused the same way.
}

rmSync(socket, { force: true })
createServer({ allowHalfOpen: true }, (connection) => {
  let text = ""
  connection.setEncoding("utf8")
  connection.on("error", () => {})
  connection.setTimeout(10_000, () => connection.destroy())
  connection.on("data", (chunk) => {
    text += chunk
    if (text.length > 4 * REQUEST_LIMIT) connection.destroy()
  })
  connection.on("end", async () => {
    connection.setTimeout(0)
    try {
      const { requester, request } = JSON.parse(text)
      const reply = await runner.handle(String(requester), String(request))
      connection.end(`${JSON.stringify(reply)}\n`)
    } catch {
      connection.destroy()
    }
  })
}).listen(socket, () => {
  chmodSync(socket, 0o660)
  console.log(JSON.stringify({ event: "listening" }))
})
