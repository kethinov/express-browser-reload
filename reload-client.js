/* eslint-env browser */
(function reload () {
  // the websocket lives at the same url this script was served from, with the scheme swapped: http -> ws, https -> wss
  // `document.currentScript` is only set while the script first runs, so the url has to be worked out now rather than later on
  const socketUrl = new URL(document.currentScript?.src || '/express-browser-reload.js', window.location.href)
  socketUrl.protocol = socketUrl.protocol.replace(/^http/, 'ws')
  socketUrl.search = ''
  socketUrl.hash = ''

  const reconnectDelay = 250 // milliseconds to wait between attempts to reach the server

  // giving up eventually keeps a page that was left open against a server that is never coming back from retrying silently forever
  const maxAttempts = 1000

  // how long to hold off a reload while the user is navigating away, which gives the navigation time to replace the page itself
  const navigationGracePeriod = 1000

  let attempts = 0

  // the server sends an id unique to each time it starts up as soon as the socket opens, so a reconnect only reloads the page when it reaches a server that has restarted, not when the connection merely dropped
  let bootId

  // set when the user starts navigating away, so that the reload doesn't cancel a navigation that is already underway
  // it's never cleared, because `beforeunload` also fires for things that leave the page in place, such as downloads or a cancelled "leave site?" prompt; a reload during a navigation is delayed rather than skipped, so a page that turns out to still be here reloads anyway
  let navigatingAway = false

  function connect () {
    setTimeout(() => {
      // throwing surfaces this as an uncaught error in the console rather than leaving the page looking like it's still watching for changes when it has stopped
      if (++attempts > maxAttempts) throw new Error(`express-browser-reload: gave up trying to reach the server at ${socketUrl} after ${maxAttempts} attempts over about ${Math.round(maxAttempts * reconnectDelay / 1000)} seconds. Reload the page once the server is back up.`)

      const socket = new WebSocket(socketUrl)

      socket.onopen = () => {
        attempts = 0 // only consecutive failures count toward giving up, so a long lived page that reconnects many times never runs out of attempts
      }

      socket.onmessage = (event) => {
        if (bootId === undefined) bootId = event.data
        else if (event.data !== bootId) {
          // the server restarted, so this is the moment to pick up whatever changed
          if (navigatingAway) setTimeout(() => window.location.reload(), navigationGracePeriod)
          else window.location.reload()
        }
      }

      // the server going away closes the socket, so keep retrying until it answers again and the message handler above takes over
      socket.onclose = connect
    }, reconnectDelay)
  }

  // wait for the page to finish loading before connecting for the first time, unless it already has, as it will for a script that was added to the page late
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', connect)
  else connect()

  window.addEventListener('beforeunload', () => { navigatingAway = true })
})()
