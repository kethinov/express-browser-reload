/* eslint-env browser */
(function () {
  // the websocket's url is this script's url with http swapped for ws, or https for wss. `document.currentScript` is only set while the script first runs
  const socketUrl = new URL(document.currentScript?.src || '/express-browser-reload.js', window.location.href)
  socketUrl.protocol = socketUrl.protocol.replace('http', 'ws')
  socketUrl.hash = '' // websocket urls can't have a hash

  const reconnectDelay = 250 // milliseconds to wait between attempts to reach the server
  const maxAttempts = 1000 // failed attempts in a row before giving up
  const navigationGracePeriod = 1000 // milliseconds to delay a reload by while the user is navigating away, so that it doesn't cancel the navigation

  let attempts = 0
  let bootId // identifies the server this page came from
  let navigatingAway = false

  function connect () {
    // an uncaught error shows in the console that the page has stopped watching for changes
    if (++attempts > maxAttempts) throw new Error(`express-browser-reload: gave up trying to reach the server at ${socketUrl} after ${maxAttempts} attempts over about ${Math.round(maxAttempts * reconnectDelay / 1000)} seconds. Reload the page once the server is back up.`)

    const socket = new WebSocket(socketUrl)

    // the server sends its boot id as soon as the socket opens
    socket.onmessage = (event) => {
      // if it took more than one attempt to get the first id, the server this page came from has already gone away
      if (bootId === undefined && attempts === 1) bootId = event.data
      else if (event.data !== bootId) setTimeout(() => window.location.reload(), navigatingAway ? navigationGracePeriod : 0)
      attempts = 0
    }

    socket.onclose = () => setTimeout(connect, reconnectDelay)
  }
  connect()

  // this also fires for downloads and canceled "leave site?" prompts, so it only delays a reload
  window.addEventListener('beforeunload', () => { navigatingAway = true })
})()
