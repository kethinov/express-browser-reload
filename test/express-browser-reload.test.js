const { after, before, describe, test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const express = require('express')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const path = require('node:path')
const playwright = require('playwright')
const { spawn } = require('node:child_process')
const browserReload = require('../express-browser-reload.js')

const defaultRoute = '/express-browser-reload.js'
const websocketGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const clientScript = fs.readFileSync(path.join(__dirname, '../reload-client.js'), 'utf8')

// which browsers the client script is exercised in; both were covered by the old playwright suite so both are kept here
const browsers = ['chromium', 'firefox']

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// spins up an express app with express-browser-reload attached to it, mirroring what the sample apps do
// port 0 lets the os pick a free port so the tests never collide with anything else running; a restarted server is handed the port its predecessor got so that open pages can find it again
// the harness tracks sockets itself so that servers created with skipDeletingConnections can still be shut down, and registering those listeners before express-browser-reload doubles as a regression test that it no longer clobbers listeners the app added first
function startServer (params, port = 0) {
  const app = express()
  const route = params?.route || defaultRoute

  // the query string stands in for the cache busting that people commonly add to script urls, which mustn't throw off which url the websocket connects to
  const page = (script) => `<!doctype html>
<html>
  <head>
    <title>express-browser-reload test app</title>
  </head>
  <body>
    <p>express-browser-reload test app</p>
    ${script}
  </body>
</html>`

  app.get('/', (req, res) => {
    res.type('text/html')
    res.send(page(`<script src="${route}?v=1"></script>`))
  })

  // adds the script only once the page has fully loaded, the way a tag manager or a dev toolbar might
  app.get('/late', (req, res) => {
    res.type('text/html')
    res.send(page(`<script>window.addEventListener('load', () => { const script = document.createElement('script'); script.src = '${route}'; document.body.append(script) })</script>`))
  })

  return new Promise((resolve, reject) => {
    const connections = new Set()
    const websockets = new Set()
    let onWebsocket
    const websocketConnected = new Promise((resolve) => { onWebsocket = resolve })

    const server = app.listen(port, () => {
      const port = server.address().port
      resolve({ server, port, baseUrl: `http://localhost:${port}`, websocketConnected, dropWebsockets, stop })
    })
    server.on('error', reject)
    server.on('connection', (connection) => {
      connections.add(connection)
      connection.on('close', () => connections.delete(connection))
    })
    server.on('upgrade', (request, socket) => {
      websockets.add(socket)
      onWebsocket()
    })

    browserReload(app, server, params)

    // cuts every websocket off without the server going anywhere, the way a network blip would
    function dropWebsockets () {
      for (const websocket of websockets) websocket.destroy()
      websockets.clear()
    }

    function stop () {
      return new Promise((resolve) => {
        server.close(resolve)
        for (const connection of connections) connection.destroy()
        connections.clear()
        dropWebsockets()
      })
    }
  })
}

// starts a server with nothing but express-browser-reload listening for upgrades, which is how most apps use it
function startBareServer (params) {
  const app = express()
  app.get('/', (req, res) => res.send('ok'))
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve({ server, port: server.address().port }))
    browserReload(app, server, params)
  })
}

// sends a raw request so that headers node's own clients won't send, or wouldn't send this way, can be tested, and resolves with the first chunk the server sends back
function rawRequest (port, request) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, 'localhost', () => socket.write(request))
    socket.setTimeout(10000, () => reject(new Error('timed out waiting for a response')))
    socket.once('error', reject)
    socket.once('data', (data) => resolve({ socket, data }))
  })
}

// resolves with the first chunk a socket receives, or with undefined if it stays quiet for the given time
function firstChunkWithin (socket, ms) {
  return Promise.race([
    new Promise((resolve) => socket.once('data', resolve)),
    delay(ms).then(() => undefined)
  ])
}

