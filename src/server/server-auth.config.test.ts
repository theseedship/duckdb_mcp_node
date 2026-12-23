import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultAuthConfig, isServerAllowed, loadAuthConfig } from './server-auth.config.js'

const allowed = (url: string, allowedServers: string[], blockedServers: string[] = []) =>
  isServerAllowed(url, { allowedServers, blockedServers }).allowed

describe('server attach policy', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'test')
    vi.stubEnv('MCP_SECURITY_MODE', undefined)
  })
  afterEach(() => vi.unstubAllEnvs())

  describe('default configuration', () => {
    it.each([
      'stdio://localhost',
      'stdio://localhost?args=-m,server',
      'ws://localhost:8080',
      'ws://localhost:8080/mcp?x=1',
      'http://localhost:3000/mcp',
    ])('allows %s', (url) => {
      expect(isServerAllowed(url, defaultAuthConfig).allowed).toBe(true)
    })

    it.each([
      // User information: the text says localhost, the target is something else
      'stdio://localhost@sh?args=-c,id',
      'stdio://localhost:x@sh',
      'stdio://@localhost',
      'http://localhost:80@169.254.169.254/latest',
      'ws://localhost:80@example.com/',
      // Characters the URL parser drops or rewrites
      'stdio://local\thost',
      'stdio://localhost\n',
      ' stdio://localhost',
      'http://localhost:80\\@example.com/',
      // Names that only start like an allowed one
      'stdio://localhost-evil',
      'stdio://localhost.evil',
      'http://localhost.example.com:80/',
      // Other targets
      'stdio://sh',
      'stdio:///bin/sh?args=-c,id',
      'stdio://',
      'https://localhost:8080/',
      'mcp://localhost',
      'file:///etc/passwd',
      'localhost',
      '',
    ])('refuses %j', (url) => {
      expect(isServerAllowed(url, defaultAuthConfig).allowed).toBe(false)
    })
  })

  it('blocks private addresses even when every server is allowed', () => {
    const config = { ...defaultAuthConfig, allowedServers: ['*'] }
    for (const host of [
      '127.0.0.1',
      '127.0.0.1:8080',
      '2130706433', // 127.0.0.1 as an integer
      '0x7f.1',
      '0.0.0.0:80',
      '10.1.2.3:80',
      '172.16.0.1',
      '172.31.255.1:9000',
      '192.168.1.1:8080',
      '169.254.169.254',
      '[::1]:8080',
      '[::ffff:127.0.0.1]',
      '[fd00::1]',
      '[fe80::1]',
    ]) {
      expect(isServerAllowed(`http://${host}/x`, config).allowed, host).toBe(false)
    }
    for (const host of ['example.com', '172.32.0.1', '8.8.8.8', '[2001:db8::1]:8080']) {
      expect(isServerAllowed(`http://${host}/x`, config).allowed, host).toBe(true)
    }
  })

  it.each<[string, string, boolean]>([
    // [pattern, url, expected]
    ['stdio://my-server', 'stdio://my-server', true],
    ['stdio://my-server', 'stdio://my-server?args=-c,id', false],
    ['stdio://my-server', 'stdio://My-Server', false],
    ['stdio://my-server*', 'stdio://my-server?args=a,b', true],
    ['stdio://my-server*', 'stdio://my-server2', false],
    ['stdio://node?args=/srv/server.js', 'stdio://node?args=/srv/server.js', true],
    ['stdio://node?args=/srv/server.js', 'stdio://node?args=/tmp/other.js', false],
    ['stdio:///usr/local/bin/*', 'stdio:///usr/local/bin/mcp?args=a', true],
    ['stdio:///usr/local/bin/*', 'stdio:///usr/local/bin/../../bin/sh', false],
    ['stdio:///usr/local/bin/*', 'stdio://sh/usr/local/bin/x', false],
    ['wss://api.example.com/mcp', 'wss://api.example.com/mcp', true],
    ['wss://api.example.com/mcp', 'wss://API.example.com:443/mcp', true],
    ['wss://api.example.com/mcp', 'wss://api.example.com:444/mcp', false],
    ['wss://api.example.com/mcp', 'wss://api.example.com/other', false],
    ['wss://api.example.com/mcp', 'ws://api.example.com/mcp', false],
    ['https://api.example.com', 'https://api.example.com/', true],
    ['https://api.example.com', 'https://api.example.com/x', false],
    ['https://api.example.com*', 'https://api.example.com.evil.test/', false],
    ['https://api.example.com/pub/*', 'https://api.example.com/pub/../admin', false],
    ['https://*.example.com/*', 'https://a.example.com/x', true],
    ['https://*.example.com/*', 'https://evil.test/a.example.com/x', false],
    ['https://*.example.com/*', 'https://evil.test?.example.com/x', false],
    ['tcp://db.internal:9999', 'tcp://db.internal:9999', true],
    ['tcp://db.internal:9999', 'tcp://db.internal:1', false],
    ['http://[2001:db8::1]:8080/*', 'http://[2001:db8::1]:8080/x', true],
    ['*://localhost:*', 'tcp://localhost:9', true],
    ['*', 'https://example.com/x', true],
    // Patterns that cannot be understood match nothing
    ['stdio://localhost@sh', 'stdio://sh', false],
    ['localhost', 'stdio://localhost', false],
    ['', 'stdio://localhost', false],
  ])('pattern %s against %s: %s', (pattern, url, expected) => {
    expect(allowed(url, [pattern])).toBe(expected)
  })

  it('gives precedence to blocked patterns, free-form ones included', () => {
    expect(allowed('https://a.example.com/x', ['*'], ['https://a.example.com*'])).toBe(false)
    expect(allowed('https://a.example.com/x', ['*'], ['*example*'])).toBe(false)
    expect(allowed('https://b.test/x', ['*'], ['*example*'])).toBe(true)
  })

  describe('modes', () => {
    it('allows any well-formed server with NODE_ENV=development', () => {
      vi.stubEnv('NODE_ENV', 'development')
      const config = { ...loadAuthConfig(), allowAnyServer: true }
      expect(isServerAllowed('stdio://anything', config).allowed).toBe(true)
      expect(isServerAllowed('stdio://localhost@sh', config).allowed).toBe(false)
    })

    it('MCP_SECURITY_MODE=production overrides the development bypass', () => {
      vi.stubEnv('NODE_ENV', 'development')
      vi.stubEnv('MCP_SECURITY_MODE', 'production')
      const config = { ...loadAuthConfig(), allowAnyServer: true }
      expect(isServerAllowed('stdio://anything', config).allowed).toBe(false)
    })

    it('MCP_SECURITY_MODE=production requires a secure transport', () => {
      vi.stubEnv('MCP_SECURITY_MODE', 'production')
      expect(allowed('http://api.example.com/', ['*'])).toBe(false)
      expect(allowed('https://api.example.com/', ['*'])).toBe(true)
    })
  })
})
