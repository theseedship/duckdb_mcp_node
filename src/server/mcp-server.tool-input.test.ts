/**
 * Arguments sent by an MCP client, against the real server and a real database:
 * in production mode nothing may change existing data without a confirmation.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { DuckDBService } from '../duckdb/service.js'
import { DuckDBMCPServer } from './mcp-server.js'

describe('tool arguments in production mode', () => {
  const originalEnv = { ...process.env }
  let duckdb: DuckDBService
  let client: Client
  let prompts: Array<{ message: string; description: string }>
  let accept: boolean

  beforeEach(async () => {
    process.env.MCP_SECURITY_MODE = 'production'
    delete process.env.MCP_SANDBOX
    prompts = []
    accept = false

    duckdb = new DuckDBService({ memory: '256MB', threads: 1 })
    await duckdb.initialize()
    await duckdb.executeQuery('CREATE TABLE victim AS SELECT range AS id FROM range(3)')
    await duckdb.executeQuery("CREATE TABLE nodes AS SELECT unnest(['a', 'b']) AS id")
    await duckdb.executeQuery("CREATE TABLE edges AS SELECT 'a' AS source, 'b' AS target")

    const server = new DuckDBMCPServer({ embeddedMode: true, duckdbService: duckdb })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    client = new Client(
      { name: 'test', version: '1.0.0' },
      { capabilities: { elicitation: { form: {} } } }
    )
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      const { message, requestedSchema } = request.params as any
      prompts.push({ message, description: requestedSchema.properties.confirm.description })
      return accept ? { action: 'accept', content: { confirm: true } } : { action: 'decline' }
    })
    await (server as any).server.connect(serverTransport)
    await client.connect(clientTransport)
  })

  afterEach(async () => {
    await client.close()
    await duckdb.close()
    process.env = { ...originalEnv }
  })

  const call = async (name: string, args: Record<string, unknown>) => {
    const result: any = await client.callTool({ name, arguments: args })
    return JSON.parse(result.content[0].text)
  }
  const victimRows = async () =>
    Number((await duckdb.executeQuery('SELECT count(*) AS n FROM victim'))[0].n)

  const INJECTED = '; DELETE FROM victim; --'
  const graph = {
    node_table: 'nodes',
    edge_table: 'edges',
    node_id_column: 'id',
    source_column: 'source',
    target_column: 'target',
  }

  it.each([
    ['query_duckdb', { sql: 'SELECT 1', limit: `1${INJECTED}` }],
    ['query_hybrid', { sql: 'SELECT 1', limit: `1${INJECTED}` }],
    ['graph.pagerank', { ...graph, filter: `true${INJECTED}` }],
    ['graph.modularity', { ...graph, community_column: 'id', filter: `true${INJECTED}` }],
    ['graph.export', { ...graph, format: 'json', filter: `true${INJECTED}` }],
    ['ducklake.attach', { catalogName: `x${INJECTED}`, catalogLocation: 'l' }],
    [
      'ducklake.attach',
      { catalogName: 'x', catalogLocation: `l', 'x', now(), now(), '{}')${INJECTED}` },
    ],
    ['ducklake.snapshots', { catalogName: `x${INJECTED}`, tableName: 't' }],
    [
      'ducklake.time_travel',
      { catalogName: `x${INJECTED}`, tableName: 't', query: 'SELECT 1', timestamp: 1 },
    ],
    ['motherduck.attach', { token: `t'${INJECTED}` }],
  ])('%s does not run SQL placed in its arguments: %j', async (name, args) => {
    await call(name, args)
    expect(await victimRows()).toBe(3)
  })

  it.each([
    'CREATE OR REPLACE TABLE victim AS SELECT 1 AS id WHERE false',
    'DROP SCHEMA main CASCADE',
    'DELETE/**/FROM victim',
    'WITH x AS (SELECT 1) DELETE FROM victim',
    'EXPLAIN ANALYZE DELETE FROM victim',
    'PREPARE p AS DELETE FROM victim; EXECUTE p',
    'WITH d AS (DELETE FROM victim RETURNING *) SELECT * FROM d',
  ])('asks before: %s', async (sql) => {
    const result = await call('query_duckdb', { sql })
    expect(result.error).toContain('user confirmation required')
    expect(prompts).toHaveLength(1)
    expect(await victimRows()).toBe(3)
  })

  it('runs the statement once confirmed, and shows it past any padding', async () => {
    accept = true
    const sql = `SET VARIABLE pad = '${'x'.repeat(5000)}'; DELETE FROM victim`
    expect((await call('query_duckdb', { sql })).success).toBe(true)
    expect(prompts).toEqual([
      {
        message: 'Destructive operation (DELETE). Confirm execution?',
        description: 'DELETE FROM victim',
      },
    ])
    expect(await victimRows()).toBe(0)
  })

  it('does not ask for a word inside a string', async () => {
    const result = await call('query_duckdb', { sql: "SELECT 'grant' AS word", limit: '5' })
    expect(result.data).toEqual([{ word: 'grant' }])
    expect(prompts).toHaveLength(0)
  })

  it.each([
    ['load_csv', { path: 'x.csv', table_name: 'VICTIM' }],
    ['load_parquet', { path: 'x.parquet', table_name: 'victim' }],
    ['load_csv', { path: 'x.csv', table_name: 'victim', sql: 'SELECT 1' }],
    ['create_virtual_table', { table_name: 'victim', resource_uri: 'mcp://a/b' }],
    ['motherduck.import_table', { cloudTable: 'victim' }],
    [
      'ducklake.snapshots',
      { catalogName: 'c', tableName: 'victim', action: 'rollback', version: 1 },
    ],
  ])('%s asks before replacing a table: %j', async (name, args) => {
    const result = await call(name, args)
    expect(result.error).toContain('user confirmation required')
    expect(prompts).toHaveLength(1)
  })

  it('does not ask when the table to load is new', async () => {
    await call('load_csv', { path: 'x.csv', table_name: 'brand_new' })
    expect(prompts).toHaveLength(0)
  })

  it('json_to_parquet never touches a table named by the caller', async () => {
    await call('json_to_parquet', {
      json_data: [{ a: 1 }],
      output_path: '/tmp/never-written.parquet',
      table_name: 'victim',
    })
    expect(await victimRows()).toBe(3)
    const left = await duckdb.executeQuery(
      "SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'temp_json%'"
    )
    expect(left).toEqual([])
  })
})
