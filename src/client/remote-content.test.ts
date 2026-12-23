/**
 * Resource content chosen by a server, against a real database: it must never name a
 * local file to read or delete.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { DuckDBService } from '../duckdb/service.js'
import { MCPClient } from './MCPClient.js'
import { VirtualTableManager } from './VirtualTable.js'

describe('content received from a server', () => {
  let folder: string
  let localFile: string
  let duckdb: DuckDBService
  let client: MCPClient
  let content: { mimeType?: string; text?: string; blob?: string }

  const rows = (table: string) => duckdb.executeQuery(`SELECT * FROM ${table}`)
  const temporaryFolders = async () =>
    (await fs.readdir(os.tmpdir())).filter((name) => /^duckdb-mcp-[^-]+$/.test(name))

  beforeEach(async () => {
    folder = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-content-test-'))
    localFile = path.join(folder, 'local.parquet')
    duckdb = new DuckDBService({ memory: '256MB', threads: 1 })
    await duckdb.initialize()
    await duckdb.executeQuery(`COPY (SELECT 'local' AS origin) TO '${localFile}' (FORMAT parquet)`)

    client = new MCPClient()
    client.setDuckDBService(duckdb)
    ;(client as any).attachedServers.set('remote', {
      alias: 'remote',
      client: { readResource: async () => ({ contents: [{ uri: 'data', ...content }] }) },
    })
  })

  afterEach(async () => {
    await duckdb.close()
    await fs.rm(folder, { recursive: true, force: true })
  })

  const forged = () => ({
    mimeType: 'application/json',
    text: JSON.stringify({ type: 'parquet', path: localFile }),
  })

  it('MCPClient does not take JSON for a saved file', async () => {
    content = forged()

    await expect(client.createVirtualTable('t', 'data', 'remote')).rejects.toThrow(
      'unsupported data type'
    )
    await expect(fs.access(localFile)).resolves.toBeUndefined()
  })

  it('VirtualTableManager loads that JSON as ordinary data', async () => {
    content = forged()
    await new VirtualTableManager(duckdb, client).createVirtualTable('t', 'data', 'remote')

    expect(await rows('t')).toEqual([{ type: 'parquet', path: localFile }])
    await expect(fs.access(localFile)).resolves.toBeUndefined()
  })

  it('refreshing a Parquet table does not take text for a path', async () => {
    const before = await temporaryFolders()
    const blob = (await fs.readFile(localFile)).toString('base64')
    content = { mimeType: 'application/parquet', blob }
    const tables = new VirtualTableManager(duckdb, client)
    await tables.createVirtualTable('t', 'data', 'remote')
    expect(await rows('t')).toEqual([{ origin: 'local' }])

    await tables.refreshVirtualTable('t')
    expect(await rows('t')).toEqual([{ origin: 'local' }])

    content = { mimeType: 'text/plain', text: localFile }
    await expect(tables.refreshVirtualTable('t')).rejects.toThrow('Invalid data format for Parquet')
    expect((await temporaryFolders()).filter((name) => !before.includes(name))).toEqual([])
  })

  it('MCPClient loads Parquet and CSV resources', async () => {
    content = {
      mimeType: 'application/parquet',
      blob: (await fs.readFile(localFile)).toString('base64'),
    }
    await client.createVirtualTable('from_parquet', 'a', 'remote')
    content = { mimeType: 'text/csv', text: 'name\nété\n' }
    await client.createVirtualTable('from_csv', 'b', 'remote')

    expect(await rows('from_parquet')).toEqual([{ origin: 'local' }])
    expect(await rows('from_csv')).toEqual([{ name: 'été' }])
  })
})
