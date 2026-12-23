/**
 * Tests for DuckLake MCP Tools
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { DuckDBService, createDuckDBService } from '../duckdb/service.js'
import { SpaceContextFactory } from '../context/SpaceContext.js'
import { DuckLakeCatalog, DuckLakeService } from '../service/ducklake.js'
import { createDuckLakeToolHandlers, DuckLakeToolHandlers } from './ducklake-tools.js'

describe('DuckLakeToolHandlers', () => {
  let duckdb: DuckDBService
  let handlers: DuckLakeToolHandlers
  let spaceFactory: SpaceContextFactory

  beforeAll(async () => {
    // Create real DuckDB service for integration tests
    duckdb = createDuckDBService({
      memory: '256MB',
      threads: 2,
    })
    await duckdb.initialize()

    // Create handlers with real service
    handlers = new DuckLakeToolHandlers(duckdb)
    spaceFactory = new SpaceContextFactory(duckdb)
  })

  afterAll(async () => {
    await duckdb.close()
  })

  describe('initialization', () => {
    it('should create handlers with DuckDB service', () => {
      expect(handlers).toBeDefined()
      expect(handlers['duckdb']).toBe(duckdb)
    })

    it('should set space factory when provided', () => {
      handlers.setSpaceFactory(spaceFactory)
      expect(handlers['spaceFactory']).toBe(spaceFactory)
      expect(handlers['adapter']).toBeDefined()
    })
  })

  describe('attach', () => {
    it('should handle attach operation', async () => {
      const input = {
        catalogName: 'test_catalog',
        catalogLocation: 's3://test/location',
        format: 'DELTA' as const,
        enableTimeTravel: true,
        retentionDays: 30,
        compressionType: 'ZSTD' as const,
      }

      const result = await handlers.attach(input)

      // Should return a result object with success flag
      expect(result).toBeDefined()
      expect(result).toHaveProperty('success')

      // If S3 isn't configured, it should fail gracefully
      if (!result.success) {
        expect(result).toHaveProperty('error')
      } else {
        expect(result).toHaveProperty('catalogName')
        expect(result).toHaveProperty('location')
      }
    })

    it('should handle S3 configuration in attach', async () => {
      const input = {
        catalogName: 'test_s3_catalog',
        catalogLocation: 's3://test/location',
        s3Config: {
          endpoint: 'http://localhost:9000',
          region: 'us-east-1',
          accessKeyId: 'test',
          secretAccessKey: 'test',
          useSSL: false,
        },
      }

      const result = await handlers.attach(input)

      expect(result).toBeDefined()
      expect(result).toHaveProperty('success')
    })
  })

  describe('snapshots', () => {
    it('should handle snapshots list operation', async () => {
      const input = {
        catalogName: 'test_catalog',
        tableName: 'test_table',
        action: 'list' as const,
      }

      const result = await handlers.snapshots(input)

      expect(result).toBeDefined()
      expect(result).toHaveProperty('success')

      // Should fail if catalog doesn't exist
      if (!result.success) {
        expect(result).toHaveProperty('error')
        expect(result.error).toContain('not found')
      }
    })

    it('should require version for details action', async () => {
      const input = {
        catalogName: 'test_catalog',
        tableName: 'test_table',
        action: 'details' as const,
        // Missing version
      }

      const result = await handlers.snapshots(input)

      expect(result).toBeDefined()
      expect(result.success).toBe(false)
      expect(result.error).toContain('Version required')
    })

    it('should require targetTableName for clone action', async () => {
      const input = {
        catalogName: 'test_catalog',
        tableName: 'test_table',
        action: 'clone' as const,
        version: 1,
        // Missing targetTableName
      }

      const result = await handlers.snapshots(input)

      expect(result).toBeDefined()
      expect(result.success).toBe(false)
      expect(result.error).toContain('targetTableName required')
    })
  })

  describe('timeTravel', () => {
    it('should handle time travel query', async () => {
      const input = {
        catalogName: 'test_catalog',
        tableName: 'test_table',
        query: 'SELECT * FROM test_table',
        timestamp: '2025-01-01T00:00:00Z',
        limit: 100,
      }

      const result = await handlers.timeTravel(input)

      expect(result).toBeDefined()
      expect(result).toHaveProperty('success')

      // Should fail if catalog doesn't exist or table not found
      if (!result.success) {
        expect(result).toHaveProperty('error')
        // Error message varies - could be "not found" or "No data found"
        expect(typeof result.error).toBe('string')
      }
    })

    it('should handle numeric version for time travel', async () => {
      const input = {
        catalogName: 'test_catalog',
        tableName: 'test_table',
        query: 'SELECT * FROM test_table',
        timestamp: 1,
        limit: 100,
      }

      const result = await handlers.timeTravel(input)

      expect(result).toBeDefined()
      expect(result).toHaveProperty('success')
    })
  })

  describe('error handling', () => {
    it('should handle unknown action in snapshots', async () => {
      const input = {
        catalogName: 'test_catalog',
        tableName: 'test_table',
        action: 'invalid_action' as any,
      }

      const result = await handlers.snapshots(input)

      expect(result).toBeDefined()
      expect(result.success).toBe(false)
      expect(result.error).toContain('Unknown action')
    })
  })

  describe('versions backed by data files', () => {
    let dir: string
    let tools: ReturnType<typeof createDuckLakeToolHandlers>
    let catalog: DuckLakeCatalog
    const table = { catalogName: 'files', tableName: 'items' }
    const ids = async (name = 'items') =>
      (await duckdb.executeQuery(`SELECT id FROM ${name} ORDER BY id`)).map((row) => row.id)

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "duck'lake-"))
      const file = (name: string) => join(dir, `${name}.parquet`)
      const write = (name: string, sql: string) => duckdb.exportToFile(sql, file(name), 'parquet')
      await write('a', "SELECT 1 AS id, 'it''s' AS label")
      await write('b', "SELECT 2 AS id, 'b' AS label")

      const service = new DuckLakeService(duckdb)
      catalog = await service.createCatalog('files', dir)
      await catalog.commitTransaction('items', { additions: [file('a')], deletions: [] })
      await catalog.commitTransaction('items', { additions: [file('b')], deletions: [] })
      await catalog.commitTransaction('items', { additions: [], deletions: [] }, 'OPTIMIZE')
      await duckdb.executeQuery(
        "CREATE TABLE items (label VARCHAR NOT NULL, id INTEGER); INSERT INTO items VALUES ('z', 9)"
      )
      tools = createDuckLakeToolHandlers(duckdb)
    })

    afterEach(async () => {
      await duckdb.executeQuery('DROP SCHEMA IF EXISTS ducklake_files CASCADE')
      await duckdb.executeQuery('DROP TABLE IF EXISTS items; DROP TABLE IF EXISTS copy')
      rmSync(dir, { recursive: true, force: true })
    })

    it('restores a complete version and logs it', async () => {
      const result = await tools['ducklake.snapshots']({ ...table, action: 'rollback', version: 1 })
      expect(result).toMatchObject({ success: true })
      expect(await duckdb.executeQuery('SELECT id, label FROM items')).toEqual([
        { id: 1, label: "it's" },
      ])
      expect(await catalog.getTableVersion('items')).toBe(4)

      // The new version records the whole table, so it can be restored in turn.
      const again = await tools['ducklake.snapshots']({
        ...table,
        action: 'rollback',
        version: '4',
      })
      expect(again).toMatchObject({ success: true })
      expect(await ids()).toEqual([1])
    })

    it.each([
      [2, 'only part of its data files'],
      [3, 'records no data file'],
      [99, 'No data found'],
      ['1 OR 1=1', 'Invalid version'],
    ])('leaves the table alone when version %s cannot be restored', async (version, message) => {
      const result = await tools['ducklake.snapshots']({ ...table, action: 'rollback', version })
      expect(result.success).toBe(false)
      expect(result.error).toContain(message)
      expect(await ids()).toEqual([9])
    })

    it('undoes everything when a step fails', async () => {
      await duckdb.executeQuery('ALTER TABLE items ALTER id SET DATA TYPE DATE USING NULL')
      const result = await tools['ducklake.snapshots']({ ...table, action: 'rollback', version: 1 })
      expect(result.success).toBe(false)
      expect(await duckdb.executeQuery('SELECT label FROM items')).toEqual([{ label: 'z' }])
      expect(await catalog.getTableVersion('items')).toBe(3)
    })

    it('keeps the writes other requests make while a rollback fails', async () => {
      await duckdb.executeQuery('ALTER TABLE items ALTER id SET DATA TYPE DATE USING NULL')
      await duckdb.executeQuery('CREATE OR REPLACE TABLE other (n INTEGER)')
      const others = async () => {
        for (let n = 0; n < 50; n++) await duckdb.executeQuery(`INSERT INTO other VALUES (${n})`)
      }
      const [result] = await Promise.all([
        tools['ducklake.snapshots']({ ...table, action: 'rollback', version: 1 }),
        others(),
      ])
      expect(result.success).toBe(false)
      const [{ count }] = await duckdb.executeQuery('SELECT count(*)::INTEGER AS count FROM other')
      expect(count).toBe(50)
      await duckdb.executeQuery('DROP TABLE other')
    })

    describe('when a temporary object has the name of the table', () => {
      const rollback = async (tableName: string) => {
        const [{ files }] = await duckdb.executeQuery(
          'SELECT files FROM ducklake_files._delta_log WHERE version = 1'
        )
        const additions = JSON.parse(files).map((file: { path: string }) => file.path)
        if (tableName !== 'items') {
          await catalog.commitTransaction(tableName, { additions, deletions: [] })
        }
        return tools['ducklake.snapshots']({ ...table, tableName, action: 'rollback', version: 1 })
      }

      it.each([
        ['TABLE', 'items'],
        ['TABLE', 'main.items'],
        ['TABLE', 'MAIN.Items'],
        ['VIEW', 'items'],
        ['VIEW', 'main.items'],
      ])('refuses a temporary %s given as %s', async (kind, name) => {
        await duckdb.executeQuery(`CREATE TEMP ${kind} items AS SELECT 5 AS id`)
        const result = await rollback(name)
        await duckdb.executeQuery(`DROP ${kind} temp.items`)
        expect(result.error).toContain('temporary table or view')
        expect(await ids()).toEqual([9])
      })

      it('restores the permanent table when its full name is given', async () => {
        await duckdb.executeQuery('CREATE TEMP TABLE items AS SELECT 5 AS id')
        const result = await rollback('memory.main.items')
        expect(await ids()).toEqual([5])
        await duckdb.executeQuery('DROP TABLE temp.items')
        expect(result).toMatchObject({ success: true })
        expect(await ids()).toEqual([1])
      })
    })

    it('clones a version', async () => {
      const args = { ...table, action: 'clone', version: 1, targetTableName: 'copy' }
      expect(await tools['ducklake.snapshots'](args)).toMatchObject({ success: true })
      expect(await ids('copy')).toEqual([1])
    })

    it('lists by default and refuses an unknown action', async () => {
      const list = await tools['ducklake.snapshots'](table)
      expect(list.snapshots).toHaveLength(3)
      const unknown = await tools['ducklake.snapshots']({ ...table, action: 'purge' })
      expect(unknown).toMatchObject({ success: false })
      expect(unknown.error).toContain('Invalid arguments')
    })

    it('queries a past version, read-only', async () => {
      const query = 'SELECT label FROM items ORDER BY id;'
      const args = { ...table, timestamp: 1, query }
      expect((await tools['ducklake.time_travel'](args)).data).toEqual([{ label: "it's" }])

      for (const unsafe of ['SELECT 1; DELETE FROM items', 'DELETE FROM items']) {
        const refused = await tools['ducklake.time_travel']({ ...args, query: unsafe })
        expect(refused.error).toContain('Invalid query')
      }
      expect(await ids()).toEqual([9])
    })
  })
})
