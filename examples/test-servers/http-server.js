#!/usr/bin/env node
// Minimal MCP server over Streamable HTTP, to try `http://localhost:8080/mcp`.
import { createServer } from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

const PORT = Number(process.env.PORT ?? 8080)

createServer(async (request, response) => {
  if (new URL(request.url, 'http://localhost').pathname !== '/mcp') {
    response.writeHead(404).end()
    return
  }

  // Stateless: one server and one transport per request.
  const server = new McpServer({ name: 'http-test-server', version: '1.0.0' })
  server.registerResource('users', 'test://users', { mimeType: 'application/json' }, async () => ({
    contents: [
      {
        uri: 'test://users',
        mimeType: 'application/json',
        text: JSON.stringify([
          { id: 1, name: 'Alice' },
          { id: 2, name: 'Bob' },
        ]),
      },
    ],
  }))
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  response.on('close', () => server.close())
  await server.connect(transport)
  await transport.handleRequest(request, response)
}).listen(PORT, '127.0.0.1', () => {
  console.log(`MCP server on http://127.0.0.1:${PORT}/mcp`)
})
