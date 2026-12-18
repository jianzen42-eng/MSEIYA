#!/usr/bin/env node
// Minimal fake `dsh lib/bin.js` used by the rescue-core tests.
// Accepts the same --profile/--no-open/--port arguments and behaves like `dsh web`.
import http from 'node:http'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.env.DSH_RESCUE_HOME
const { apply } = await import(pathToFileURL(join(root, 'guard-plugin', 'index.js')))
const routes = new Map()
process.env.DSH_RESCUE_GUARD_GRACE_MS = '100'
apply({
  agents: { list: () => existsSync(join(root, 'task-active')) ? [{ status: 'running' }] : [] },
  webServer: { register: route => routes.set(route.path, route) },
  effect: fn => fn(),
})

const args = process.argv.slice(2)
let port = 0
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--port') port = Number(args[i + 1])
}
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1')
  if (routes.has(url.pathname)) {
    return routes.get(url.pathname).handler(request, response, { principal: { kind: 'owner' } })
  }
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