// performs a websocket handshake by hand so the protocol can be checked without a browser in the way
function openWebsocket (port, { path = defaultRoute, headers = {} } = {}) {
  const key = crypto.randomBytes(16).toString('base64')
  const requestHeaders = {
    Host: `localhost:${port}`,
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Key': key,
    'Sec-WebSocket-Version': '13',
    ...headers
  }
  for (const [name, value] of Object.entries(requestHeaders)) if (value === undefined) delete requestHeaders[name]

  const request = `GET ${path} HTTP/1.1\r\n${Object.entries(requestHeaders).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`

  // a successful handshake is followed by the boot id frame, which can arrive in a separate chunk, so data is gathered until both are in
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0)
    const socket = net.connect(port, 'localhost', () => socket.write(request))
    socket.setTimeout(10000, () => reject(new Error('timed out waiting for a handshake response')))
    socket.once('error', reject)
    socket.on('data', function gather (chunk) {
      data = Buffer.concat([data, chunk])
      const headerEnd = data.indexOf('\r\n\r\n')
      if (headerEnd === -1) return
      const response = data.subarray(0, headerEnd + 4).toString('latin1')
      const frame = data.subarray(headerEnd + 4)
      if (response.startsWith('HTTP/1.1 101 ') && (frame.length < 2 || frame.length < 2 + frame[1])) return
      socket.off('data', gather)
      socket.setTimeout(0)
      resolve({ socket, key, response, frame })
    })
  })
}

// splits the boot id frame the server sends after the handshake into its parts
function readBootIdFrame (frame) {
  return { opcodeByte: frame[0], length: frame[1], payload: frame.subarray(2, 2 + frame[1]).toString() }
}

// resolves once the server has closed the socket from its end, or with 'hung' if it never does
function closedWithin (socket, ms) {
  return Promise.race([
    new Promise((resolve) => socket.once('close', () => resolve('closed'))),
    delay(ms).then(() => 'hung')
  ])
}

describe('serving the client script', () => {
  test('serves it on the default route', async () => {
    const { baseUrl, stop } = await startServer()
    const response = await fetch(`${baseUrl}${defaultRoute}`)

    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'text/javascript; charset=utf-8')
    assert.equal(await response.text(), clientScript)

    await stop()
  })

  test('serves it on a custom route instead of the default one', async () => {
    const { baseUrl, stop } = await startServer({ route: '/some-custom-route.js' })

    const custom = await fetch(`${baseUrl}/some-custom-route.js`)
    assert.equal(custom.status, 200)
    assert.equal(await custom.text(), clientScript)

    const original = await fetch(`${baseUrl}${defaultRoute}`)
    assert.equal(original.status, 404)

    await stop()
  })
})

describe('validating its arguments', () => {
  test('throws when app is not an express app', () => {
    assert.throws(() => browserReload({}, {}), /`app` is not an Express app/)
    assert.throws(() => browserReload(undefined, {}), /`app` is not an Express app/)
  })

  test('throws when httpServer is not a server', () => {
    const app = express()
    assert.throws(() => browserReload(app, {}), /`httpServer` is not a Server object/)
    assert.throws(() => browserReload(app, undefined), /`httpServer` is not a Server object/)
  })

  test('throws when the server is too old to support shouldUpgradeCallback', () => {
    const app = express()
    const server = http.createServer()
    server.shouldUpgradeCallback = undefined
    assert.throws(() => browserReload(app, server), /does not support `shouldUpgradeCallback`/)
  })
})

