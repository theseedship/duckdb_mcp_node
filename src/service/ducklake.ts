/**
 * DuckLake Service - Lakehouse metadata layer for DuckDB
 * Provides ACID transactions, time travel, and versioning on top of Parquet files
 * Similar to Delta Lake but optimized for DuckDB
 */

import { DuckDBService } from '../duckdb/service.js'
import { z } from 'zod'
import { logger } from '../utils/logger.js'
import { escapeIdentifier, escapeString, escapeTablePath } from '../utils/sql-escape.js'

// Configuration schema for DuckLake
export const DuckLakeOptionsSchema = z.object({
  format: z.enum(['DELTA', 'ICEBERG']).default('DELTA'),
  versioning: z.boolean().default(true),
  multiTenant: z.boolean().default(false),
  compressionType: z.enum(['ZSTD', 'SNAPPY', 'LZ4', 'GZIP', 'NONE']).default('ZSTD'),
  enableTimeTravel: z.boolean().default(true),
  retentionDays: z.number().min(1).max(365).default(30),
})

export type DuckLakeOptions = z.infer<typeof DuckLakeOptionsSchema>

// Delta log entry schema
export const DeltaLogEntrySchema = z.object({
  version: z.number(),
  timestamp: z.date(),
  operation: z.enum(['CREATE', 'APPEND', 'UPDATE', 'DELETE', 'MERGE', 'OPTIMIZE']),
  operationParameters: z.record(z.string(), z.any()).optional(),
  files: z.array(
    z.object({
      path: z.string(),
      size: z.number(),
      modificationTime: z.date(),
      dataChange: z.boolean(),
      stats: z
        .object({
          numRecords: z.number(),
          minValues: z.record(z.string(), z.any()).optional(),
          maxValues: z.record(z.string(), z.any()).optional(),
          nullCounts: z.record(z.string(), z.number()).optional(),
        })
        .optional(),
    })
  ),
  metadata: z.record(z.string(), z.any()).optional(),
})

export type DeltaLogEntry = z.infer<typeof DeltaLogEntrySchema>

// Change set for transactions
export interface ChangeSet {
  additions: string[] // Paths to new Parquet files
  deletions: string[] // Paths to removed Parquet files
  metadata?: Record<string, any>
}

/** Quoted name of the schema that holds a catalog. */
function catalogSchema(name: string): string {
  return escapeIdentifier(`ducklake_${name}`)
}

/** Validate a version before it is placed in a query. */
export function parseVersion(version: unknown): number {
  const value = typeof version === 'string' && version.trim() !== '' ? Number(version) : version
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Invalid version: it must be a non-negative integer')
  }
  return value
}

export class DuckLakeService {
  private catalogs: Map<string, DuckLakeCatalog> = new Map()

  constructor(private duckdb: DuckDBService) {
    logger.debug('DuckLake service initialized')
  }

  /**
   * Create a new DuckLake catalog
   * A catalog is a collection of tables managed by DuckLake
   */
  async createCatalog(
    name: string,
    location: string,
    options: Partial<DuckLakeOptions> = {}
  ): Promise<DuckLakeCatalog> {
    const config = DuckLakeOptionsSchema.parse(options)
    const schema = catalogSchema(name)

    // Create catalog directory structure
    const catalogSql = `
      -- Create DuckLake catalog
      CREATE SCHEMA IF NOT EXISTS ${schema};

      -- Create metadata tables
      CREATE TABLE IF NOT EXISTS ${schema}._catalog_metadata (
        catalog_name VARCHAR,
        location VARCHAR,
        format VARCHAR,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        properties JSON
      );

      -- Create delta log table
      CREATE TABLE IF NOT EXISTS ${schema}._delta_log (
        table_name VARCHAR,
        version INTEGER,
        timestamp TIMESTAMP,
        operation VARCHAR,
        operation_parameters JSON,
        files JSON,
        metadata JSON,
        PRIMARY KEY (table_name, version)
      );

      -- Insert catalog metadata
      INSERT INTO ${schema}._catalog_metadata
      VALUES (${escapeString(name)}, ${escapeString(location)}, ${escapeString(config.format)}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ${escapeString(JSON.stringify(config))});
    `

    await this.duckdb.executeQuery(catalogSql)

    const catalog = new DuckLakeCatalog(name, location, config, this.duckdb)
    this.catalogs.set(name, catalog)

    logger.debug(`DuckLake catalog '${name}' created at ${location}`)
    return catalog
  }

