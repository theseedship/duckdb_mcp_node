import { afterEach, describe, expect, it, vi } from 'vitest'
import { FederationManager } from './index.js'
import { MCPConnectionPool } from './ConnectionPool.js'
import type { DuckDBService } from '../duckdb/service.js'

describe('FederationManager.unregisterServer', () => {
  afterEach(() => vi.restoreAllMocks())

  it('closes the pooled connection once no alias uses the URL', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    vi.spyOn(MCPConnectionPool.prototype as any, 'createConnection').mockImplementation(
      async (url) => ({
        url,
        transport: 'stdio',
        client: { close },
        connectedAt: new Date(),
        lastUsed: new Date(),
        useCount: 1,
        healthy: true,
      })
    )
    const federation = new FederationManager({ duckdb: {} as DuckDBService })
    try {
      await federation.registerServer('a', 'stdio://server')
      await federation.registerServer('b', 'stdio://server')

      await federation.unregisterServer('a')
      expect(close).not.toHaveBeenCalled()

      await federation.unregisterServer('b')
      await federation.unregisterServer('unknown')
      expect(close).toHaveBeenCalledTimes(1)
      expect(federation.listServers()).toEqual([])
    } finally {
      await federation.cleanup()
    }
  })
})