describe('the websocket handshake', () => {
  test('answers a websocket upgrade with a valid 101 response followed by the boot id', async () => {
    const { port, stop } = await startServer()
    const { socket, key, response, frame } = await openWebsocket(port, { path: `${defaultRoute}?v=1` })

    assert.match(response, /^HTTP\/1\.1 101 /)
    assert.match(response, /Upgrade: websocket/)
    assert.match(response, /Connection: Upgrade/)

    // the accept header proves the server followed RFC 6455 rather than just returning a 101
    const expectedAccept = crypto.createHash('sha1').update(key + websocketGuid, 'binary').digest('base64')
    assert.match(response, new RegExp(`Sec-WebSocket-Accept: ${expectedAccept.replace(/\+/g, '\\+')}`))

    // a final, unmasked text frame carrying a uuid
    const bootId = readBootIdFrame(frame)
    assert.equal(bootId.opcodeByte, 0x81)
    assert.equal(bootId.length, 36)
    assert.match(bootId.payload, /^[0-9a-f-]{36}$/)

    socket.destroy()
    await stop()
  })

  test('sends a different boot id from each server it is attached to', async () => {
    const ids = []
    for (let i = 0; i < 2; i++) {
      const { server, port } = await startBareServer()
      const { socket, frame } = await openWebsocket(port)
      ids.push(readBootIdFrame(frame).payload)
      socket.destroy()
      await new Promise((resolve) => { server.close(resolve) })
    }
    assert.notEqual(ids[0], ids[1])
  })

  test('rejects a websocket handshake without a key or with an unsupported version', async () => {
    const { server, port } = await startBareServer()

    for (const headers of [{ 'Sec-WebSocket-Key': undefined }, { 'Sec-WebSocket-Version': '8' }]) {
      const { socket, response } = await openWebsocket(port, { headers })
      assert.match(response, /^HTTP\/1\.1 400 /)
      assert.match(response, /Sec-WebSocket-Version: 13/)
      socket.destroy()
    }

    await new Promise((resolve) => { server.close(resolve) })
  })

  test('leaves websocket upgrades on other paths to the app\'s own upgrade listeners', async () => {
    const { port, stop } = await startServer()

    // the harness has an upgrade listener of its own, so this is its to answer and express-browser-reload must stay quiet
    const other = net.connect(port, 'localhost')
    await new Promise((resolve) => other.once('connect', resolve))
    other.write(`GET /some-other-websocket HTTP/1.1\r\nHost: localhost:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`)
    assert.equal(await firstChunkWithin(other, 1000), undefined)

    other.destroy()
    await stop()
  })

  test('ignores upgrade requests that are not for a websocket when the app has its own upgrade listener', async () => {
    const { port, stop } = await startServer()

    const socket = net.connect(port, 'localhost')
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    socket.write(`GET / HTTP/1.1\r\nHost: localhost:${port}\r\nUpgrade: h2c\r\nConnection: Upgrade\r\n\r\n`)

    // nothing should ever come back here, so the server is given a moment to answer and then checked for having stayed quiet
    assert.equal(await firstChunkWithin(socket, 1000), undefined)

    socket.destroy()
    await stop()
  })

  test('serves other upgrade requests as ordinary requests when nothing else is listening for upgrades', async () => {
    const { server, port } = await startBareServer()

    // what `curl --http2` sends to an http:// url, which used to hang forever
    const h2c = await rawRequest(port, `GET / HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAARAAAAAAAIAAAAA\r\n\r\n`)
    assert.match(h2c.data.toString(), /^HTTP\/1\.1 200 /)
    assert.match(h2c.data.toString(), /ok$/)
    h2c.socket.destroy()

    // a websocket meant for some other path gets an ordinary 404 rather than a reload websocket
    const elsewhere = await openWebsocket(port, { path: '/some-other-websocket' })
    assert.match(elsewhere.response, /^HTTP\/1\.1 404 /)
    elsewhere.socket.destroy()

    await new Promise((resolve) => { server.close(resolve) })
  })

  test('leaves upgrade and connection listeners the app registered first intact', async () => {
    const app = express()
    const seen = { upgrade: 0, connection: 0 }

    const server = await new Promise((resolve) => {
      const server = app.listen(0, () => resolve(server))
      server.on('connection', () => { seen.connection++ })
      server.on('upgrade', () => { seen.upgrade++ })
      browserReload(app, server)
    })

    const { socket, response } = await openWebsocket(server.address().port)
    assert.match(response, /101/)
    assert.equal(seen.connection, 1, 'the connection listener the app registered should still fire')
    assert.equal(seen.upgrade, 1, 'the upgrade listener the app registered should still fire')

    socket.destroy()
    await new Promise((resolve) => { server.close(resolve) })
  })
})

