import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import { DuckDBService, createDuckDBService } from './service.js'

describe('DuckDBService', () => {
  let service: DuckDBService

  beforeAll(async () => {
    service = createDuckDBService({
      memory: '256MB',
      threads: 2,
    })
    await service.initialize()
  })

  afterAll(async () => {
    await service.close()
  })

  describe('initialization', () => {
    it('should initialize successfully', () => {
      expect(service.isReady()).toBe(true)
    })
  })

  describe('transaction', () => {
    const rows = (sql: string) => service.executeQuery(sql)

    beforeEach(async () => {
      await rows('CREATE OR REPLACE TABLE tx_a (n INTEGER); INSERT INTO tx_a VALUES (1)')
      await rows('CREATE OR REPLACE TABLE tx_b (n INTEGER)')
    })
    afterAll(async () => {
      await rows('DROP TABLE tx_a; DROP TABLE tx_b')
    })

    it('commits and returns the result', async () => {
      const result = await service.transaction(async (tx) => {
        await tx.executeQuery('DELETE FROM tx_a')
        expect(await rows('FROM tx_a')).toEqual([{ n: 1 }])
        return 'done'
      })
      expect(result).toBe('done')
      expect(await rows('FROM tx_a')).toEqual([])
    })

    it('undoes its own writes only', async () => {
      const failing = service.transaction(async (tx) => {
        await tx.executeQuery('DELETE FROM tx_a')
        await rows('INSERT INTO tx_b VALUES (2)')
        throw new Error('stop')
      })
      await expect(failing).rejects.toThrow('stop')
      expect(await rows('FROM tx_a')).toEqual([{ n: 1 }])
      expect(await rows('FROM tx_b')).toEqual([{ n: 2 }])
    })

    it('resolves names like the service, and keeps its sandbox', async () => {
      const strict = createDuckDBService({ memory: '128MB', threads: 1, sandbox: 'strict' })
      await strict.initialize()
      try {
        await strict.executeQuery('CREATE SCHEMA "o\'x"; CREATE TABLE "o\'x".t AS SELECT 3 AS n')
        await strict.executeQuery('CREATE TABLE t AS SELECT 4 AS n; USE "o\'x"')
        await strict.transaction(async (tx) => {
          expect(await tx.executeQuery('FROM t')).toEqual([{ n: 3 }])
          await expect(tx.executeQuery('INSTALL httpfs')).rejects.toThrow()
        })
        const reading = strict.transaction((tx) =>
          tx.executeQuery("SELECT * FROM read_text('/etc/hostname')")
        )
        await expect(reading).rejects.toThrow(/disabled by configuration/)
      } finally {
        await strict.close()
      }
    })
  })

  describe('query execution', () => {
    it('should execute simple SELECT query', async () => {
      const result = await service.executeQuery('SELECT 1 as test')
      expect(result).toHaveLength(1)
      expect(result[0]).toHaveProperty('test', 1)
    })

    it('should create and query a table', async () => {
      // Create table
      await service.executeQuery('CREATE TABLE test_table (id INTEGER, name VARCHAR)')

      // Insert data
      await service.executeQuery("INSERT INTO test_table VALUES (1, 'Alice'), (2, 'Bob')")

      // Query data
      const result = await service.executeQuery('SELECT * FROM test_table ORDER BY id')
      expect(result).toHaveLength(2)
      expect(result[0]).toEqual({ id: 1, name: 'Alice' })
      expect(result[1]).toEqual({ id: 2, name: 'Bob' })
    })

    it('should handle executeScalar correctly', async () => {
      const result = await service.executeScalar('SELECT COUNT(*) as count FROM test_table')
      expect(result).toEqual({ count: '2' })
    })
  })

  describe('table operations', () => {
    it('should check if table exists', async () => {
      const exists = await service.tableExists('test_table')
      expect(exists).toBe(true)

      const notExists = await service.tableExists('non_existent_table')
      expect(notExists).toBe(false)
    })

    it('should get row count', async () => {
      const count = await service.getRowCount('test_table')
      expect(count).toBe(2)
    })

    it('should get table columns', async () => {
      const columns = await service.getTableColumns('test_table')
      expect(columns).toHaveLength(2)
      expect(columns[0]).toHaveProperty('column_name', 'id')
      expect(columns[1]).toHaveProperty('column_name', 'name')
    })
  })

  describe('JSON operations', () => {
    it('should create table from JSON data', async () => {
      const jsonData = [
        { id: 1, value: 'test1' },
        { id: 2, value: 'test2' },
      ]

      await service.createTableFromJSON('json_table', jsonData)

      const result = await service.executeQuery('SELECT * FROM json_table')
      // DuckDB returns numbers as strings when stored in VARCHAR columns
      expect(result).toEqual([
        { id: '1', value: 'test1' },
        { id: '2', value: 'test2' },
      ])
    })

    it('stores non-string values as data, never as SQL', async () => {
      await service.executeQuery('CREATE TABLE json_victim (a INTEGER)')

      await service.createTableFromJSON('json_values', [
        { v: ['1); DROP TABLE json_victim; --'] },
        { v: { toString: 'x', nested: "it's" } },
        { v: [1, 2] },
        { v: true },
        { v: 1.5 },
        { v: "it's" },
        { v: null },
        {},
      ])

      expect(await service.tableExists('json_victim')).toBe(true)
      const rows = await service.executeQuery('SELECT v FROM json_values')
      expect(rows.map((row) => row.v)).toEqual([
        '["1); DROP TABLE json_victim; --"]',
        '{"toString":"x","nested":"it\'s"}',
        '[1,2]',
        'true',
        '1.5',
        "it's",
        null,
        null,
      ])
    })

    it('replaces an existing table and works in a non-default schema', async () => {
      await service.executeQuery('CREATE SCHEMA json_schema')
      await service.executeQuery('USE json_schema')
      try {
        await service.createTableFromJSON('json_again', [{ a: 1 }, { a: 2 }])
        await service.createTableFromJSON('json_again', [{ b: 'x' }])
        expect(await service.executeQuery('SELECT * FROM json_schema.json_again')).toEqual([
          { b: 'x' },
        ])
      } finally {
        await service.executeQuery('USE main')
      }
    })
  })

  describe('error handling', () => {
    it('should throw error for invalid SQL', async () => {
      await expect(service.executeQuery('SELECT * FROM non_existent_table')).rejects.toThrow()
    })
  })
})
