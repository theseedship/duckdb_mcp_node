import { URL } from 'url'
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'

export type ServerTransport = 'stdio' | 'http' | 'websocket' | 'tcp'

const TRANSPORT_BY_PROTOCOL: Record<string, ServerTransport> = {
  'stdio:': 'stdio',
  'http:': 'http',
  'https:': 'http',
  'ws:': 'websocket',
  'wss:': 'websocket',
  'tcp:': 'tcp',
}

export interface ServerTarget {
  url: URL
  transport: ServerTransport
}

/**
 * Parse an MCP server URL. Both the attach policy and the code that opens the
 * connection go through this function, so a decision is always made on the
 * target that is really used. Forms that read differently as text and as a
 * parsed URL are refused. @since v1.7.5
 */
export function parseServerUrl(rawUrl: string): ServerTarget {
  // The URL parser silently drops or rewrites these characters.
  // eslint-disable-next-line no-control-regex
  if (typeof rawUrl !== 'string' || /[\u0000-\u0020\u007f\\]/.test(rawUrl)) {
    throw new Error(
      'Invalid server URL: whitespace, control characters and backslashes are refused'
    )
  }

  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error('Invalid server URL')
  }

  const transport = TRANSPORT_BY_PROTOCOL[url.protocol]
  if (!transport) {
    throw new Error(`Unsupported server URL scheme '${url.protocol}'`)
  }
  // `scheme://trusted@actual` connects to `actual`. The raw check also covers an
  // empty userinfo (`scheme://@actual`), which the parsed URL no longer shows.
  const authority = /^[^:]+:\/\/([^/?#]*)/.exec(rawUrl)?.[1]
  if (authority === undefined || authority.includes('@')) {
    throw new Error('Invalid server URL: expected scheme://target without user information')
  }
  if (!url.hostname && (transport !== 'stdio' || url.pathname.length <= 1)) {
    throw new Error('Invalid server URL: missing host or command')
  }

  return { url, transport }
}

/** Parse a server URL and refuse a transport that does not match its scheme. */
export function resolveServerTarget(rawUrl: string, transport: ServerTransport): ServerTarget {
  const target = parseServerUrl(rawUrl)
  if (target.transport !== transport) {
    throw new Error(
      `Transport '${transport}' does not match server URL scheme '${target.url.protocol}'`
    )
  }
  return target
}

/**
 * Command, arguments and environment for a stdio server:
 * `stdio://command?args=a,b` or `stdio:///absolute/path?args=a,b`.
 *
 * The child process gets the MCP SDK's default environment (PATH, HOME, …), not
 * the host's: the host environment usually holds credentials. Variables a server
 * needs are named in MCP_STDIO_ENV_ALLOWLIST (comma-separated).
 */
export function getStdioParameters({ url }: ServerTarget): {
  command: string
  args: string[]
  env: Record<string, string>
} {
  const env = getDefaultEnvironment()
  for (const entry of (process.env.MCP_STDIO_ENV_ALLOWLIST ?? '').split(',')) {
    const name = entry.trim()
    const value = name ? process.env[name] : undefined
    if (value !== undefined) env[name] = value
  }
  return {
    command: url.hostname || url.pathname,
    args: url.searchParams.get('args')?.split(',') ?? [],
    env,
  }
}

/**
 * URL to contact and HTTP headers to send: `header_<Name>=value` query parameters
 * become headers and are removed from the URL.
 */
export function getRequestTarget({ url }: ServerTarget): {
  url: string
  headers: Record<string, string>
} {
  const target = new URL(url.href)
  const headers: Record<string, string> = {}
  for (const [key, value] of url.searchParams) {
    if (key.startsWith('header_')) {
      headers[key.slice('header_'.length)] = value
      target.searchParams.delete(key)
    }
  }
  return { url: target.href, headers }
}

/**
 * Server URL for logs, errors and tool results: parameter values are hidden, since
 * headers, tokens and connection strings are passed there.
 */
export function redactServerUrl(rawUrl: string): string {
  let url: URL
  try {
    url = parseServerUrl(rawUrl).url
  } catch {
    return '(invalid server URL)'
  }
  const params = [...new Set(url.searchParams.keys())].map(
    (key) => `${encodeURIComponent(key)}=***`
  )
  const base = rawUrl.split(/[?#]/)[0]
  return params.length > 0 ? `${base}?${params.join('&')}` : base
}