describe('the websocket connection', () => {
  test('survives a client resetting the connection', async () => {
    const { server, port } = await startBareServer()

    // an unhandled error on the socket used to crash the whole process, which node:test reports as a failure of this test
    const { socket } = await openWebsocket(port)
    socket.resetAndDestroy()
    await delay(250)

    const response = await fetch(`http://localhost:${port}/`)
    assert.equal(await response.text(), 'ok')

    await new Promise((resolve) => { server.close(resolve) })
  })

  test('closes its end when the client hangs up', async () => {
    const { server, port } = await startBareServer({ skipDeletingConnections: true })

    const { socket } = await openWebsocket(port)
    socket.end()
    assert.equal(await closedWithin(socket, 2000), 'closed', 'the server should notice the client leaving and close the socket')

    // with skipDeletingConnections nothing destroys the websocket on close, so this only finishes because the socket really is gone
    await new Promise((resolve) => { server.close(resolve) })
  })

  test('answers a close frame with a close frame and hangs up', async () => {
    const { server, port } = await startBareServer({ skipDeletingConnections: true })

    const { socket } = await openWebsocket(port)
    const reply = new Promise((resolve) => socket.on('data', (data) => { if (data[0] === 0x88) resolve(data) }))
    socket.write(Buffer.from([0x88, 0x80, 1, 2, 3, 4])) // an empty close frame, masked the way a browser sends it

    assert.deepEqual([...(await reply)], [0x88, 0x00])
    assert.equal(await closedWithin(socket, 2000), 'closed')

    await new Promise((resolve) => { server.close(resolve) })
  })

  test('ignores data frames from the client', async () => {
    const { server, port } = await startBareServer()

    const { socket } = await openWebsocket(port)
    socket.write(Buffer.from([0x81, 0x80, 1, 2, 3, 4])) // an empty masked text frame
    assert.equal(await closedWithin(socket, 500), 'hung', 'the connection should stay open')

    socket.destroy()
    await new Promise((resolve) => { server.close(resolve) })
  })
})

describe('purging connections on shutdown', () => {
  test('destroys lingering connections so that server.close() can finish', async () => {
    const app = express()
    const server = await new Promise((resolve) => {
      const server = app.listen(0, () => resolve(server))
      browserReload(app, server)
    })
    const port = server.address().port

    const { socket, response } = await openWebsocket(port)
    assert.match(response, /101/, 'the websocket needs to be established for this test to mean anything')

    // an idle keep alive connection would hold the server open for its full timeout, so it has to be dropped as well
    const agent = new http.Agent({ keepAlive: true })
    await new Promise((resolve, reject) => {
      http.get({ port, path: defaultRoute, agent }, (res) => {
        res.resume()
        res.on('end', resolve)
      }).on('error', reject)
    })

    // an upgraded socket is untracked by the server, so without express-browser-reload purging it this close would never call back
    const closed = await Promise.race([
      new Promise((resolve) => { server.close(() => resolve('closed')) }),
      delay(5000).then(() => 'hung')
    ])
    assert.equal(closed, 'closed')

    socket.destroy()
    agent.destroy()
  })

  test('leaves the websocket alone when skipDeletingConnections is true', async () => {
    const app = express()
    const server = await new Promise((resolve) => {
      const server = app.listen(0, () => resolve(server))
      browserReload(app, server, { skipDeletingConnections: true })
    })

    const { socket, response } = await openWebsocket(server.address().port)
    assert.match(response, /101/)

    // opting out means the app takes responsibility for the socket, so close should still be waiting on it
    const closed = await Promise.race([
      new Promise((resolve) => { server.close(() => resolve('closed')) }),
      delay(1500).then(() => 'hung')
    ])
    assert.equal(closed, 'hung')

    socket.destroy()
    await delay(500)
  })
})

