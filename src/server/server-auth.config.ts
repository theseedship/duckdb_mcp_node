import type { URL } from 'url'
import { parseServerUrl, type ServerTarget } from '../client/server-url.js'
import { isProductionSecurityMode } from '../utils/security-mode.js'

/**
 * Server authentication configuration
 * Controls which MCP servers can be attached via federation
 */

export interface ServerAuthConfig {
  /** Allow attaching to any server (DANGEROUS - only for development) */
  allowAnyServer?: boolean

  /** List of allowed server patterns (see matchesServerPattern for the syntax) */
  allowedServers?: string[]

  /** List of blocked server patterns (takes precedence over allowed) */
  blockedServers?: string[]

  /** Require HTTPS/WSS for production mode */
  requireSecureTransport?: boolean

  /** Maximum number of servers that can be attached */
  maxAttachedServers?: number
}

/**
 * Default authentication configuration
 */
export const defaultAuthConfig: ServerAuthConfig = {
  allowAnyServer: process.env.NODE_ENV === 'development',
  allowedServers: [
    // Local development servers
    'stdio://localhost*',
    'ws://localhost:*',
    'http://localhost:*',

    // Known safe MCP servers (add your trusted servers here)
    // Example: 'stdio://github-mcp-server',
    // Example: 'wss://api.example.com/mcp',
  ],
  blockedServers: [
    // Block potential malicious patterns
    'stdio://../*',
    'stdio://~/*',
    // Loopback, unspecified, link-local and private addresses
    '*://0.*',
    '*://127.*',
    '*://169.254.*',
    '*://10.*',
    ...Array.from({ length: 16 }, (_, i) => `*://172.${16 + i}.*`),
    '*://192.168.*',
    '*://[::*', // ::, ::1 and IPv4-mapped addresses
    '*://[fc*',
    '*://[fd*',
    ...['8', '9', 'a', 'b'].map((digit) => `*://[fe${digit}*`),
  ],
  requireSecureTransport: process.env.NODE_ENV === 'production',
  maxAttachedServers: 10,
}

/**
 * Check if a server URL is allowed. The decision is made on the parsed URL, the
 * same one the clients connect to, never on the raw string.
 */
export function isServerAllowed(
  url: string,
  config: ServerAuthConfig = defaultAuthConfig
): { allowed: boolean; reason?: string } {
  let target: ServerTarget
  try {
    target = parseServerUrl(url)
  } catch (error) {
    return { allowed: false, reason: (error as Error).message }
  }

  const productionSecurity = isProductionSecurityMode()

  // Development mode bypass (use with caution)
  if (config.allowAnyServer && process.env.NODE_ENV === 'development' && !productionSecurity) {
    return { allowed: true }
  }

  // Check blocked servers first (takes precedence)
  for (const pattern of config.blockedServers ?? []) {
    // The plain text match keeps free-form patterns working; matching too much
    // is harmless for a blocklist.
    if (
      matchesServerPattern(target.url, pattern) ||
      glob(pattern, 'i').test(url) ||
      glob(pattern, 'i').test(target.url.href)
    ) {
      return {
        allowed: false,
        reason: `Server URL matches blocked pattern: ${pattern}`,
      }
    }
  }

  // Check if HTTPS/WSS is required (stdio is considered secure for local)
  if (
    (config.requireSecureTransport || productionSecurity) &&
    !['https:', 'wss:', 'stdio:'].includes(target.url.protocol)
  ) {
    return {
      allowed: false,
      reason: 'Secure transport (HTTPS/WSS) required in production mode',
    }
  }

  // Check allowed servers
  if (!config.allowedServers || config.allowedServers.length === 0) {
    return {
      allowed: false,
      reason: 'No servers are configured in the allowlist',
    }
  }

  if (config.allowedServers.some((pattern) => matchesServerPattern(target.url, pattern))) {
    return { allowed: true }
  }

  return {
    allowed: false,
    reason: `Server URL not in allowlist. Add '${url}' to allowedServers in configuration.`,
  }
}

const DEFAULT_PORTS: Record<string, string> = {
  'http:': '80',
  'ws:': '80',
  'https:': '443',
  'wss:': '443',
}

/** Compile a pattern where `*` matches any text and everything else is literal. */
function glob(pattern: string, flags = ''): RegExp {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${source}$`, `s${flags}`)
}

/**
 * Match a parsed URL against `scheme://target[:port][/path][?query]`, component
 * by component, so that a wildcard never extends into the next component:
 *
 * - `*` alone matches every server; the scheme can be `*`.
 * - `scheme://name` matches that exact host or command, with no path or query
 *   (for stdio: no arguments).
 * - `scheme://name*` and `scheme://name:*` match the same exact host or command
 *   with any port, path and query. They do not match `name-other`.
 * - `*.example.com` matches subdomains; `10.*` matches by prefix.
 * - After the target, `*` matches any text (`https://host/api/*`).
 *
 * A pattern that cannot be understood matches nothing.
 */
function matchesServerPattern(url: URL, pattern: string): boolean {
  if (pattern === '*') return true

  const parts =
    /^(\*|[a-z][a-z0-9+.-]*):\/\/(\[[^\]/?#@]*\]|[^:/?#@[\]]*)(?::(\*|\d+))?(\*)?([/?].*)?$/i.exec(
      pattern
    )
  if (!parts) return false
  const [, scheme, name, port, bracketWildcard, rest] = parts

  if (scheme !== '*' && `${scheme.toLowerCase()}:` !== url.protocol) return false

  // A trailing wildcard on the authority opens the port, path and query.
  let host = name
  let open = port === '*' || bracketWildcard !== undefined
  if (port === undefined && host.endsWith('*')) {
    open = true
    if (host !== '*' && !host.endsWith('.*')) host = host.slice(0, -1)
  }

  // Command names are case-sensitive, host names are not.
  if (!glob(host, url.protocol === 'stdio:' ? '' : 'i').test(url.hostname)) return false

  if (!open) {
    const defaultPort = DEFAULT_PORTS[url.protocol] ?? ''
    if ((url.port || defaultPort) !== (port ?? defaultPort)) return false
  }

  const actualRest = `${url.pathname || '/'}${url.search}`
  if (rest === undefined) return open || actualRest === '/'
  return glob(rest.startsWith('?') ? `/${rest}` : rest).test(actualRest)
}

/**
 * Load auth configuration from environment or config file
 */
export function loadAuthConfig(): ServerAuthConfig {
  const config: ServerAuthConfig = { ...defaultAuthConfig }

  // Override with environment variables if present
  if (process.env.MCP_ALLOWED_SERVERS) {
    config.allowedServers = process.env.MCP_ALLOWED_SERVERS.split(',').map((s) => s.trim())
  }

  if (process.env.MCP_BLOCKED_SERVERS) {
    config.blockedServers = process.env.MCP_BLOCKED_SERVERS.split(',').map((s) => s.trim())
  }

  if (process.env.MCP_ALLOW_ANY_SERVER === 'true') {
    config.allowAnyServer = true
  }

  if (process.env.MCP_MAX_ATTACHED_SERVERS) {
    config.maxAttachedServers = parseInt(process.env.MCP_MAX_ATTACHED_SERVERS, 10)
  }

  return config
}
