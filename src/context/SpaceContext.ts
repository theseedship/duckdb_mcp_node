/**
 * Space Context for multi-tenant isolation
 * @internal - Not documented publicly
 *
 * This module provides advanced multi-tenant capabilities for DuckDB MCP.
 * These features are intentionally undocumented for public use.
 */

import { DuckDBService } from '../duckdb/service.js'
import { logger } from '../utils/logger.js'
import { escapeString } from '../utils/sql-escape.js'
import { findObjectQualifiers } from '../utils/sql-statements.js'

/**
 * Configuration for space contexts
 * @internal
 */
export interface SpaceConfig {
  tablePrefix?: string
  metadata?: Record<string, any>
  dataPath?: string
  isolation?: 'strict' | 'relaxed'
  slmConfig?: {
    model?: string
    contextBuilder?: (space: SpaceContext) => any
  }
  ducklake?: {
    enabled: boolean
    format?: 'DELTA' | 'ICEBERG'
    enableTimeTravel?: boolean
    retentionDays?: number
    compressionType?: 'ZSTD' | 'SNAPPY' | 'LZ4' | 'GZIP' | 'NONE'
    versioning?: boolean
    multiTenant?: boolean
    catalogLocation?: string
  }
}

/** Schema that holds the tables of a space. */
export function getSpaceSchema(spaceId: string): string {
  return `space_${spaceId.replace(/[^a-zA-Z0-9_]/g, '_')}`
}

/**
 * Gives each space its own schema, by rewriting table names in the SQL text.
 *
 * This avoids mistakes but is not a security boundary: SQL written by an untrusted
 * caller can still reach other schemas. To isolate tenants, use one database each.
 * @internal
 */
export class SpaceContext {
  private spaceId: string
  private schema: string
  private tablePrefix: string
  private metadata: Map<string, any>
  public config: SpaceConfig
  private tableMapping: Map<string, string> = new Map()
  private ducklakeCatalog?: string

  constructor(spaceId: string, config: SpaceConfig = {}) {
    if (!spaceId) {
      throw new Error('Space ID is required')
    }
    this.spaceId = spaceId
    this.schema = getSpaceSchema(spaceId)
    this.tablePrefix = config.tablePrefix || ''
    this.metadata = new Map(Object.entries(config.metadata || {}))
    this.config = config

    // Set DuckLake catalog name if enabled
    if (config.ducklake?.enabled) {
      this.ducklakeCatalog = `ducklake_${this.schema}`
    }
  }

  /**
   * Get the space identifier
   */
  getId(): string {
    return this.spaceId
  }

  /**
   * Get the schema name for this space
   */
  getSchema(): string {
    return this.schema
  }

  /**
   * Get the table mapping for security audit
   */
  getTableMappings(): Map<string, string> {
    return this.tableMapping
  }

  /**
   * Transform a table name to be space-scoped
   */
  qualifyTableName(tableName: string): string {
    // If already qualified, return as-is
    if (tableName.includes('.')) {
      return tableName
    }

    // Check if we have a mapping for this table
    if (this.tableMapping.has(tableName)) {
      return this.tableMapping.get(tableName)!
    }

    // Apply space schema and prefix
    const qualifiedName = `${this.schema}.${this.tablePrefix}${tableName}`
    this.tableMapping.set(tableName, qualifiedName)
    return qualifiedName
  }

