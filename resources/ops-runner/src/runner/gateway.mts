import { createConnection } from "node:net"
import { text } from "node:stream/consumers"

// The forced command of one requester's SSH key: `gateway.mts <socket> <id>`.
// Standard input is one request; the client's own command line is ignored.
const [socket, requester] = process.argv.slice(2)
// PowerShell ends a piped line with CR LF.
const request = (await text(process.stdin)).replace(/\r?\n$/, "")

const connection = createConnection(socket, () =>
  connection.end(JSON.stringify({ requester, request })),
)
connection.on("error", () => {
  console.log(
    '{"protocol":"runner-job-approval-v1","state":"rejected","reason":"policy-unavailable"}',
  )
  process.exitCode = 1
})
connection.pipe(process.stdout)
