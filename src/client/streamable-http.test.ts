/** Attach over HTTP to a standard MCP server, built with the MCP SDK. */
import { afterEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'crypto'
import http from 'http'
import type { AddressInfo } from 'net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { MCPConnectionPool } from '../federation/ConnectionPool.js'
import { MCPClient } from './MCPClient.js'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => {
    server.close()
    server.closeAllConnections()
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function startServer(json = false) {
  const requests: Array<{ url?: string; key?: string | string[] }> = []
  const sessions = new Map<string, StreamableHTTPServerTransport>()
  const origin = await serve(async (request, response) => {
    requests.push({ url: request.url, key: request.headers['x-api-key'] })
    if (request.url !== '/mcp') return void response.writeHead(404).end()
    let transport = sessions.get(String(request.headers['mcp-session-id']))
    if (!transport) {
      const created = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        enableJsonResponse: json,
        onsessioninitialized: (id) => void sessions.set(id, created),
      })
      const server = new McpServer({ name: 'standard', version: '1.0.0' })
      server.registerResource('cities', 'data://cities', {}, async () => ({
        contents: [{ uri: 'data://cities', mimeType: 'text/csv', text: 'name\nOrléans\n' }],
      }))
      await server.connect(created)
      transport = created
    }
    await transport.handleRequest(request, response)
  })
  return { origin, requests }
}

function newClient() {
  const client = new MCPClient()
  cleanups.push(() => client.disconnectAll())
  return client
}

describe('standard HTTP MCP server', () => {
  it.each([
    ['event stream', false],
    ['JSON', true],
  ])('is attached and read (%s responses)', async (_name, json) => {
    const { origin, requests } = await startServer(json)
    const client = newClient()
    await client.attachServer(`${origin}/mcp?header_X-Api-Key=secret`, 'web', 'http')

    expect(await client.listResources('web')).toMatchObject([{ uri: 'data://cities' }])
    expect(await client.readResource('data://cities', 'web')).toBe('name\nOrléans\n')
    expect(requests.every(({ url, key }) => url === '/mcp' && key === 'secret')).toBe(true)
  })

  it('is reached through the connection pool', async () => {
    const { origin } = await startServer()
    const pool = new MCPConnectionPool()
    cleanups.push(() => pool.close())
    const client = await pool.getClient(`${origin}/mcp`)

    expect((await client.listResources()).resources).toHaveLength(1)
  })

  it('follows a redirect only within the same server', async () => {
    const { origin, requests } = await startServer()
    const elsewhere = await serve((_request, response) => {
      response.writeHead(307, { location: `${origin}/mcp` }).end()
    })
    const url = `${elsewhere}/mcp?header_X-Api-Key=secret`
    await expect(newClient().attachServer(url, 'web', 'http')).rejects.toThrow(/redirect/i)
    expect(requests).toEqual([])
  })

  it('reports a refused connection', async () => {
    await expect(newClient().attachServer('http://127.0.0.1:1/mcp', 'web', 'http')).rejects.toThrow(
      "Failed to attach server 'web'"
    )
  })
})
