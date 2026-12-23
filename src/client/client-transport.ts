import { URL } from 'url'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { TCPTransport, WebSocketTransport } from '../protocol/index.js'
import { SDKTransportAdapter } from '../protocol/sdk-transport-adapter.js'
import {
  getRequestTarget,
  getStdioParameters,
  resolveServerTarget,
  type ServerTransport,
} from './server-url.js'

/** Create the transport that connects an MCP SDK client to a server URL. */
export function createClientTransport(url: string, transport: ServerTransport): Transport {
  const target = resolveServerTarget(url, transport)

  switch (transport) {
    case 'stdio':
      return new StdioClientTransport(getStdioParameters(target))

    case 'http': {
      const request = getRequestTarget(target)
      return new StreamableHTTPClientTransport(new URL(request.url), {
        requestInit: { headers: request.headers },
        // Elsewhere, a redirect could reach a server that the allowlist refuses.
        redirectPolicy: 'same-origin',
      })
    }

    case 'websocket': {
      const request = getRequestTarget(target)
      return new SDKTransportAdapter(new WebSocketTransport(request.url, request.headers))
    }

    case 'tcp':
      return new SDKTransportAdapter(
        new TCPTransport(target.url.hostname || 'localhost', parseInt(target.url.port || '9999'))
      )
  }
}