  /**
   * Get an existing catalog
   */
  async getCatalog(name: string): Promise<DuckLakeCatalog | undefined> {
    if (this.catalogs.has(name)) {
      return this.catalogs.get(name)
    }

    // Try to load from database
    const schema = catalogSchema(name)
    const result = await this.duckdb
      .executeQuery(
        `
      SELECT * FROM ${schema}._catalog_metadata
      WHERE catalog_name = ${escapeString(name)}
      LIMIT 1
    `
      )
      .catch(() => null)

    if (result && result.length > 0) {
      const metadata = result[0]
      const options = JSON.parse(metadata.properties)
      const catalog = new DuckLakeCatalog(name, metadata.location, options, this.duckdb)
      this.catalogs.set(name, catalog)
      return catalog
    }

    return undefined
  }

  /**
   * List all available catalogs
   */
  async listCatalogs(): Promise<string[]> {
    const result = await this.duckdb.executeQuery(`
      SELECT DISTINCT schema_name
      FROM information_schema.schemata
      WHERE schema_name LIKE 'ducklake_%'
    `)

    return result.map((row: any) => row.schema_name.replace('ducklake_', ''))
  }
}

/**
 * DuckLake Catalog - Manages a collection of tables with ACID properties
 */
export class DuckLakeCatalog {
  /** Quoted schema name */
  private readonly schema: string

  constructor(
    public readonly name: string,
    public readonly location: string,
    public readonly options: DuckLakeOptions,
    private duckdb: Pick<DuckDBService, 'executeQuery'> &
      Partial<Pick<DuckDBService, 'transaction'>>
  ) {
    this.schema = catalogSchema(name)
  }

  /**
   * Create a managed table in the catalog. `schema` is a SQL column list: never
   * build it from untrusted input.
   */
  async createTable(tableName: string, schema: string, partitionBy?: string[]): Promise<void> {
    // Create the table
    await this.duckdb.executeQuery(`
      CREATE TABLE ${this.schema}.${escapeTablePath(tableName)} ${schema}
    `)

    // Initialize delta log
    await this.commitTransaction(tableName, {
      additions: [],
      deletions: [],
      metadata: {
        operation: 'CREATE_TABLE',
        schema: schema,
        partitionBy: partitionBy,
      },
    })

    logger.debug(`DuckLake table '${tableName}' created in catalog '${this.name}'`)
  }

  /**
   * Time travel query - query data at a specific point in time
   */
  async timeTravel(
    tableName: string,
    timestamp: Date | number // timestamp or version number
  ): Promise<any[]> {
    const source = await this.snapshotSource(tableName, timestamp)
    return source ? await this.duckdb.executeQuery(`SELECT * FROM ${source}`) : []
  }

  /**
   * Table function that reads the data files recorded at a version, or null when
   * that version records none.
   */
  async snapshotSource(tableName: string, timestamp: Date | number): Promise<string | null> {
    if (!this.options.enableTimeTravel) {
      throw new Error('Time travel is not enabled for this catalog')
    }

    let version: number

    if (typeof timestamp === 'number') {
      version = parseVersion(timestamp)
    } else {
      if (isNaN(timestamp.getTime())) throw new Error('Invalid timestamp')

      // Find the version at the given timestamp
      const result = await this.duckdb.executeQuery(`
        SELECT MAX(version) as version
        FROM ${this.schema}._delta_log
        WHERE table_name = ${escapeString(tableName)}
          AND timestamp <= '${timestamp.toISOString()}'
      `)
      version = result[0]?.version || 0
    }

    // Get the files at that version
    const deltaLog = await this.getDeltaLog(tableName, version)

    if (!deltaLog) {
      throw new Error(`No data found for table '${tableName}' at version ${version}`)
    }

    const filePaths = deltaLog.files.filter((f) => f.dataChange).map((f) => escapeString(f.path))
    return filePaths.length > 0 ? `read_parquet([${filePaths.join(', ')}])` : null
  }

