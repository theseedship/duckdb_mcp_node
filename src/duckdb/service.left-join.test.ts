import { afterEach, describe, expect, it } from 'vitest'
import { DuckDBInstance } from '@duckdb/node-api'
import { DuckDBService, UNSAFE_OPTIMIZERS } from './service.js'

/**
 * DuckDB 2.0.1 returns wrong results for these LEFT JOIN queries, without an
 * error for the first three. The service turns off the optimizer passes at fault.
 */
const CASES = [
  {
    name: 'duckdb#27641: comparison on a sum',
    setup: [
      'CREATE TABLE t(v INTEGER)',
      'INSERT INTO t VALUES (-1), (2)',
      'CREATE TABLE s(k BOOLEAN)',
    ],
    sql: 'SELECT (sum(v) > 0)::VARCHAR AS r FROM t LEFT JOIN s ON k',
    expected: 'true',
  },
  {
    name: 'duckdb#27641: silent overflow',
    setup: [
      'CREATE TABLE t(v BIGINT)',
      'INSERT INTO t VALUES (9223372036854775807), (9223372036854775807)',
      'CREATE TABLE s(k BOOLEAN)',
    ],
    sql: 'SELECT sum(v)::VARCHAR AS r FROM t LEFT JOIN s ON k',
    expected: '18446744073709551614',
  },
  {
    name: 'duckdb#27652: missing row',
    setup: [
      'CREATE TABLE a AS FROM (VALUES (1), (2)) v(k)',
      'CREATE TABLE b AS FROM (VALUES (1, 100)) v(k, v)',
      'CREATE TABLE c AS FROM (VALUES (1, 1), (2, 2)) v(k, v)',
    ],
    sql: `SELECT a.k::VARCHAR AS r FROM a LEFT JOIN b ON a.k = b.k
      JOIN c ON a.k = c.k AND (b.v IS NULL OR c.v = 1) WHERE b.k IS NULL`,
    expected: '2',
  },
  {
    name: 'duckdb#27652: INTERNAL error',
    setup: [
      'CREATE TABLE a AS FROM (VALUES (1), (2)) v(k)',
      'CREATE TABLE b AS FROM (VALUES (1, 100), (1, NULL)) v(k, v)',
      'CREATE TABLE c AS FROM (VALUES (1, 1), (2, 2)) v(k, v)',
    ],
    sql: `SELECT a.k::VARCHAR AS r FROM a LEFT JOIN b ON a.k = b.k
      JOIN c ON a.k = c.k AND (b.v IS NULL OR c.v = 1) WHERE b.k IS NULL`,
    expected: '2',
  },
]

describe('LEFT JOIN results on DuckDB 2.x', () => {
  let service: DuckDBService | undefined

  afterEach(async () => {
    await service?.close()
    service = undefined
  })

  it.each(CASES)('$name: the service answers correctly', async ({ setup, sql, expected }) => {
    service = new DuckDBService({ allowUnsignedExtensions: false })
    await service.initialize()
    for (const statement of setup) await service.executeQuery(statement)
    expect(await service.executeQuery(sql)).toEqual([{ r: expected }])
  })

  // Fails once DuckDB is fixed. When all four fail, remove UNSAFE_OPTIMIZERS.
  it.each(CASES)('$name: the engine alone is still wrong', async ({ setup, sql, expected }) => {
    const instance = await DuckDBInstance.create(':memory:')
    const connection = await instance.connect()
    try {
      for (const statement of setup) await connection.run(statement)
      const answer = await connection.runAndReadAll(sql).then(
        (reader) => JSON.stringify(reader.getRowsJson()),
        (error: Error) => error.message
      )
      expect(answer).not.toBe(JSON.stringify([[expected]]))
    } finally {
      connection.closeSync()
      instance.closeSync()
    }
  })

  it.each(['off', 'no-local-fs', 'strict'] as const)(
    'keeps the setting with sandbox=%s, and locks it when hardened',
    async (sandbox) => {
      service = new DuckDBService({ allowUnsignedExtensions: false, sandbox })
      await service.initialize()
      const setting = "SELECT current_setting('disabled_optimizers')::VARCHAR AS off"
      expect(await service.executeQuery(setting)).toEqual([{ off: UNSAFE_OPTIMIZERS }])
      const change = service.executeQuery("SET GLOBAL disabled_optimizers=''")
      if (sandbox === 'off') await expect(change).resolves.toBeDefined()
      else await expect(change).rejects.toThrow(/locked/)
    }
  )
})
