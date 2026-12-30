const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

// magic string from RFC 6455 that the websocket handshake response is derived from
const websocketGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

// read once at startup because it can't change while the server is running
const clientScript = fs.readFileSync(path.join(__dirname, 'reload-client.js'), 'utf8')

module.exports = (app, httpServer, params) => {
  if (typeof app?.get !== 'function') throw new Error('express-browser-reload: `app` is not an Express app.')

  // duck typed because https servers don't inherit from `http.Server`
  if (typeof httpServer?.on !== 'function' || typeof httpServer?.close !== 'function') throw new Error('express-browser-reload: `httpServer` is not a Server object.')
  if (typeof httpServer.shouldUpgradeCallback !== 'function') throw new Error('express-browser-reload: `httpServer` does not support `shouldUpgradeCallback`. Upgrade Node.js to 22.21.0, 24.9.0, or later.')

  const route = params?.route || '/express-browser-reload.js'

  // the client connects its websocket to the url its script was served from
  const isReloadWebsocket = (request) => {
    if (request.headers.upgrade?.toLowerCase() !== 'websocket') return false
    const pathname = request.url.split('?')[0]
    if (pathname === route) return true

    // an app that handles the server's requests itself has no prefix. a router or sub-app can have one, which isn't known here, so only the end of the path is compared
    return pathname.endsWith(route) && !httpServer.listeners('request').includes(app)
  }

  // once there is an upgrade listener, node stops serving requests that have an `Upgrade` header. if the one below is the only one, those that aren't for its websocket, such as the `Upgrade: h2c` that `curl --http2` sends, are still served as ordinary requests
  const originalShouldUpgrade = httpServer.shouldUpgradeCallback.bind(httpServer)
  httpServer.shouldUpgradeCallback = (request) => isReloadWebsocket(request) || (originalShouldUpgrade(request) && httpServer.listenerCount('upgrade') > 1)

  const websockets = new Set()
  function destroyWebsockets () {
    for (const websocket of websockets) websocket.destroy()
  }

  // every page is sent the current boot id when it connects, and reloads if it reconnects and is sent a different one
  let bootIdFrame
  function reload () {
    bootIdFrame = Buffer.from([0x81, 36, ...Buffer.from(crypto.randomUUID())]) // a websocket text frame containing a 36 character uuid
    destroyWebsockets()
  }
  reload()
  httpServer.on('listening', reload) // the same server can be closed and then listen again

  httpServer.on('upgrade', (request, socket) => {
    if (!isReloadWebsocket(request)) return // meant for another upgrade listener

    // node stops handling a socket's errors once it is upgraded, and an unhandled one, such as the client resetting the connection, would crash the server
    socket.on('error', () => socket.destroy())

    const key = request.headers['sec-websocket-key']
    if (!key || request.headers['sec-websocket-version'] !== '13') {
      socket.end('HTTP/1.1 400 Bad Request\r\nSec-WebSocket-Version: 13\r\nConnection: close\r\n\r\n')
      return
    }

    const accept = crypto.createHash('sha1').update(key + websocketGuid).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.write(bootIdFrame)

    // the client only sends close frames, which have 0x8 in the low four bits of their first byte. they are answered with an empty close frame
    socket.on('data', (chunk) => {
      if ((chunk[0] & 0x0f) === 0x8) socket.end(Buffer.from([0x88, 0x00]))
    })

    // http servers allow half open sockets, so when the client hangs up this end has to be closed too
    socket.on('end', () => socket.end())

    websockets.add(socket)
    socket.on('close', () => websockets.delete(socket))
  })

  // `server.close()` waits for upgraded sockets without closing them, so it would never finish while a page is connected
  if (!params?.skipDeletingConnections) {
    const originalClose = httpServer.close.bind(httpServer)
    httpServer.close = (...args) => {
      const result = originalClose(...args)
      destroyWebsockets()
      return result
    }
  }

  app.get(route, (req, res) => {
    res.type('text/javascript')
    res.send(clientScript)
  })

  return { reload }
}
