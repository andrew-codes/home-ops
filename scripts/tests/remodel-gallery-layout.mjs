// Opens the remodel gallery in headless Chrome and checks its layout below the shared site
// bar. Started by remodel-gallery-layout.test.sh, which serves the page:
//
//   node remodel-gallery-layout.mjs <chrome> <gallery url>
//
// The served captures need an album "Game room" holding "photo.jpg" and "tour.stream.json",
// and an album "Long" with enough photos to scroll at 1280x800.

import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const [chromePath, base] = process.argv.slice(2)
const profile = mkdtempSync(join(tmpdir(), "gallery-layout-"))
const chrome = spawn(
  chromePath,
  [
    "--headless",
    "--remote-debugging-pipe",
    "--no-first-run",
    `--user-data-dir=${profile}`,
    // Keeps the run off the network: the video's player and thumbnail are on Cloudflare Stream.
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], timeout: 120_000 },
)
const exited = new Promise((resolve) => chrome.on("exit", resolve))
const pending = new Map()
exited.then(() =>
  pending.forEach(({ reject }) => reject(new Error("Chrome exited"))),
)
// Without a handler, a pipe error from a stopped Chrome ends node before the line above reports it.
chrome.stdio.slice(3).forEach((pipe) => pipe.on("error", () => {}))

// Chrome fails every request still waiting for a connection when a network interface comes or
// goes on this computer, as one does when another test starts a container. A page load that
// lost a request is repeated.
let dropped = false

// The debugging pipe carries JSON messages, each ended by a NUL byte.
let session
let lastId = 0
let buffer = ""
chrome.stdio[4].setEncoding("utf8").on("data", (chunk) => {
  buffer += chunk
  const messages = buffer.split("\0")
  buffer = messages.pop()
  messages.map(JSON.parse).forEach(({ id, result, error, params }) => {
    if (params?.errorText === "net::ERR_NETWORK_CHANGED") dropped = true
    const call = pending.get(id)
    if (!call) return
    pending.delete(id)
    if (error) call.reject(new Error(error.message))
    else call.resolve(result)
  })
})
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++lastId
    pending.set(id, { resolve, reject })
    chrome.stdio[3].write(
      JSON.stringify({ id, method, params, sessionId: session }) + "\0",
    )
  })

const evaluate = async (expression) => {
  const { result, exceptionDetails } = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
  })
  if (exceptionDetails)
    throw new Error(exceptionDetails.exception?.description ?? expression)
  return result.value
}
const loaded = async (what, expression) => {
  const deadline = Date.now() + 10_000
  while (!dropped && !(await evaluate(expression))) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return !dropped
}

const resize = (width, height) =>
  send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width <= 720,
  })
const open = async (hash, ready) => {
  for (let attempt = 0; attempt < 20; attempt++) {
    await send("Page.navigate", { url: "about:blank" })
    dropped = false
    await send("Page.navigate", { url: base + hash })
    const complete = await loaded(
      `the shared bar and ${hash}`,
      `!!document.getElementById("site-nav") && ${ready}`,
    )
    if (complete) return
  }
  throw new Error(`the network kept changing while loading ${hash}`)
}
const VIEWER_OPEN = `!document.getElementById("lightbox").hidden`
const tiles = (count) =>
  `document.querySelectorAll("#folders .tile, #grid .tile").length === ${count}`

// Every edge the checks compare, after two frames so that observers of a new size have run.
const measure = async () => {
  await send("Runtime.evaluate", {
    expression:
      "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
    awaitPromise: true,
  })
  return evaluate(`(() => {
    const box = (selector) => {
      const element = document.querySelector(selector)
      const { top, right, bottom, left } = element.getBoundingClientRect()
      const x = (left + right) / 2, y = (top + bottom) / 2
      const hit = document.elementFromPoint(x, y)
      return { top, right, bottom, left, x, y, onTop: element.contains(hit) }
    }
    const { clientWidth, scrollHeight } = document.documentElement
    return {
      width: clientWidth, height: innerHeight, pageHeight: scrollHeight,
      site: box("#site-nav"), header: box(".bar"), tree: box("#tree"), main: box("main"),
      name: box("#lb-name"), close: box("#lb-close"), download: box("#lb-download"),
    }
  })()`)
}

let passed = 0
let failed = 0
const check = (name, ok, detail) => {
  if (ok) passed++
  else failed++
  console.log(`${ok ? "ok   " : "FAIL "} ${name}`)
  if (!ok) console.log(`      ${JSON.stringify(detail)}`)
}
const near = (a, b) => Math.abs(a - b) <= 1
const usable = (m, button) =>
  button.onTop &&
  button.bottom > button.top &&
  button.top >= m.site.bottom &&
  button.left >= 0 &&
  button.right <= m.width

const checkViewer = async (size, kind, hash) => {
  await open(hash, VIEWER_OPEN)
  const m = await measure()
  check(`${size}: a ${kind}'s Close is below the bar`, usable(m, m.close), m)
  check(`${size}: a ${kind}'s title is below the bar`, m.name.onTop, m)
  if (kind === "photo")
    check(
      `${size}: Download original is below the bar`,
      usable(m, m.download),
      m,
    )
  const click = { x: m.close.x, y: m.close.y, button: "left", clickCount: 1 }
  await send("Input.dispatchMouseEvent", { type: "mousePressed", ...click })
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...click })
  check(
    `${size}: clicking there closes the ${kind}`,
    !(await evaluate(VIEWER_OPEN)),
    m,
  )
}

const run = async () => {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" })
  session = (await send("Target.attachToTarget", { targetId, flatten: true }))
    .sessionId
  await send("Network.enable")

  for (const [width, height] of [
    [1280, 800],
    [390, 844],
  ]) {
    const size = `${width}x${height}`
    await resize(width, height)
    for (const [view, hash, count] of [
      ["the top level", "#/", 2],
      ["an album", "#/Game%20room/", 2],
    ]) {
      await open(hash, tiles(count))
      const m = await measure()
      const start = width > 720 ? m.tree.right : 0
      check(
        `${size}: ${view} fills the space beside the sidebar`,
        near(m.main.left, start) && near(m.main.right, m.width),
        m,
      )
      check(
        `${size}: ${view} is no taller than the window`,
        m.pageHeight <= m.height,
        m,
      )
    }
    await checkViewer(size, "photo", "#/Game%20room/photo.jpg")
    await checkViewer(size, "video", "#/Game%20room/tour.stream.json")
  }

  await resize(1280, 800)
  await open("#/Game%20room/photo.jpg", VIEWER_OPEN)
  await resize(390, 844)
  const narrowed = await measure()
  check(
    "Close stays below the bar when it wraps under an open viewer",
    usable(narrowed, narrowed.close),
    narrowed,
  )

  await resize(1280, 800)
  await open("#/Long/", tiles(60))
  for (const [where, y] of [
    ["the middle", 600],
    ["the end", 1e6],
  ]) {
    await evaluate(`scrollTo(0, ${y})`)
    const m = await measure()
    check(
      `scrolled to ${where}: the title row, then the album list, follow the bar`,
      near(m.header.top, m.site.bottom) &&
        near(m.tree.top, m.header.bottom) &&
        near(m.tree.bottom, m.height),
      m,
    )
  }
}

try {
  await run()
} catch (error) {
  check("the run finished", false, error.message)
}
chrome.kill()
await exited
// Chrome's helper processes can still be writing here for a moment after it exits.
rmSync(profile, { recursive: true, force: true, maxRetries: 10 })
console.log(`${passed} passed, ${failed} failed`)
process.exitCode = failed ? 1 : 0
