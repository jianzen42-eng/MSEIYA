#!/usr/bin/env node
// Minimal fake `dsh lib/bin.js` used by the rescue-core tests.
// Accepts the same --profile/--no-open/--port arguments and behaves like `dsh web`.
import http from 'node:http'

const args = process.argv.slice(2)
let port = 0
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--port') port = Number(args[i + 1])
}
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1')
  if (url.searchParams.has('token')) {
    response.statusCode = 200
    response.end('ok')
    return
  }
  response.statusCode = 401
  response.end('Unauthorized')
})
server.on('error', (error) => {
  process.stderr.write(`fake-dsh: ${error.message}\n`)
  process.exit(1)
})
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=fake-token-${port}\n`)
})
process.on('SIGTERM', () => process.exit(0))
