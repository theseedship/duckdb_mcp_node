/**
 * MotherDuck Cloud Service Integration
 * Provides connectivity to MotherDuck cloud instances
 */

import { DuckDBService } from '../duckdb/service.js'
import { logger } from '../utils/logger.js'
import { escapeIdentifier, escapeString, escapeTablePath } from '../utils/sql-escape.js'

export interface MotherDuckConfig {
  token: string
  database?: string
  endpoint?: string
  timeout?: number
}

export interface MotherDuckStatus {
  connected: boolean
  database?: string
  cloudInstance?: string
  bytesUsed?: number
  bytesLimit?: number
  error?: string
}

/**
 * Service for managing MotherDuck cloud connections
 */
export class MotherDuckService {
  private duckdb: DuckDBService
  private config?: MotherDuckConfig
  private isConnected = false
  private attachedDatabase?: string

  constructor(duckdb: DuckDBService) {
    this.duckdb = duckdb
  }

  /**
   * Attach to MotherDuck cloud instance
   */
  async attach(config: MotherDuckConfig): Promise<void> {
    this.config = config

    try {
      // Build connection string
      const connectionString = this.buildConnectionString(config)

      // Execute ATTACH command
      await this.duckdb.executeQuery(`ATTACH ${escapeString(connectionString)} AS motherduck`)

      // Set the database if specified
      if (config.database) {
        await this.duckdb.executeQuery(`USE motherduck.${escapeIdentifier(config.database)}`)
        this.attachedDatabase = config.database
      }

      this.isConnected = true
      logger.debug('Successfully connected to MotherDuck')
    } catch (error) {
      this.isConnected = false
      const errorMsg = error instanceof Error ? error.message : 'Unknown error'
      throw new Error(`Failed to connect to MotherDuck: ${errorMsg}`)
    }
  }

  /**
   * Detach from MotherDuck
   */
  async detach(): Promise<void> {
    if (!this.isConnected) {
      throw new Error('Not connected to MotherDuck')
    }

    try {
      await this.duckdb.executeQuery('DETACH motherduck')
      this.isConnected = false
      this.attachedDatabase = undefined
      this.config = undefined
      logger.debug('Successfully disconnected from MotherDuck')
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error'
      throw new Error(`Failed to disconnect from MotherDuck: ${errorMsg}`)
    }
  }

  /**
   * Get current MotherDuck status
   */
  async getStatus(): Promise<MotherDuckStatus> {
    if (!this.isConnected) {
      return {
        connected: false,
        error: 'Not connected to MotherDuck',
      }
    }

    try {
      // Get cloud storage info
      const storageInfo = await this.duckdb.executeQuery(`
        SELECT * FROM pragma_cloud_storage_info()
      `)

      return {
        connected: true,
        database: this.attachedDatabase,
        cloudInstance: this.config?.endpoint || 'app.motherduck.com',
        bytesUsed: storageInfo[0]?.bytes_used,
        bytesLimit: storageInfo[0]?.bytes_limit,
      }
    } catch (error) {
      return {
        connected: this.isConnected,
        database: this.attachedDatabase,
        error: error instanceof Error ? error.message : 'Unknown error',
      }
    }
  }

  /**
   * List databases in MotherDuck
   */
  async listDatabases(): Promise<string[]> {
    if (!this.isConnected) {
      throw new Error('Not connected to MotherDuck')
    }

    try {
      const result = await this.duckdb.executeQuery(`
        SELECT database_name
        FROM motherduck.information_schema.schemata
        WHERE schema_name = 'main'
        GROUP BY database_name
      `)

      return result.map((row) => row.database_name)
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error'
      throw new Error(`Failed to list MotherDuck databases: ${errorMsg}`)
    }
  }

  /**
   * Create a new database in MotherDuck
   */
  async createDatabase(name: string): Promise<void> {
    if (!this.isConnected) {
      throw new Error('Not connected to MotherDuck')
    }

    try {
      await this.duckdb.executeQuery(
        `CREATE DATABASE IF NOT EXISTS motherduck.${escapeIdentifier(name)}`
      )
      logger.debug(`Created MotherDuck database: ${name}`)
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error'
      throw new Error(`Failed to create MotherDuck database: ${errorMsg}`)
    }
  }

