// Opens the remodel gallery in headless Chrome and checks its layout below the shared site
// bar, and that a visitor who comes back after a deploy gets the new files. Started by
// remodel-gallery-layout.test.sh, which serves the site from two folders this may write to:
//
//   node remodel-gallery-layout.mjs <chrome> <site url> <front folder> <gallery folder>
//
// The served captures need an album "Game room" holding "photo.jpg" and "tour.stream.json",
// and an album "Long" with enough photos to scroll at 1280x800.

import { spawn } from "node:child_process"
import { once } from "node:events"
import { appendFileSync, mkdtempSync, rmSync } from "node:fs"
import { createServer, request } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, join, resolve as absolute } from "node:path"
import { pipeline } from "node:stream"
import { setTimeout as wait } from "node:timers/promises"

const [chromePath, site, frontFiles, galleryFiles] = process.argv.slice(2)

// Visitors reach the site through Cloudflare, which tells browsers to keep every .js and .css
// file for four hours, whatever shorter time the site asks for. It leaves no-store as it is.
const edge = createServer(({ url, method, headers }, response) => {
  request(new URL(url, site), { method, headers }, (answer) => {
    // Chrome can drop a request before its answer arrives, and pipeline throws on a closed response.
    if (response.destroyed) return answer.destroy()
    const { pathname } = new URL(url, site)
    const kept = !/no-store/.test(answer.headers["cache-control"])
    if (kept && /\.(js|css)$/.test(pathname))
      answer.headers["cache-control"] = "max-age=14400"
    response.writeHead(answer.statusCode, answer.headers)
    pipeline(answer, response, () => {})
  })
    .on("error", () => response.destroy())
    .end()
})
await once(edge.listen(0, "127.0.0.1"), "listening")
const base = `http://127.0.0.1:${edge.address().port}/gallery/`

const profile = mkdtempSync(join(tmpdir(), "gallery-layout-"))
const chrome = spawn(
  chromePath.includes("/") ? absolute(chromePath) : chromePath,
  [
    "--headless",
    "--remote-debugging-pipe",
    "--no-first-run",
    `--user-data-dir=${profile}`,
    // Keeps the run off the network: the video's player and thumbnail are on Cloudflare Stream.
    "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
    "about:blank",
  ],
  {
    // Chrome binds a socket in its temporary folder and aborts when the path is over 107
    // characters. Relative to the folder it runs in, the path fits under a TMPDIR of any length.
    // A relative path to Chrome still counts from the folder the test was started in.
    cwd: tmpdir(),
    env: {
      ...process.env,
      TMPDIR: ".",
      PATH: process.env.PATH.split(delimiter)
        .map((folder) => absolute(folder))
        .join(delimiter),
    },
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    timeout: 120_000,
  },
)
const exited = new Promise((resolve) => chrome.on("exit", resolve))
const closed = new Promise((resolve) => chrome.on("close", resolve))
let chromeLog = ""
chrome.stderr.setEncoding("utf8").on("data", (chunk) => (chromeLog += chunk))
const pending = new Map()
// Without a handler, a pipe error from a stopped Chrome ends node before its exit is reported.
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
const open = async (address, ready) => {
  for (let attempt = 0; attempt < 20; attempt++) {
    await send("Page.navigate", { url: "about:blank" })
    dropped = false
    await send("Page.navigate", { url: new URL(address, base).href })
    const complete = await loaded(
      `the shared bar and ${address}`,
      `!!document.getElementById("site-nav") && ${ready}`,
    )
    if (complete) return
  }
  throw new Error(`the network kept changing while loading ${address}`)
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

// Changes every file a browser can keep, so that a page shows which version of each it used.
const deploy = (version) => {
  const mark = (name) =>
    `\ndocument.documentElement.style.setProperty("--${name}", "${version}")\n`
  appendFileSync(join(frontFiles, "nav.js"), mark("bar"))
  appendFileSync(join(frontFiles, "nav.css"), `\n:root{--styles:${version}}\n`)
  appendFileSync(join(galleryFiles, "app.js"), mark("script"))
  appendFileSync(
    join(galleryFiles, "style.css"),
    `\n:root{--styles:${version}}\n`,
  )
}
const checkReturningVisitor = async () => {
  const pages = [
    ["the landing page", "/", ["bar", "styles"]],
    ["the gallery", "#/", ["bar", "styles", "script"]],
  ]
  const visit = async (address, files) => {
    await open(address, `document.readyState === "complete"`)
    return evaluate(`${JSON.stringify(files)}.map((file) => file + " " +
      getComputedStyle(document.documentElement).getPropertyValue("--" + file))`)
  }
  deploy("old")
  for (const [, address, files] of pages) await visit(address, files)
  deploy("new")
  for (const [page, address, files] of pages) {
    const used = await visit(address, files)
    check(
      `a visitor who returns to ${page} after a deploy gets its new files`,
      used.every((file) => file.endsWith(" new")),
      used,
    )
  }
}

const run = async () => {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" })
  session = (await send("Target.attachToTarget", { targetId, flatten: true }))
    .sessionId
  await send("Network.enable")

  await checkReturningVisitor()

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
  // Not only the calls that wait when Chrome exits: a later one would wait forever.
  await Promise.race([
    run(),
    exited.then(() => Promise.reject(new Error("Chrome exited"))),
  ])
} catch (error) {
  check("the run finished", false, error.message)
  if (chrome.exitCode !== null || chrome.signalCode !== null) {
    // Chrome's launcher passes its last words on through another process, which can end after it.
    await Promise.race([closed, wait(5_000, undefined, { ref: false })])
    console.log(chromeLog)
  }
}
chrome.kill()
await exited
// A helper process that outlives Chrome keeps its pipes open, and node running.
chrome.stdio.slice(2).forEach((pipe) => pipe.destroy())
edge.close()
// Chrome's helper processes can still be writing here for a moment after it exits.
rmSync(profile, { recursive: true, force: true, maxRetries: 10 })
console.log(`${passed} passed, ${failed} failed`)
process.exitCode = failed ? 1 : 0