for (const browserName of browsers) {
  describe(`reloading the browser in ${browserName}`, () => {
    let browser

    before(async () => { browser = await playwright[browserName].launch() })
    after(async () => { await browser?.close() })

    // the page is stamped with a marker that only survives as long as the page isn't reloaded, which is the only way to tell a real reload from a page that simply still has its original dom
    async function openPage (params, pagePath = '/') {
      const server = await startServer(params)
      const page = await browser.newPage()

      await page.goto(`${server.baseUrl}${pagePath}`)
      assert.equal(await page.textContent('p'), 'express-browser-reload test app')
      await server.websocketConnected
      await page.evaluate(() => { window.notReloaded = true })

      return { page, server }
    }

    async function restartAndExpectReload (page, server, params) {
      await server.stop()
      const restarted = await startServer(params, server.port)

      await page.waitForFunction(() => window.notReloaded === undefined, null, { timeout: 30000 })
      assert.equal(await page.textContent('p'), 'express-browser-reload test app')

      await page.close()
      await restarted.stop()
    }

    test('reloads the page once the server comes back up', async () => {
      const { page, server } = await openPage()
      await restartAndExpectReload(page, server)
    }, { timeout: 60000 })

    test('reloads the page when the client script is on a custom route', async () => {
      const params = { route: '/some-custom-route.js' }
      const { page, server } = await openPage(params)
      await restartAndExpectReload(page, server, params)
    }, { timeout: 60000 })

    test('reloads the page when skipDeletingConnections is true', async () => {
      const params = { skipDeletingConnections: true }
      const { page, server } = await openPage(params)
      await restartAndExpectReload(page, server, params)
    }, { timeout: 60000 })

    test('reloads the page when the script was added after the page loaded', async () => {
      const { page, server } = await openPage(undefined, '/late')
      await restartAndExpectReload(page, server)
    }, { timeout: 60000 })

    test('still reloads after a beforeunload that did not leave the page', async () => {
      const { page, server } = await openPage()

      // downloads and cancelled "leave site?" prompts fire beforeunload without the page going anywhere, which used to switch reloading off for good
      await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')))
      await restartAndExpectReload(page, server)
    }, { timeout: 60000 })

    test('does not reload when the connection drops but the server stays up', async () => {
      const { page, server } = await openPage()

      server.dropWebsockets()

      // long enough for the client to notice the drop and reconnect several times over
      await delay(2000)
      assert.equal(await page.evaluate(() => window.notReloaded), true)

      // and it is still watching, so a real restart is picked up afterward
      await restartAndExpectReload(page, server)
    }, { timeout: 60000 })

    test('gives up with a noisy error once the server stops coming back', async () => {
      const server = await startServer()
      const page = await browser.newPage()

      const errors = []
      page.on('pageerror', (error) => errors.push(error.message))

      // the shipped script retries for roughly four minutes before giving up, which is far too long to sit through here, so the same code runs with the attempt cap turned down
      await page.addInitScript({ content: clientScript.replace('const maxAttempts = 1000', 'const maxAttempts = 2') })
      await page.goto(server.baseUrl)
      await server.websocketConnected

      // with the server gone for good, every reconnect from here on fails until the cap is hit
      await server.stop()

      const deadline = Date.now() + 20000
      while (errors.length === 0 && Date.now() < deadline) await delay(100)

      assert.match(errors[0] ?? '', /express-browser-reload: gave up trying to reach the server/)

      await page.close()
    }, { timeout: 60000 })

    test('leaves the page alone while the server stays up', async () => {
      const { page, server } = await openPage()

      // long enough for several passes of the client's 250ms reconnect loop, which must not reload the page on its own
      await delay(2000)
      assert.equal(await page.evaluate(() => window.notReloaded), true)

      await page.close()
      await server.stop()
    }, { timeout: 60000 })
  })
}

describe('the sample app', () => {
  // the sample app is what the docs tell people to copy, so it's booted the same way a user would boot it, on the port it hard codes
  test('boots and serves the client script', async () => {
    // spawned directly rather than through `npm run` so that killing it actually kills the server rather than leaving an orphan holding the port
    const child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '../sampleApps/express') })
    const stderr = []
    child.stderr.on('data', (data) => stderr.push(data.toString()))

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`the sample app never started. stderr: ${stderr.join('')}`)), 20000)
        child.on('error', reject)
        child.on('exit', (code) => reject(new Error(`the sample app exited early with code ${code}. stderr: ${stderr.join('')}`)))
        child.stdout.on('data', (data) => {
          if (data.toString().includes('server is running on')) {
            clearTimeout(timer)
            resolve()
          }
        })
      })

      const response = await fetch(`http://localhost:3000${defaultRoute}`)
      assert.equal(response.status, 200)
      assert.equal(await response.text(), clientScript)
    } finally {
      const exited = new Promise((resolve) => child.on('exit', resolve))
      child.kill()
      await exited
    }
  }, { timeout: 40000 })
})
