const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

// magic string from RFC 6455 that the websocket handshake response is derived from
const websocketGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

// the client script can't change while the server is running, so read it once at startup instead of on every request
const clientScript = fs.readFileSync(path.join(__dirname, 'reload-client.js'), 'utf8')

// a websocket frame's opcode lives in the low four bits of its first byte, and 0x8 means the other side is closing the connection
const closeOpcode = 0x8

// an empty, unmasked close frame, which is how a server answers a client's close frame
const closeFrame = Buffer.from([0x88, 0x00])

module.exports = (app, httpServer, params) => {
  if (typeof app?.get !== 'function') throw new Error('express-browser-reload: `app` is not an Express app.')

  // duck typed rather than checked with `instanceof http.Server` so that https servers, which don't inherit from it, are accepted too
  if (typeof httpServer?.on !== 'function' || typeof httpServer?.close !== 'function') throw new Error('express-browser-reload: `httpServer` is not a Server object.')
  if (typeof httpServer.shouldUpgradeCallback !== 'function') throw new Error('express-browser-reload: `httpServer` does not support `shouldUpgradeCallback`. Upgrade Node.js to 22.21.0, 24.9.0, or later.')

  const route = params?.route || '/express-browser-reload.js'

  // the client connects its websocket to the same url the script was served from, which keeps this module out of the way of any other websocket the app runs on the same server
  const isReloadWebsocket = (request) => request.headers.upgrade?.toLowerCase() === 'websocket' && request.url.split('?')[0] === route

  // identifies this particular server, so the client reloads only when it reconnects to a different one rather than whenever its connection happens to drop
  const bootId = crypto.randomUUID()
  const bootIdFrame = Buffer.concat([Buffer.from([0x81, Buffer.byteLength(bootId)]), Buffer.from(bootId)]) // a single unmasked text frame; a uuid is short enough for the one byte length form

  // node hands every request carrying an `Upgrade` header to the upgrade listeners as soon as there are any, so adding one here would otherwise leave things like `curl --http2`'s `Upgrade: h2c` hanging with nobody to answer them
  // only the reload websocket is claimed outright; any other upgrade is treated as one only if the app has an upgrade listener of its own to answer it, and is otherwise served as an ordinary request
  const previousShouldUpgrade = httpServer.shouldUpgradeCallback
  httpServer.shouldUpgradeCallback = function (request) {
    if (isReloadWebsocket(request)) return true
    return previousShouldUpgrade.call(this, request) && this.listenerCount('upgrade') > 1
  }

  const websockets = new Set()

  // this listener is appended rather than swapped in so that any upgrade listeners the app registered itself keep working
  httpServer.on('upgrade', (request, socket) => {
    if (!isReloadWebsocket(request)) return // meant for another upgrade listener

    // a socket handed to an upgrade listener loses node's own error handling, so without this a client resetting the connection would crash the server with an uncaught ECONNRESET
    socket.on('error', () => socket.destroy())

    const key = request.headers['sec-websocket-key']
    if (!key || request.headers['sec-websocket-version'] !== '13') {
      socket.end('HTTP/1.1 400 Bad Request\r\nSec-WebSocket-Version: 13\r\nConnection: close\r\n\r\n')
      return
    }

    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${crypto
        .createHash('sha1')
        .update(key + websocketGuid, 'binary')
        .digest('base64')}`
    ].join('\r\n') + '\r\n\r\n')
    socket.write(bootIdFrame)

    // the socket has to be read for node to notice the client going away; the client never sends anything but a close frame, which gets answered in kind
    socket.on('data', (chunk) => {
      if ((chunk[0] & 0x0f) === closeOpcode) socket.end(closeFrame)
    })

    // http servers allow half open sockets, so the client hanging up has to be answered by hanging up too or the socket would linger forever
    socket.on('end', () => socket.end())

    websockets.add(socket)
    socket.on('close', () => websockets.delete(socket)) // once the socket closes, remove it
  })

  if (!params?.skipDeletingConnections) {
    // a socket handed off to an upgrade listener stops being tracked by the server, and `server.close()` won't touch it, so without this the websockets above would keep `server.close()` from ever finishing
    // everything else is left to `server.close()` itself, which drops idle keep alive connections while letting requests still in flight finish normally
    const originalClose = httpServer.close.bind(httpServer)
    httpServer.close = (...args) => {
      const result = originalClose(...args)
      for (const websocket of websockets) websocket.destroy()
      websockets.clear()
      return result
    }
  }

  app.get(route, (req, res) => {
    res.type('text/javascript')
    res.send(clientScript)
  })
}
