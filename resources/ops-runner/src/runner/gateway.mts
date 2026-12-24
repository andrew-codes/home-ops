import { createConnection } from "node:net"
import { PROTOCOL, REQUEST_LIMIT } from "./protocol.mts"

// The forced command of one requester's SSH key: `gateway.mts <socket> <id>`.
// Standard input is one request; the client's own command line is ignored.
const [socket, requester] = process.argv.slice(2)

const refuse = (reason: string) =>
  console.log(JSON.stringify({ protocol: PROTOCOL, state: "rejected", reason }))

// Stops just past the limit, so a requester cannot fill the runner's memory.
// Two bytes over leaves room for the line end.
const chunks: Buffer[] = []
let size = 0
for await (const chunk of process.stdin) {
  chunks.push(chunk)
  size += chunk.length
  if (size > REQUEST_LIMIT + 2) break
}

if (size > REQUEST_LIMIT + 2) refuse("unsupported")
else {
  // PowerShell ends a piped line with CR LF.
  const request = Buffer.concat(chunks)
    .toString()
    .replace(/\r?\n$/, "")
  const connection = createConnection(socket, () =>
    connection.end(JSON.stringify({ requester, request })),
  )
  connection.on("error", () => {
    refuse("policy-unavailable")
    process.exitCode = 1
  })
  connection.pipe(process.stdout)
}
