const { after, before, describe, test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const express = require('express')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const path = require('node:path')
const playwright = require('playwright')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const { spawn } = require('node:child_process')
const browserReload = require('../express-browser-reload.js')

const defaultRoute = '/express-browser-reload.js'
const websocketGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const clientScript = fs.readFileSync(path.join(__dirname, '../reload-client.js'), 'utf8')

// starts an express app with express-browser-reload attached to it, or to a router mounted on a prefix if one is given. a restarted server is given the port of the one it replaces, so that open pages can find it
//
// connections are tracked so that servers created with skipDeletingConnections can be stopped too
async function startServer (params, port = 0, prefix = '') {
  const app = express()
  const router = prefix ? express.Router() : app
  if (prefix) app.use(prefix, router)
  const route = prefix + (params?.route || defaultRoute)

  const page = (scripts) => `<!doctype html>
<html>
  <head>
    <title>express-browser-reload test app</title>
  </head>
  <body>
    <p>express-browser-reload test app</p>
    ${scripts}
  </body>
</html>`

  // the query string stands in for the cache busting that people commonly add to script urls
  app.get('/', (req, res) => {
    res.type('text/html')
    res.send(page(`<script src="${route}?v=1"></script>`))
  })

  // adds the script only once the page has fully loaded, the way a tag manager or a dev toolbar might
  app.get('/late', (req, res) => {
    res.type('text/html')
    res.send(page(`<script>window.addEventListener('load', () => { const script = document.createElement('script'); script.src = '${route}'; document.body.append(script) })</script>`))
  })

  // can't finish loading until its websocket has connected
  app.get('/blocked', (req, res) => {
    res.type('text/html')
    res.send(page(`<script src="${route}"></script><script src="/blocker.js"></script>`))
  })
  app.get('/blocker.js', async (req, res) => {
    await websocketConnected
    res.type('text/javascript')
    res.send('')
  })

  const connections = new Set()
  const websockets = new Set()
  const server = app.listen(port)
  const websocketConnected = once(server, 'upgrade')
  server.on('connection', (connection) => {
    connections.add(connection)
    connection.on('close', () => connections.delete(connection))
  })
  server.on('upgrade', (request, socket) => websockets.add(socket))

  const { reload } = browserReload(router, server, params)
  await once(server, 'listening')

  // cuts every websocket off while the server stays up, the way a network blip would
  function dropWebsockets () {
    for (const websocket of websockets) websocket.destroy()
  }

  function stop () {
    return new Promise((resolve) => {
      server.close(resolve)
      for (const connection of connections) connection.destroy()
    })
  }

  port = server.address().port
  return { server, port, baseUrl: `http://localhost:${port}`, websocketConnected, reload, dropWebsockets, stop }
}

// starts a server with nothing but express-browser-reload listening for upgrades, which is how most apps use it
async function startBareServer (params, prefix) {
  const app = express()
  const router = prefix ? express.Router() : app
  if (prefix) app.use(prefix, router)
  app.get('/', (req, res) => res.send('ok'))

  const server = app.listen(0)
  const { reload } = browserReload(router, server, params)
  await once(server, 'listening')
  return { server, port: server.address().port, reload, stop: () => new Promise((resolve) => server.close(resolve)) }
}

// sends a raw request, which can have headers that node's own clients won't send, and resolves with the first chunk of the response, or with undefined if there is none within the given time
async function rawRequest (port, request, ms) {
  const socket = net.connect(port, 'localhost')
  await once(socket, 'connect')
  socket.write(request)
  const [chunk] = await Promise.race([once(socket, 'data'), delay(ms, [])])
  socket.destroy()
  return chunk?.toString()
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

// resolves once the server has closed the socket from its end, or with 'hung' if it doesn't within the given time
function closedWithin (socket, ms) {
  return Promise.race([
    new Promise((resolve) => socket.once('close', () => resolve('closed'))),
    delay(ms, 'hung')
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

    // the accept header proves the server followed RFC 6455
    const expectedAccept = crypto.createHash('sha1').update(key + websocketGuid).digest('base64')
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
      const { port, stop } = await startBareServer()
      const { socket, frame } = await openWebsocket(port)
      ids.push(readBootIdFrame(frame).payload)
      socket.destroy()
      await stop()
    }
    assert.notEqual(ids[0], ids[1])
  })

  test('sends a different boot id once a closed server listens again', async () => {
    const { server, port, stop } = await startBareServer()
    const first = await openWebsocket(port)
    await stop()

    server.listen(port)
    await once(server, 'listening')
    const second = await openWebsocket(port)
    await stop()

    assert.notEqual(readBootIdFrame(first.frame).payload, readBootIdFrame(second.frame).payload)
  })

  test('rejects a websocket handshake without a key or with an unsupported version', async () => {
    const { port, stop } = await startBareServer()

    for (const headers of [{ 'Sec-WebSocket-Key': undefined }, { 'Sec-WebSocket-Version': '8' }]) {
      const { socket, response } = await openWebsocket(port, { headers })
      assert.match(response, /^HTTP\/1\.1 400 /)
      assert.match(response, /Sec-WebSocket-Version: 13/)
      socket.destroy()
    }

    await stop()
  })

  test('leaves websocket upgrades on other paths to the app\'s own upgrade listeners', async () => {
    const { port, stop } = await startServer()

    // startServer has an upgrade listener of its own that never answers, so express-browser-reload must stay quiet
    assert.equal(await rawRequest(port, `GET /some-other-websocket HTTP/1.1\r\nHost: localhost:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`, 1000), undefined)

    await stop()
  })

  test('ignores upgrade requests that are not for a websocket when the app has its own upgrade listener', async () => {
    const { port, stop } = await startServer()
    assert.equal(await rawRequest(port, `GET / HTTP/1.1\r\nHost: localhost:${port}\r\nUpgrade: h2c\r\nConnection: Upgrade\r\n\r\n`, 1000), undefined)
    await stop()
  })

  test('serves other upgrade requests as ordinary requests when nothing else is listening for upgrades', async () => {
    const { port, stop } = await startBareServer()

    // what `curl --http2` sends to an http:// url
    const h2c = await rawRequest(port, `GET / HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAARAAAAAAAIAAAAA\r\n\r\n`, 10000)
    assert.match(h2c, /^HTTP\/1\.1 200 /)
    assert.match(h2c, /ok$/)

    // a websocket meant for some other path
    const elsewhere = await openWebsocket(port, { path: '/some-other-websocket' })
    assert.match(elsewhere.response, /^HTTP\/1\.1 404 /)
    elsewhere.socket.destroy()

    await stop()
  })

  test('answers under the prefix a router is mounted on', async () => {
    for (const params of [undefined, { route: '/some-custom-route.js' }]) {
      const { port, stop } = await startBareServer(params, '/site')
      const path = `/site${params?.route || defaultRoute}`

      const script = await fetch(`http://localhost:${port}${path}`)
      assert.equal(await script.text(), clientScript)

      const { socket, response, frame } = await openWebsocket(port, { path: `${path}?v=1` })
      assert.match(response, /^HTTP\/1\.1 101 /)
      assert.equal(readBootIdFrame(frame).length, 36)
      socket.destroy()

      const elsewhere = await openWebsocket(port, { path: '/site/some-other-websocket' })
      assert.match(elsewhere.response, /^HTTP\/1\.1 404 /)
      elsewhere.socket.destroy()

      await stop()
    }
  })

  test('does not claim a longer path that ends with the route when the app cannot have a prefix', async () => {
    const { port, stop } = await startBareServer({ route: '/ws' })

    const { socket, response } = await openWebsocket(port, { path: '/chat/ws' })
    assert.match(response, /^HTTP\/1\.1 404 /)

    socket.destroy()
    await stop()
  })

  test('leaves upgrade and connection listeners the app registered first intact', async () => {
    const app = express()
    const seen = { upgrade: 0, connection: 0 }

    const server = app.listen(0)
    server.on('connection', () => { seen.connection++ })
    server.on('upgrade', () => { seen.upgrade++ })
    browserReload(app, server)
    await once(server, 'listening')

    const { socket, response } = await openWebsocket(server.address().port)
    assert.match(response, /101/)
    assert.equal(seen.connection, 1, 'the connection listener the app registered should still fire')
    assert.equal(seen.upgrade, 1, 'the upgrade listener the app registered should still fire')

    socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  })
})

