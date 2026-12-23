import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { MCPClient } from './MCPClient.js'
import { MCPConnectionPool } from '../federation/ConnectionPool.js'
import { VirtualFilesystem } from '../filesystem/VirtualFilesystem.js'
import { ResourceRegistry } from '../federation/ResourceRegistry.js'
import { mcpAttach } from '../tools/duckdb-mcp-tools.js'
import {
  getRequestTarget,
  getStdioParameters,
  parseServerUrl,
  redactServerUrl,
  resolveServerTarget,
} from './server-url.js'

describe('server URLs', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('resolves the command and arguments', () => {
    const params = (url: string) => {
      const { command, args } = getStdioParameters(parseServerUrl(url))
      return [command, args]
    }
    expect(params('stdio://python?args=-m,server')).toEqual(['python', ['-m', 'server']])
    expect(params('stdio:///usr/bin/node?args=a.js')).toEqual(['/usr/bin/node', ['a.js']])
  })

  it('sends header parameters as headers only', () => {
    const target = resolveServerTarget('https://host/mcp?header_X-Api-Key=secret&v=1', 'http')
    expect(getRequestTarget(target)).toEqual({
      url: 'https://host/mcp?v=1',
      headers: { 'X-Api-Key': 'secret' },
    })
  })

  it('hides parameter values in the displayed URL', () => {
    expect(redactServerUrl('https://host/mcp?header_X-Api-Key=secret&v=1#x')).toBe(
      'https://host/mcp?header_X-Api-Key=***&v=***'
    )
    expect(redactServerUrl('stdio://npx?args=--token,secret')).toBe('stdio://npx?args=***')
    expect(redactServerUrl('tcp://host:9999')).toBe('tcp://host:9999')
    expect(redactServerUrl('https://user:secret@host/')).toBe('(invalid server URL)')
  })

  it('refuses a transport that does not match the scheme', () => {
    expect(() => resolveServerTarget('http://sh/', 'stdio')).toThrow(/does not match/)
    expect(() => resolveServerTarget('stdio://sh', 'http')).toThrow(/does not match/)
  })

  it('does not hand the host environment to stdio servers', () => {
    vi.stubEnv('PROBE_SECRET', 's3cret')
    vi.stubEnv('PROBE_TOKEN', 'token')
    const target = parseServerUrl('stdio://x')
    expect(getStdioParameters(target).env).not.toHaveProperty('PROBE_SECRET')
    expect(getStdioParameters(target).env.PATH).toBe(process.env.PATH)

    vi.stubEnv('MCP_STDIO_ENV_ALLOWLIST', ' PROBE_TOKEN , MISSING,')
    const { env } = getStdioParameters(target)
    expect(env.PROBE_TOKEN).toBe('token')
    expect(env).not.toHaveProperty('PROBE_SECRET')
    expect(env).not.toHaveProperty('MISSING')
  })
})

// Real processes: a probe command on PATH records that it was started.
describe.skipIf(process.platform === 'win32')('no unintended process start', () => {
  let dir: string
  let marker: string

  const setup = () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-probe-'))
    marker = path.join(dir, 'started')
    fs.writeFileSync(path.join(dir, 'probecmd'), `#!/bin/sh\necho "$@" >> '${marker}'\n`, {
      mode: 0o755,
    })
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`)
    vi.stubEnv('NODE_ENV', 'test')
  }
  const started = () => fs.existsSync(marker)

  afterEach(() => {
    vi.unstubAllEnvs()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('the probe works', async () => {
    setup()
    await new MCPClient().attachServer('stdio://probecmd', 'a').catch(() => {})
    expect(started()).toBe(true)
  })

  it('MCPClient refuses user information and mismatched schemes', async () => {
    setup()
    const client = new MCPClient()
    await expect(client.attachServer('stdio://localhost@probecmd', 'a')).rejects.toThrow()
    await expect(client.attachServer('http://probecmd/', 'a', 'stdio')).rejects.toThrow()
    expect(started()).toBe(false)
  })

  it('mcpAttach applies the allowlist', async () => {
    setup()
    for (const url of ['stdio://probecmd', 'stdio://localhost@probecmd']) {
      await expect(mcpAttach({ url, alias: 'a' })).rejects.toThrow(/attachment blocked/)
    }
    expect(started()).toBe(false)
  })

  it('the pool reports the connection error after its retries', async () => {
    const pool = new MCPConnectionPool({ retryAttempts: 2, retryDelay: 1 })
    try {
      await expect(pool.getClient('tcp://127.0.0.1:1?key=secret')).rejects.toThrow(
        /tcp:\/\/127\.0\.0\.1:1\?key=\*\*\* after 2 attempts: .*ECONNREFUSED/
      )
    } finally {
      await pool.close()
    }
  })

  it('the pool starts a command only for stdio URLs', async () => {
    setup()
    const pool = new MCPConnectionPool({ retryAttempts: 4, retryDelay: 1 })
    try {
      for (const url of ['mcp://probecmd', 'stdio://localhost@probecmd', 'http://probecmd:1']) {
        await expect(pool.getClient(url)).rejects.toThrow()
      }
    } finally {
      await pool.close()
    }
    expect(started()).toBe(false)
  })

  it('a server name taken from SQL must be a plain, allowed name', async () => {
    setup()
    const pool = new MCPConnectionPool({ retryAttempts: 1 })
    const vfs = new VirtualFilesystem(new ResourceRegistry(), pool, {
      autoConnect: true,
      cacheConfig: { cacheDir: path.join(dir, 'cache') },
    })
    try {
      expect(await vfs.resolveURI('mcp://probecmd/x.json')).toBeNull()
      expect(started()).toBe(false)

      vi.stubEnv('MCP_ALLOWED_SERVERS', 'stdio://probecmd*')
      expect(await vfs.resolveURI('mcp://probecmd?args=injected/x.json')).toBeNull()
      expect(started()).toBe(false)

      await vfs.resolveURI('mcp://probecmd/x.json')
      expect(started()).toBe(true)
    } finally {
      await pool.close()
    }
  })
})