  /**
   * Replace the content of a table with the files recorded at `version`.
   *
   * Refuses when those files are not the whole table (for example a version that
   * only added some), because the other rows would be lost. The table and the log
   * change together or not at all, without involving concurrent queries.
   */
  async rollback(tableName: string, version: number): Promise<number> {
    if (!this.duckdb.transaction) {
      throw new Error('Rollback requires a DuckDB service that provides transaction()')
    }
    // Before the transaction: a failed lookup would abort it.
    const target = await this.resolveTable(tableName)
    return this.duckdb.transaction((tx) =>
      new DuckLakeCatalog(this.name, this.location, this.options, tx).restore(
        tableName,
        version,
        target
      )
    )
  }

  /** Body of `rollback`; every query of this catalog runs in its transaction. */
  private async restore(tableName: string, version: number, target: string): Promise<number> {
    const source = await this.snapshotSource(tableName, version)
    if (!source) {
      throw new Error(
        `Version ${version} of '${tableName}' records no data file: nothing to restore, the table is unchanged`
      )
    }
    const recorded = await this.recordedFiles(tableName, version)
    const files = (await this.getDeltaLog(tableName, version))!.files
    const restored = new Set(files.filter((f) => f.dataChange).map((f) => f.path))
    if ([...recorded].some((path) => !restored.has(path))) {
      throw new Error(
        `Version ${version} of '${tableName}' records only part of its data files: the table is unchanged`
      )
    }

    const current = await this.recordedFiles(tableName)
    await this.duckdb.executeQuery(`DELETE FROM ${target}`)
    await this.duckdb.executeQuery(`INSERT INTO ${target} BY NAME SELECT * FROM ${source}`)
    return this.commitTransaction(tableName, {
      additions: [...restored],
      deletions: [...current].filter((path) => !restored.has(path)),
      metadata: {
        operation: 'ROLLBACK',
        toVersion: version,
        timestamp: new Date().toISOString(),
      },
    })
  }

  /** Data files in the table after replaying the log up to `version`. */
  private async recordedFiles(tableName: string, version?: number): Promise<Set<string>> {
    const entries = await this.duckdb.executeQuery(`
      SELECT files FROM ${this.schema}._delta_log
      WHERE table_name = ${escapeString(tableName)}
      ${version === undefined ? '' : `AND version <= ${parseVersion(version)}`}
      ORDER BY version
    `)
    const paths = new Set<string>()
    for (const entry of entries) {
      for (const file of JSON.parse(entry.files || '[]') as DeltaLogEntry['files']) {
        if (file.dataChange) paths.add(file.path)
        else paths.delete(file.path)
      }
    }
    return paths
  }

  /** Quoted path of the table: the one in the catalog when there is one. */
  private async resolveTable(tableName: string): Promise<string> {
    const managed = `${this.schema}.${escapeTablePath(tableName)}`
    const exists = await this.duckdb
      .executeQuery(`SELECT 1 FROM ${managed} LIMIT 0`)
      .then(() => true)
      .catch(() => false)
    if (exists) return managed

    // DuckDB looks for `name` and `main.name` among temporary objects first. The
    // transaction does not see them: it would reach a permanent table instead.
    const dot = tableName.lastIndexOf('.')
    const qualifier = tableName.slice(0, Math.max(dot, 0)).toLowerCase()
    const name = tableName.slice(dot + 1)
    if (['', 'main', 'temp', 'temp.main'].includes(qualifier)) {
      const temporary = await this.duckdb.executeQuery(`
        SELECT 1 FROM information_schema.tables
        WHERE table_catalog = 'temp' AND lower(table_name) = lower(${escapeString(name)})
      `)
      if (temporary.length > 0) {
        throw new Error(`'${tableName}' is a temporary table or view: it cannot be rolled back`)
      }
    }
    return escapeTablePath(tableName)
  }

