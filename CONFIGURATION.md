## API

These are the parameters you can pass to the constructor.

- `route` *[String]*: What Express route to put the client-side JS file on. If you pass a router mounted on a prefix instead of an app, the route is relative to that prefix. Default: `/express-browser-reload.js`.
- `skipDeletingConnections` *[Boolean]*: Whether to skip cleaning up connections when your app closes the Express server. `express-browser-reload` holds a WebSocket open to every page it is loaded on, and a socket handed off to an `upgrade` listener stops being tracked by the server, so an open WebSocket would otherwise keep `server.close()` from ever finishing. By default `express-browser-reload` wraps `server.close()` so that closing the server also destroys the WebSockets it opened. Everything else is left to `server.close()` itself, which drops idle keep-alive connections while letting requests still in flight finish normally. If you are already handling this on your Express server yourself, set this param to `true` to leave `server.close()` untouched. Default: `false`.

The constructor returns an object with the following method.

- `reload()`: Reloads every connected page without restarting the server. Useful when something the pages depend on has changed but the server doesn't need to restart to pick it up, such as after rebuilding static files. A connection that merely drops still doesn't reload the page. See [usage](./USAGE.md) for an example.

## How it shares the server

- The client script opens its WebSocket at the same URL it was loaded from (the `route` param), and `express-browser-reload` only answers WebSocket upgrades on that path. If you pass it a router or a sub-app, which could be mounted on a prefix, it answers upgrades on any path that ends with the `route` param, so choose a `route` that no other WebSocket's path ends with. Any other WebSocket your app runs on the same server, such as `socket.io` or `ws`, is left alone.
- `express-browser-reload` wraps the server's `shouldUpgradeCallback` so that `Upgrade` requests that aren't for it, such as the `Upgrade: h2c` that `curl --http2` sends, are still served as ordinary requests unless your app has an `upgrade` listener of its own to handle them. This requires Node.js 22.21.0, 24.9.0, or later.
- `express-browser-reload` is a development tool. It accepts a WebSocket from any page that asks for one and holds it open, so don't run it in production.