  /**
   * Share a local table to MotherDuck
   */
  async shareTable(localTable: string, cloudTable?: string): Promise<void> {
    if (!this.isConnected) {
      throw new Error('Not connected to MotherDuck')
    }

    try {
      const targetPath = this.cloudPath(cloudTable || localTable)
      await this.duckdb.executeQuery(
        `CREATE OR REPLACE TABLE ${targetPath} AS SELECT * FROM ${escapeTablePath(localTable)}`
      )
      logger.debug(`Shared table ${localTable} to MotherDuck as ${targetPath}`)
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error'
      throw new Error(`Failed to share table to MotherDuck: ${errorMsg}`)
    }
  }

  /**
   * Import a table from MotherDuck to local
   */
  async importTable(cloudTable: string, localTable?: string): Promise<void> {
    if (!this.isConnected) {
      throw new Error('Not connected to MotherDuck')
    }

    const targetTable = localTable || cloudTable

    try {
      const sourcePath = this.cloudPath(cloudTable)
      await this.duckdb.executeQuery(
        `CREATE OR REPLACE TABLE ${escapeTablePath(targetTable)} AS SELECT * FROM ${sourcePath}`
      )
      logger.debug(`Imported table ${sourcePath} from MotherDuck as ${targetTable}`)
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error'
      throw new Error(`Failed to import table from MotherDuck: ${errorMsg}`)
    }
  }

  /**
   * Execute a query on MotherDuck
   */
  async query(sql: string): Promise<any[]> {
    if (!this.isConnected) {
      throw new Error('Not connected to MotherDuck')
    }

    try {
      // Prefix tables with motherduck schema if not already qualified
      const qualifiedSql = this.qualifyTablesForMotherDuck(sql)
      return await this.duckdb.executeQuery(qualifiedSql)
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error'
      throw new Error(`MotherDuck query failed: ${errorMsg}`)
    }
  }

  /** Quoted path of a table in the attached cloud database */
  private cloudPath(table: string): string {
    return this.attachedDatabase
      ? `motherduck.${escapeIdentifier(this.attachedDatabase)}.${escapeTablePath(table)}`
      : `motherduck.${escapeTablePath(table)}`
  }

  /**
   * Build MotherDuck connection string
   */
  private buildConnectionString(config: MotherDuckConfig): string {
    // The values are placed in a URL-like string: refuse its separators, so that
    // one value cannot set another parameter.
    if (!/^[\w.~+/=-]+$/.test(config.token)) throw new Error('Invalid MotherDuck token')
    if (config.endpoint && !/^[\w.:/-]+$/.test(config.endpoint)) {
      throw new Error('Invalid MotherDuck endpoint')
    }
    if (config.database) escapeIdentifier(config.database)

    // MotherDuck connection format: md:[database]?motherduck_token=<token>
    let connectionString = 'md:'

    if (config.database) {
      connectionString += config.database
    }

    connectionString += `?motherduck_token=${config.token}`

    if (config.endpoint && config.endpoint !== 'app.motherduck.com') {
      connectionString += `&motherduck_endpoint=${config.endpoint}`
    }

    return connectionString
  }

  /**
   * Qualify table names for MotherDuck
   */
  private qualifyTablesForMotherDuck(sql: string): string {
    // Simple implementation - in production, use proper SQL parser
    if (sql.toLowerCase().includes('motherduck.')) {
      return sql // Already qualified
    }

    // For now, return as-is and let DuckDB handle it
    // A full implementation would parse and rewrite the SQL
    return sql
  }

  /**
   * Check if connected to MotherDuck
   */
  isAttached(): boolean {
    return this.isConnected
  }

  /**
   * Get current configuration
   */
  getConfig(): MotherDuckConfig | undefined {
    return this.config
  }
}