  /**
   * Get the current version of a table
   */
  async getTableVersion(tableName: string): Promise<number> {
    const result = await this.duckdb.executeQuery(`
      SELECT MAX(version) as version
      FROM ${this.schema}._delta_log
      WHERE table_name = ${escapeString(tableName)}
    `)

    return result[0]?.version || 0
  }

  /**
   * Commit a transaction with ACID guarantees
   */
  async commitTransaction(
    tableName: string,
    changes: ChangeSet,
    operation: DeltaLogEntry['operation'] = 'UPDATE'
  ): Promise<number> {
    const currentVersion = await this.getTableVersion(tableName)
    const newVersion = currentVersion + 1

    // Build file entries
    const files = [
      ...changes.additions.map((path) => ({
        path,
        size: 0, // Would calculate actual size
        modificationTime: new Date(),
        dataChange: true,
        stats: undefined,
      })),
      ...changes.deletions.map((path) => ({
        path,
        size: 0,
        modificationTime: new Date(),
        dataChange: false, // Marked for deletion
        stats: undefined,
      })),
    ]

    // Insert delta log entry
    await this.duckdb.executeQuery(`
      INSERT INTO ${this.schema}._delta_log
      VALUES (
        ${escapeString(tableName)},
        ${newVersion},
        CURRENT_TIMESTAMP,
        ${escapeString(operation)},
        ${escapeString(JSON.stringify(changes.metadata || {}))},
        ${escapeString(JSON.stringify(files))},
        '{}'
      )
    `)

    logger.debug(`Committed transaction for ${tableName} at version ${newVersion}`)

    return newVersion
  }

  /**
   * Get delta log entry for a specific version
   */
  async getDeltaLog(tableName: string, version?: number): Promise<DeltaLogEntry | null> {
    const versionClause =
      version !== undefined
        ? `AND version = ${parseVersion(version)}`
        : 'ORDER BY version DESC LIMIT 1'

    const result = await this.duckdb.executeQuery(`
      SELECT * FROM ${this.schema}._delta_log
      WHERE table_name = ${escapeString(tableName)}
      ${versionClause}
    `)

    if (result.length === 0) {
      return null
    }

    const row = result[0]
    return {
      version: row.version,
      timestamp: new Date(row.timestamp),
      operation: row.operation,
      operationParameters: JSON.parse(row.operation_parameters || '{}'),
      files: JSON.parse(row.files || '[]'),
      metadata: JSON.parse(row.metadata || '{}'),
    }
  }

  /**
   * Optimize table by compacting small files
   */
  async optimizeTable(tableName: string): Promise<void> {
    // This would implement file compaction logic
    // For now, just log the operation
    await this.commitTransaction(
      tableName,
      {
        additions: [],
        deletions: [],
        metadata: {
          operation: 'OPTIMIZE',
          timestamp: new Date().toISOString(),
        },
      },
      'OPTIMIZE'
    )

    logger.debug(`Optimized DuckLake table '${tableName}'`)
  }

  /**
   * Vacuum old versions based on retention policy
   */
  async vacuum(tableName: string): Promise<void> {
    const cutoffDate = new Date()
    cutoffDate.setDate(cutoffDate.getDate() - this.options.retentionDays)

    await this.duckdb.executeQuery(`
      DELETE FROM ${this.schema}._delta_log
      WHERE table_name = ${escapeString(tableName)}
        AND timestamp < '${cutoffDate.toISOString()}'
        AND version < (
          SELECT MAX(version) - 1
          FROM ${this.schema}._delta_log
          WHERE table_name = ${escapeString(tableName)}
        )
    `)

    logger.debug(`Vacuumed old versions of ${tableName} older than ${cutoffDate.toISOString()}`)
  }
}
