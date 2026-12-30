Here's a full sample app:

```javascript
const express = require('express')
const app = express()

app.get('/', (req, res) => {
  res.type('text/html')
  res.send(`<!doctype html>
<html>
  <head>
    <title>express-browser-reload express sample</title>
  </head>
  <body>
    <p>express-browser-reload express sample</p>
    <!-- include this script on every page of your project. express-browser-reload creates the route for it -->
    <script src="/express-browser-reload.js"></script>
  </body>
</html>`)
})

const server = app.listen(3000, (error) => {
  if (error) throw error
  console.log('🎧 express-browser-reload express sample app server is running on http://localhost:3000')
})

// params for express-browser-reload (currently set to the defaults)
const params = {
  route: '/express-browser-reload.js',
  skipDeletingConnections: false
}

require('express-browser-reload')(app, server, params)
```

Call it before you add any catch-all route, such as a 404 handler. Express matches routes in the order they were added, so a catch-all added first would answer the request for the script.

## Reloading pages without restarting the server

Pages reload on their own when the server restarts. To reload them while the server keeps running, such as after rebuilding static files, call `reload()` on the object `express-browser-reload` returns:

```javascript
const browserReload = require('express-browser-reload')(app, server, params)

// later on, once the new files are in place
browserReload.reload()
```

## Using a router mounted on a prefix

You can pass a router instead of an app. The script is then served under the prefix the router is mounted on:

```javascript
const router = express.Router()
app.use('/site', router)

require('express-browser-reload')(router, server)
```

Include the prefix in the script tag:

```html
<script src="/site/express-browser-reload.js"></script>
```