describe('the websocket connection', () => {
  for (const prefix of ['', '/site']) {
    const where = prefix ? ' under a prefix' : ''

    test(`survives a client resetting the connection${where}`, async () => {
      const { port, stop } = await startBareServer(undefined, prefix)

      // an unhandled error on the socket would crash the process, which node:test reports as a failure of this test
      const { socket } = await openWebsocket(port, { path: prefix + defaultRoute })
      socket.resetAndDestroy()
      await delay(250)

      const response = await fetch(`http://localhost:${port}/`)
      assert.equal(await response.text(), 'ok')

      await stop()
    })

    test(`survives clients resetting their connections around a reload${where}`, async () => {
      const { port, reload, stop } = await startBareServer(undefined, prefix)
      const path = prefix + defaultRoute

      // one client resets just before the reload and the other just after it
      const { socket: before } = await openWebsocket(port, { path })
      const { socket: after } = await openWebsocket(port, { path })
      before.resetAndDestroy()
      reload()
      after.resetAndDestroy()
      await delay(250)

      // one that connects afterward can still reset without taking the server down
      const { socket: late } = await openWebsocket(port, { path })
      late.resetAndDestroy()
      await delay(250)

      const response = await fetch(`http://localhost:${port}/`)
      assert.equal(await response.text(), 'ok')

      await stop()
    })
  }

  test('reload() closes every websocket and changes the boot id', async () => {
    const { port, reload, stop } = await startBareServer({ skipDeletingConnections: true })
    const connect = async () => {
      const { socket, frame } = await openWebsocket(port)
      return { socket, id: readBootIdFrame(frame).payload }
    }

    const first = await connect()
    const second = await connect()
    assert.equal(first.id, second.id, 'the id should stay the same until reload() is called')

    const closed = Promise.all([closedWithin(first.socket, 2000), closedWithin(second.socket, 2000)])
    reload()
    assert.deepEqual(await closed, ['closed', 'closed'])

    const third = await connect()
    assert.notEqual(third.id, first.id)

    third.socket.destroy()
    await stop()
  })

  test('closes its end when the client hangs up', async () => {
    const { port, stop } = await startBareServer({ skipDeletingConnections: true })

    const { socket } = await openWebsocket(port)
    socket.end()
    assert.equal(await closedWithin(socket, 2000), 'closed', 'the server should notice the client leaving and close the socket')

    // with skipDeletingConnections nothing destroys the websocket on close, so this only finishes because the socket really is gone
    await stop()
  })

  test('answers a close frame with a close frame and hangs up', async () => {
    const { port, stop } = await startBareServer({ skipDeletingConnections: true })

    const { socket } = await openWebsocket(port)
    const reply = new Promise((resolve) => socket.on('data', (data) => { if (data[0] === 0x88) resolve(data) }))
    socket.write(Buffer.from([0x88, 0x80, 1, 2, 3, 4])) // an empty close frame, masked the way a browser sends it

    assert.deepEqual([...(await reply)], [0x88, 0x00])
    assert.equal(await closedWithin(socket, 2000), 'closed')

    await stop()
  })

  test('ignores data frames from the client', async () => {
    const { port, stop } = await startBareServer()

    const { socket } = await openWebsocket(port)
    socket.write(Buffer.from([0x81, 0x80, 1, 2, 3, 4])) // an empty masked text frame
    assert.equal(await closedWithin(socket, 500), 'hung', 'the connection should stay open')

    socket.destroy()
    await stop()
  })
})

