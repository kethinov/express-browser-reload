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

require('../../express-browser-reload')(app, server, params)
