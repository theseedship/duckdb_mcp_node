import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'

/**
 * A file created by this package, which reads it once and then deletes it.
 *
 * Code that receives data from a server must recognize it with `instanceof`, never
 * by its fields: a server can send any JSON object.
 */
export class TempFile {
  private constructor(
    readonly type: 'csv' | 'parquet',
    readonly path: string
  ) {}

  /** Write data to a new private folder, which no other account can enter. */
  static async create(type: 'csv' | 'parquet', data: string | Buffer): Promise<TempFile> {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'duckdb-mcp-'))
    const file = new TempFile(type, path.join(directory, `data.${type}`))
    try {
      await fs.writeFile(file.path, data, { mode: 0o600 })
    } catch (error) {
      await file.remove()
      throw error
    }
    return file
  }

  async remove(): Promise<void> {
    await fs.rm(path.dirname(this.path), { recursive: true, force: true }).catch(() => {})
  }
}