describe('purging connections on shutdown', () => {
  test('destroys lingering connections so that server.close() can finish', async () => {
    const { port, stop } = await startBareServer()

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

    // the server doesn't track upgraded sockets, so this only finishes because express-browser-reload destroys them
    assert.equal(await Promise.race([stop().then(() => 'closed'), delay(5000, 'hung')]), 'closed')

    socket.destroy()
    agent.destroy()
  })

  test('leaves the websocket alone when skipDeletingConnections is true', async () => {
    const { port, stop } = await startBareServer({ skipDeletingConnections: true })

    const { socket, response } = await openWebsocket(port)
    assert.match(response, /101/)

    // the app is responsible for the socket, so the server keeps waiting for it until it is gone
    const stopped = stop().then(() => 'closed')
    assert.equal(await Promise.race([stopped, delay(1500, 'hung')]), 'hung')

    socket.destroy()
    await stopped
  })
})

for (const browserName of ['chromium', 'firefox']) {
  describe(`reloading the browser in ${browserName}`, () => {
    let browser

    before(async () => { browser = await playwright[browserName].launch() })
    after(async () => { await browser?.close() })

    // the page is stamped with a marker that only lasts until the page is reloaded
    async function openPage (params, pagePath = '/', prefix = '') {
      const server = await startServer(params, 0, prefix)
      const page = await browser.newPage()

      await page.goto(`${server.baseUrl}${pagePath}`)
      assert.equal(await page.textContent('p'), 'express-browser-reload test app')
      await server.websocketConnected
      await page.evaluate(() => { window.notReloaded = true })

      return { page, server }
    }

    async function restartAndExpectReload (page, server, params, prefix) {
      await server.stop()
      const restarted = await startServer(params, server.port, prefix)

      await page.waitForFunction(() => window.notReloaded === undefined, null, { timeout: 30000 })
      assert.equal(await page.textContent('p'), 'express-browser-reload test app')

      await page.close()
      await restarted.stop()
    }

    test('reloads the page once the server comes back up', async () => {
      const { page, server } = await openPage()
      await restartAndExpectReload(page, server)
    })

    test('reloads the page when the client script is on a custom route', async () => {
      const params = { route: '/some-custom-route.js' }
      const { page, server } = await openPage(params)
      await restartAndExpectReload(page, server, params)
    })

    test('reloads the page when skipDeletingConnections is true', async () => {
      const params = { skipDeletingConnections: true }
      const { page, server } = await openPage(params)
      await restartAndExpectReload(page, server, params)
    })

    test('reloads the page when the script was added after the page loaded', async () => {
      const { page, server } = await openPage(undefined, '/late')
      await restartAndExpectReload(page, server)
    })

    test('connects before the page has finished loading', async () => {
      const { page, server } = await openPage(undefined, '/blocked') // opening the page fails if it waits to connect
      await page.close()
      await server.stop()
    })

    test('reloads the page once when its first attempt to connect fails', async () => {
      const { server, baseUrl, stop } = await startServer()
      server.prependOnceListener('upgrade', (request, socket) => socket.destroy())
      const pageRequests = []
      server.on('request', (request) => { if (request.url === '/') pageRequests.push(request) })

      const page = await browser.newPage()
      await page.goto(baseUrl)

      const deadline = Date.now() + 20000
      while (pageRequests.length < 2 && Date.now() < deadline) await delay(100)

      // long enough for the page to reload again if it was going to
      await delay(2000)
      assert.equal(pageRequests.length, 2)

      await page.close()
      await stop()
    })

    test('still reloads after a beforeunload that did not leave the page', async () => {
      const { page, server } = await openPage()

      // downloads and canceled "leave site?" prompts fire beforeunload without the page going anywhere
      await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')))
      await restartAndExpectReload(page, server)
    })

    test('does not reload when the connection drops but the server stays up', async () => {
      const { page, server } = await openPage()

      server.dropWebsockets()

      // long enough for the client to notice the drop and reconnect several times over
      await delay(2000)
      assert.equal(await page.evaluate(() => window.notReloaded), true)

      // and it is still watching, so a real restart is picked up afterward
      await restartAndExpectReload(page, server)
    })

    for (const prefix of ['', '/site']) {
      const where = prefix ? ' with a router mounted on a prefix' : ''

      test(`reloads the page each time reload() is called${where}`, async () => {
        const { page, server } = await openPage(undefined, '/', prefix)

        // twice, because the page has to pick up the new id after the first reload for the second to work
        for (let i = 0; i < 2; i++) {
          server.reload()
          await page.waitForFunction(() => window.notReloaded === undefined, null, { timeout: 30000 })

          // give the reloaded page time to connect and then settle, which it must do without reloading again
          await page.evaluate(() => { window.notReloaded = true })
          await delay(2000)
          assert.equal(await page.evaluate(() => window.notReloaded), true)
        }

        // a connection that merely drops still doesn't reload the page, even after the id has changed
        server.dropWebsockets()
        await delay(2000)
        assert.equal(await page.evaluate(() => window.notReloaded), true)

        await page.close()
        await server.stop()
      })
    }

    test('reloads the page after a restart with a router mounted on a prefix', async () => {
      const { page, server } = await openPage(undefined, '/', '/site')
      await restartAndExpectReload(page, server, undefined, '/site')
    })

    test('gives up with a noisy error once the server stops coming back', async () => {
      const server = await startServer()
      const page = await browser.newPage()

      const errors = []
      page.on('pageerror', (error) => errors.push(error.message))

      // the script retries for roughly four minutes before giving up, so it runs with a lower attempt cap here
      await page.addInitScript({ content: clientScript.replace('const maxAttempts = 1000', 'const maxAttempts = 2') })
      await page.goto(server.baseUrl)
      await server.websocketConnected

      // with the server gone for good, every reconnect from here on fails until the cap is hit
      await server.stop()

      const deadline = Date.now() + 20000
      while (errors.length === 0 && Date.now() < deadline) await delay(100)

      assert.match(errors[0] ?? '', /express-browser-reload: gave up trying to reach the server/)

      await page.close()
    })

    test('leaves the page alone while the server stays up', async () => {
      const { page, server } = await openPage()

      // long enough for several passes of the client's 250ms reconnect loop, which must not reload the page on its own
      await delay(2000)
      assert.equal(await page.evaluate(() => window.notReloaded), true)

      await page.close()
      await server.stop()
    })
  })
}

describe('the sample app', () => {
  // boots the sample app the way a user would, on the port it hard codes
  test('boots and serves the client script', async () => {
    // spawned directly because killing an `npm run` process would leave the server running
    const child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '../sampleApps/express') })
    const exited = new Promise((resolve) => child.on('exit', resolve))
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
      child.kill()
      await exited
    }
  })
})
