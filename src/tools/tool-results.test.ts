/** Results of the tools, against the real server and a real database. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { SpaceContext } from '../context/SpaceContext.js'
import { DuckDBService } from '../duckdb/service.js'
import { DuckDBMCPServer } from '../server/mcp-server.js'
import { withRowLimit } from '../utils/sql-statements.js'
import { dataHelperToolHandlers } from './data-helper-tools.js'
import { nativeToolHandlers } from './native-tools.js'

let folder: string
let duckdb: DuckDBService
let client: Client

beforeAll(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), 'tool-results-test-'))
  duckdb = new DuckDBService({ memory: '256MB', threads: 1 })
  await duckdb.initialize()
  await duckdb.executeQuery('CREATE TABLE numbers AS SELECT range AS id FROM range(50)')
  const server = new DuckDBMCPServer({ embeddedMode: true, duckdbService: duckdb })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} })
  await (server as any).server.connect(serverTransport)
  await client.connect(clientTransport)
})

afterAll(async () => {
  await client.close()
  await duckdb.close()
  await fs.rm(folder, { recursive: true, force: true })
})

async function call(name: string, args?: Record<string, unknown>) {
  const result = await client.callTool(args ? { name, arguments: args } : { name })
  return { isError: result.isError, body: JSON.parse((result.content as any)[0].text) }
}

describe('row limit', () => {
  const unlimited = [
    'SELECT * FROM numbers',
    'SELECT * FROM numbers;',
    'SELECT * FROM numbers -- all of them',
    'WITH n AS (SELECT * FROM numbers LIMIT 40) SELECT * FROM n',
    'SELECT * FROM (SELECT * FROM numbers LIMIT 40)',
    "SELECT id, 'LIMIT 5' AS label FROM numbers",
    '(SELECT * FROM numbers) UNION ALL (SELECT * FROM numbers)',
    'FROM numbers',
    'SELECT n.limit FROM (SELECT id AS "limit" FROM numbers) n',
    'SELECT id AS limit FROM numbers',
    '((SELECT * FROM numbers ORDER BY id))',
    '(SELECT * FROM numbers LIMIT 7) UNION ALL (SELECT * FROM numbers LIMIT 7)',
    'SELECT DISTINCT ON (id) (SELECT 1 LIMIT 1), id FROM numbers',
    'WITH n AS (SELECT * FROM numbers LIMIT 40) (SELECT * FROM n)',
  ]

  it.each(unlimited)('applies to: %s', async (sql) => {
    expect((await call('query_duckdb', { sql, limit: 3 })).body.rowCount).toBe(3)
    expect((await call('query_hybrid', { sql, limit: 3 })).body.rowCount).toBe(3)
    expect((await nativeToolHandlers.query_duckdb({ sql, limit: 3 }, { duckdb })).rowCount).toBe(3)
  })

  it.each([
    '(SELECT * FROM numbers LIMIT 7)',
    '((SELECT * FROM numbers LIMIT 7)) ORDER BY id',
    'WITH n AS (SELECT * FROM numbers) (SELECT * FROM n LIMIT 7)',
    'SELECT * FROM numbers FETCH FIRST 7 ROWS ONLY',
  ])('keeps the limit of: %s', async (sql) => {
    expect((await call('query_duckdb', { sql, limit: 3 })).body.rowCount).toBe(7)
  })

  it.each([
    'SELECT * FROM numbers ORDER BY id LIMIT 7',
    'DESCRIBE numbers',
    'SELECT 1; SELECT 2',
    'INSERT INTO numbers SELECT 1',
  ])('leaves unchanged: %s', (sql) => {
    expect(withRowLimit(sql, 3)).toBe(sql)
  })
})

describe('server', () => {
  it('flags failures and accepts a call without arguments', async () => {
    expect(await call('list_tables')).toMatchObject({ body: { success: true } })
    expect(await call('query_duckdb', { sql: 'SELECT * FROM missing' })).toMatchObject({
      isError: true,
      body: { success: false },
    })
    expect((await call('query_duckdb', { sql: 'SELECT 1' })).isError).toBeUndefined()
  })

  it('announces the package version and usable tool schemas', async () => {
    const { version } = JSON.parse(await fs.readFile('package.json', 'utf-8'))
    expect(client.getServerVersion()?.version).toBe(version)

    const { tools } = await client.listTools()
    expect(tools.every((tool) => tool.inputSchema.type === 'object')).toBe(true)
    expect(tools.find(({ name }) => name === 'motherduck.attach')?.inputSchema.properties).toEqual(
      expect.objectContaining({ token: expect.objectContaining({ type: 'string' }) })
    )
    expect(tools.map(({ name }) => name)).not.toContain('federate_query')
  })

  it('treats an mcp:// address in a string as text', async () => {
    const { body } = await call('query_duckdb', { sql: "SELECT 'mcp://a/b.csv' AS address" })
    expect(body.data).toEqual([{ address: 'mcp://a/b.csv' }])
  })
})

describe('data helpers', () => {
  it('keeps an average of zero and samples with a seed', async () => {
    const url = path.join(folder, 'data.parquet')
    await duckdb.executeQuery(
      `COPY (SELECT range - 50 AS n FROM range(101)) TO '${url}' (FORMAT parquet)`
    )
    const profile = await dataHelperToolHandlers['profile_parquet']({ url }, duckdb)
    expect(JSON.stringify(profile)).toMatch(/"avg":0\b/)

    const sample = () =>
      dataHelperToolHandlers['sample_parquet']({ url, method: 'random', n: 5, seed: 0 }, duckdb)
    const first: any = await sample()
    expect(first).toMatchObject({ success: true })
    expect(await sample()).toEqual(first)
  })
})

describe('DuckDBService', () => {
  it('binds query parameters', async () => {
    const sql = 'SELECT id FROM numbers WHERE id > ? AND $2 = $2 ORDER BY id LIMIT 1'
    const rows = await duckdb.executeQuery(sql.replace('?', '$1'), [10, "it's"])
    expect(rows.map(({ id }) => Number(id))).toEqual([11])
  })
})

describe('spaces', () => {
  it('load files into the space and refuse the tables of another one', async () => {
    const file = path.join(folder, 'data.csv')
    await fs.writeFile(file, 'name\nété\n')
    const space = new SpaceContext('team-a')
    const context = {
      duckdb,
      spaceId: 'team-a',
      applySpaceContext: (sql: string) => space.applyToQuery(sql),
    }
    expect(
      await nativeToolHandlers.load_csv({ path: file, table_name: 'people' }, context)
    ).toMatchObject({ success: true })
    expect(
      await nativeToolHandlers.query_duckdb({ sql: 'SELECT * FROM people' }, context)
    ).toMatchObject({ data: [{ name: 'été' }] })

    for (const table of ['space_b.secret', '"space_b".secret', 'numbers, SPACE_B.secret']) {
      expect(() => space.applyToQuery(`SELECT * FROM ${table}`)).toThrow('not allowed')
    }
    expect(space.applyToQuery('SELECT space_type FROM space_team_a.people')).toContain('space_type')
  })

  it.each([
    'SELECT * FROM space_b.secret',
    'SELECT * FROM memory.space_b.secret',
    'SELECT * FROM people p JOIN (space_b.secret s JOIN people q ON true) ON true',
    'SELECT * FROM people JOIN people q ON [1, 2] = [1, 2], space_b.secret',
    'SELECT * FROM space_b.secret, people AS space_b',
    'SELECT (SELECT max(v) FROM space_b.secret) FROM people',
    'SELECT * FROM people WHERE EXISTS (FROM space_b.secret)',
    'WITH s AS (FROM space_b.secret) FROM s',
    'FROM s: space_b.secret',
    'SELECT space_b.total(1)',
    "FROM query_table('space_b.secret')",
    "FROM query('FROM space_b.secret')",
    'SUMMARIZE space_b.secret',
    'PIVOT space_b.secret ON v',
    'INSERT INTO space_b.secret VALUES (1)',
    'INSERT INTO people SELECT * FROM space_b.secret',
    'UPDATE space_b.secret SET v = 1',
    'DELETE FROM people USING space_b.secret s WHERE true',
    'DROP TABLE IF EXISTS space_b.secret',
    'CREATE INDEX i ON space_b.secret (v)',
    "COPY space_b.secret TO 'out.csv'",
    'SELECT 1; FROM ducklake_space_b.main.secret',
  ])('refuse: %s', (sql) => {
    expect(() => new SpaceContext('team-a').applyToQuery(sql)).toThrow('not allowed')
  })

  it.each([
    "SELECT 'space_b.secret' AS label",
    'SELECT 1 -- space_b.secret',
    'SELECT id, space_stats.id FROM people AS space_stats',
    'SELECT * FROM people p JOIN people space_stats ON p.id = space_stats.id AND space_stats.id > 0',
    'SELECT max(space_stats.id), space_stats.id FROM people space_stats GROUP BY ALL',
    'SELECT EXTRACT(year FROM space_stats.day) FROM people space_stats',
    'SELECT 1 IS DISTINCT FROM space_stats.id FROM people space_stats',
    'SELECT space_info.city FROM people',
  ])('accept: %s', (sql) => {
    expect(() => new SpaceContext('team-a').applyToQuery(sql)).not.toThrow()
  })
})