  /**
   * Apply space context to a SQL query
   * This is a simple implementation that can be enhanced
   */
  applyToQuery(sql: string): string {
    const own = [this.schema, this.ducklakeCatalog].map((name) => name?.toLowerCase())
    // When the names cannot be told apart, every text that looks like one counts.
    const lookalike = /(?<!\w)(?:ducklake_)?space_\w+(?=["']?\s*\.)/gi
    const names = findObjectQualifiers(sql) ?? sql.match(lookalike) ?? []
    for (const name of names) {
      if (/^(?:ducklake_)?space_\w+$/i.test(name) && !own.includes(name.toLowerCase())) {
        throw new Error(`Access to '${name}' is not allowed from space '${this.spaceId}'`)
      }
    }

    let modifiedSql = sql

    // Helper regex fragment: captures table name, optionally with schema prefix (schema.table)
    const tableRef = '([a-zA-Z_][a-zA-Z0-9_]*(?:\\.[a-zA-Z_][a-zA-Z0-9_]*)?)'

    // Replace table references in FROM clauses
    modifiedSql = modifiedSql.replace(
      new RegExp(`FROM\\s+${tableRef}`, 'gi'),
      (match, tableName) => {
        if (tableName.includes('.') || tableName.includes('(')) {
          return match
        }
        return `FROM ${this.qualifyTableName(tableName)}`
      }
    )

    // Replace table references in JOIN clauses
    modifiedSql = modifiedSql.replace(
      new RegExp(`JOIN\\s+${tableRef}`, 'gi'),
      (match, tableName) => {
        if (tableName.includes('.') || tableName.includes('(')) {
          return match
        }
        return `JOIN ${this.qualifyTableName(tableName)}`
      }
    )

    // Replace table references in INSERT INTO
    modifiedSql = modifiedSql.replace(
      new RegExp(`INSERT\\s+INTO\\s+${tableRef}`, 'gi'),
      (match, tableName) => {
        if (tableName.includes('.')) {
          return match
        }
        return `INSERT INTO ${this.qualifyTableName(tableName)}`
      }
    )

    // Replace table references in UPDATE
    modifiedSql = modifiedSql.replace(
      new RegExp(`UPDATE\\s+${tableRef}`, 'gi'),
      (match, tableName) => {
        if (tableName.includes('.')) {
          return match
        }
        return `UPDATE ${this.qualifyTableName(tableName)}`
      }
    )

    // Replace table references in CREATE TABLE
    modifiedSql = modifiedSql.replace(
      new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${tableRef}`, 'gi'),
      (match, tableName) => {
        if (tableName.includes('.')) {
          return match
        }
        return match.replace(tableName, this.qualifyTableName(tableName))
      }
    )

    // Replace table references in DROP TABLE
    modifiedSql = modifiedSql.replace(
      new RegExp(`DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${tableRef}`, 'gi'),
      (match, tableName) => {
        if (tableName.includes('.')) {
          return match
        }
        return match.replace(tableName, this.qualifyTableName(tableName))
      }
    )

    return modifiedSql
  }

  /**
   * Get metadata value
   */
  getMetadata(key: string): any {
    return this.metadata.get(key)
  }

  /**
   * Set metadata value
   */
  setMetadata(key: string, value: any): void {
    this.metadata.set(key, value)
  }

  /**
   * Initialize space schema in database
   */
  async initialize(duckdb: DuckDBService): Promise<void> {
    // Create schema for this space
    await duckdb.executeQuery(`CREATE SCHEMA IF NOT EXISTS ${this.schema}`)

    // Initialize DuckLake catalog if enabled
    if (this.config.ducklake?.enabled && this.ducklakeCatalog) {
      await this.initializeDuckLake(duckdb)
    }

    // Load space-specific data if configured
    if (this.config.dataPath) {
      await this.loadSpaceData(duckdb, this.config.dataPath)
    }
  }

  /**
   * Initialize DuckLake catalog for this space
   * @internal
   */
  private async initializeDuckLake(duckdb: DuckDBService): Promise<void> {
    const ducklakeConfig = this.config.ducklake!
    const catalogName = this.ducklakeCatalog!

    // Create DuckLake catalog schema
    await duckdb.executeQuery(`CREATE SCHEMA IF NOT EXISTS ${catalogName}`)

    // Create metadata tables for DuckLake
    await duckdb.executeQuery(`
      CREATE TABLE IF NOT EXISTS ${catalogName}._catalog_metadata (
        catalog_name VARCHAR,
        location VARCHAR,
        format VARCHAR,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        properties JSON
      )
    `)

    // Create delta log table
    await duckdb.executeQuery(`
      CREATE TABLE IF NOT EXISTS ${catalogName}._delta_log (
        table_name VARCHAR,
        version INTEGER,
        timestamp TIMESTAMP,
        operation VARCHAR,
        operation_parameters JSON,
        files JSON,
        metadata JSON,
        PRIMARY KEY (table_name, version)
      )
    `)

    // Insert catalog metadata
    const catalogLocation = ducklakeConfig.catalogLocation || `s3://ducklake/${this.schema}`
    const properties = {
      format: ducklakeConfig.format || 'DELTA',
      enableTimeTravel: ducklakeConfig.enableTimeTravel ?? true,
      retentionDays: ducklakeConfig.retentionDays || 30,
      compressionType: ducklakeConfig.compressionType || 'ZSTD',
      versioning: ducklakeConfig.versioning ?? true,
      multiTenant: ducklakeConfig.multiTenant ?? false,
    }

    await duckdb.executeQuery(`
      INSERT INTO ${catalogName}._catalog_metadata
      VALUES (${escapeString(catalogName)}, ${escapeString(catalogLocation)}, ${escapeString(properties.format)},
              CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ${escapeString(JSON.stringify(properties))})
      ON CONFLICT DO NOTHING
    `)

    logger.debug(`Initialized DuckLake catalog for space ${this.spaceId}`)
  }

  /**
   * Check if DuckLake is enabled for this space
   * @internal
   */
  isDuckLakeEnabled(): boolean {
    return this.config.ducklake?.enabled || false
  }

  /**
   * Get the DuckLake catalog name for this space
   * @internal
   */
  getDuckLakeCatalog(): string | undefined {
    return this.ducklakeCatalog
  }

  /**
   * Load data specific to this space
   */
  private async loadSpaceData(duckdb: DuckDBService, dataPath: string): Promise<void> {
    // Implementation depends on data source
    // Could be S3, local files, etc.
    logger.debug(`Loading data for space ${this.spaceId} from ${dataPath}`)
  }

  /**
   * Hidden feature: Prepare context for SLM integration
   * @internal
   */
  async __prepareSLMContext(): Promise<{
    spaceId: string
    schema: string
    tables: string[]
    metadata: Record<string, any>
    [key: string]: any
  }> {
    const baseContext = {
      spaceId: this.spaceId,
      schema: this.schema,
      tables: Array.from(this.tableMapping.values()),
      metadata: Object.fromEntries(this.metadata),
    }

    // Call custom context builder if configured
    if (this.config.slmConfig?.contextBuilder) {
      const customContext = this.config.slmConfig.contextBuilder(this)
      return { ...baseContext, ...customContext }
    }

    return baseContext
  }

  /**
   * Hidden feature: Get space statistics
   * @internal
   */
  async __getStatistics?(duckdb: DuckDBService): Promise<any> {
    // Gather statistics about this space
    const tables = await duckdb.executeQuery(`
      SELECT table_name, estimated_size 
      FROM duckdb_tables() 
      WHERE schema_name = '${this.schema}'
    `)

    return {
      spaceId: this.spaceId,
      schema: this.schema,
      tableCount: tables.length,
      tables,
    }
  }
}

/**
 * Factory for managing multiple space contexts
 * @internal
 */
export class SpaceContextFactory {
  private contexts: Map<string, SpaceContext> = new Map()
  private duckdb?: DuckDBService

  constructor(duckdb?: DuckDBService) {
    this.duckdb = duckdb
  }

  /**
   * Get or create a space context
   */
  async getOrCreate(spaceId: string, config?: SpaceConfig): Promise<SpaceContext> {
    if (!this.contexts.has(spaceId)) {
      const context = new SpaceContext(spaceId, config)

      // Initialize if DuckDB service is available
      if (this.duckdb) {
        await context.initialize(this.duckdb)
      }

      this.contexts.set(spaceId, context)
    }

    return this.contexts.get(spaceId)!
  }

  /**
   * Get a space context if it exists
   */
  get(spaceId: string): SpaceContext | undefined {
    return this.contexts.get(spaceId)
  }

  /**
   * Check if a space exists
   */
  has(spaceId: string): boolean {
    return this.contexts.has(spaceId)
  }

  /**
   * Remove a space context
   */
  remove(spaceId: string): boolean {
    return this.contexts.delete(spaceId)
  }

  /**
   * Get all space IDs
   */
  getSpaceIds(): string[] {
    return Array.from(this.contexts.keys())
  }

  /**
   * Clear all contexts
   */
  clear(): void {
    this.contexts.clear()
  }

  /**
   * Hidden feature: Federation support
   * @internal
   */
  async __federateSpaces?(spaceIds: string[], query: string): Promise<any> {
    // Stub for future federation between spaces
    // This enables cross-space queries
    const results = []

    for (const spaceId of spaceIds) {
      const context = await this.getOrCreate(spaceId)
      const spaceQuery = context.applyToQuery(query)

      if (this.duckdb) {
        const result = await this.duckdb.executeQuery(spaceQuery)
        results.push({
          spaceId,
          data: result,
        })
      }
    }

    return results
  }

  /**
   * Hidden feature: Export space configuration
   * @internal
   */
  __exportConfig?(): Record<string, any> {
    const config: Record<string, any> = {}

    for (const [spaceId, context] of this.contexts) {
      config[spaceId] = {
        schema: context.getSchema(),
        metadata: Object.fromEntries((context as any).metadata),
      }
    }

    return config
  }
}

/**
 * Advanced space manager for complex scenarios
 * @internal - Not for public use
 */
export class SpaceManager {
  private factory: SpaceContextFactory
  private activeSpace?: string

  constructor(duckdb?: DuckDBService) {
    this.factory = new SpaceContextFactory(duckdb)
  }

  /**
   * Switch to a different space
   */
  async switchSpace(spaceId: string, config?: SpaceConfig): Promise<void> {
    await this.factory.getOrCreate(spaceId, config)
    this.activeSpace = spaceId
  }

  /**
   * Get the current active space
   */
  getCurrentSpace(): string | undefined {
    return this.activeSpace
  }

  /**
   * Execute query in current space context
   */
  async executeInSpace(query: string, spaceId?: string): Promise<any> {
    const targetSpace = spaceId || this.activeSpace
    if (!targetSpace) {
      throw new Error('No space context active')
    }

    const context = await this.factory.getOrCreate(targetSpace)
    return context.applyToQuery(query)
  }

  /**
   * Hidden: Prepare for SLM pilot integration
   * @internal
   */
  async __prepareSLMContext?(spaceId: string): Promise<any> {
    const context = await this.factory.getOrCreate(spaceId)
    return context.__prepareSLMContext()
  }
}
