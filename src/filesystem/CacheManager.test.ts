import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { CacheManager } from './CacheManager.js'

describe.skipIf(process.platform === 'win32')('cache directory', () => {
  const uri = 'mcp://server/data.csv'
  let folder: string
  let cacheDir: string
  let cache: CacheManager

  beforeEach(async () => {
    folder = await fs.mkdtemp(path.join(os.tmpdir(), 'cache-test-'))
    cacheDir = path.join(folder, 'cache')
    cache = new CacheManager({ cacheDir })
  })

  afterEach(async () => {
    await cache.destroy()
    await fs.rm(folder, { recursive: true, force: true })
  })

  const mode = async (file: string) => (await fs.stat(file)).mode & 0o777

  it('is private and survives a restart', async () => {
    await cache.initialize()
    const cached = await cache.cacheResource(uri, 'a\n1\n', 'csv')
    expect(await mode(cacheDir)).toBe(0o700)
    expect(await mode(cached)).toBe(0o600)
    await cache.destroy()

    cache = new CacheManager({ cacheDir })
    await cache.initialize()
    expect(await cache.getCachedPath(uri)).toBe(cached)
  })

  it('never uses a path written in the metadata file', async () => {
    const other = path.join(folder, 'other.csv')
    await fs.writeFile(other, 'a\n1\n')
    await fs.mkdir(cacheDir, { mode: 0o700 })
    const item = { uri, localPath: other, format: 'csv', size: 4, hits: 0 }
    const dates = { cachedAt: '2020-01-01', expiresAt: '2999-01-01' }
    await fs.writeFile(
      path.join(cacheDir, '.cache-metadata.json'),
      JSON.stringify({ version: 1, items: [{ ...item, ...dates }] })
    )
    await cache.initialize()

    expect(await cache.getCachedPath(uri)).toBeNull()
    await cache.clearCache()
    await expect(fs.access(other)).resolves.toBeUndefined()
  })

  it.each([
    ['writable by others', () => fs.mkdir(cacheDir).then(() => fs.chmod(cacheDir, 0o777))],
    ['a symbolic link', () => fs.symlink(folder, cacheDir)],
  ])('is replaced when it is %s', async (_name, prepare) => {
    await prepare()
    await cache.initialize()
    const cached = await cache.cacheResource(uri, 'a\n1\n', 'csv')

    expect(path.dirname(cached)).toContain(path.join(os.tmpdir(), 'duckdb-mcp-cache-'))
    expect(await fs.readdir(folder)).toEqual(['cache'])
    await cache.clearCache()
    await fs.rm(path.dirname(cached), { recursive: true })
  })
})
