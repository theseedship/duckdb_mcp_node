import { DuckDBInstance, DuckDBConnection } from '@duckdb/node-api'
import { z } from 'zod'
import { performance } from 'perf_hooks'
import { escapeIdentifier, escapeString, escapeFilePath } from '../utils/sql-escape.js'
import { toReadOnlySubquery } from '../utils/sql-statements.js'
import { logger } from '../utils/logger.js'
import { isProductionSecurityMode } from '../utils/security-mode.js'
import { VirtualFilesystem, VirtualFilesystemConfig } from '../filesystem/index.js'
import { ResourceRegistry } from '../federation/ResourceRegistry.js'
import { MCPConnectionPool } from '../federation/ConnectionPool.js'
import { getMetricsCollector } from '../monitoring/MetricsCollector.js'

// Configuration schema for DuckDB
const DuckDBConfigSchema = z.object({
  memory: z.string().default('4GB'),
  threads: z.number().default(4),
  allowUnsignedExtensions: z.boolean().default(false),
  // Engine-level sandbox posture. Controls which DuckDB filesystems / external
  // access are disabled AFTER extensions + S3 are set up.
  //  - 'off'         : no engine hardening (legacy behaviour)
  //  - 'no-local-fs' : disable LocalFileSystem + HTTPFileSystem (blocks arbitrary
  //                    local file read/write and raw HTTPFileSystem access). S3
  //                    remains available and may reach other network endpoints.
  //  - 'strict'      : enable_external_access=false (blocks ALL external access,
  //                    including S3/httpfs) — for pure-compute deployments
  // When unset, resolves from MCP_SANDBOX, else defaults to 'strict' iff
  // MCP_SECURITY_MODE=production. NEVER keyed on NODE_ENV (would silently break
  // library-mode consumers that set NODE_ENV but not MCP_SECURITY_MODE).
  sandbox: z.enum(['off', 'no-local-fs', 'strict']).optional(),
  s3Config: z
    .object({
      endpoint: z.string().optional(),
      accessKey: z.string().optional(),
      secretKey: z.string().optional(),
      region: z.string().default('us-east-1'),
      useSSL: z.boolean().default(false),
    })
    .optional(),
})

export type DuckDBConfig = z.infer<typeof DuckDBConfigSchema>

/**
 * Extended configuration with Virtual Filesystem support
 */
export interface DuckDBServiceConfig extends DuckDBConfig {
  virtualFilesystem?: {
    enabled?: boolean
    config?: VirtualFilesystemConfig
    resourceRegistry?: ResourceRegistry
    connectionPool?: MCPConnectionPool
  }
}

/** Text stored by createTableFromJSON for one value, or null for SQL NULL. */
function jsonValueToText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toJSON()
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/**
 * DuckDB service for executing queries and managing connections
 */
export class DuckDBService {
  private instance: DuckDBInstance | null = null
  private connection: DuckDBConnection | null = null
  private config: DuckDBConfig
  private isInitialized = false
  private initializationPromise: Promise<void> | null = null
  private closingPromise: Promise<void> | null = null
  private virtualFs?: VirtualFilesystem
  private extendedConfig?: Partial<DuckDBServiceConfig>
  private _onagerLoaded = false
  private _sandboxLevel: 'off' | 'no-local-fs' | 'strict' = 'off'

  /**
   * Whether the Onager graph-analytics extension was successfully loaded.
   * Only true when ENABLE_ONAGER=true and the community binary loaded.
   * @since v1.6.0
   */
  get onagerLoaded(): boolean {
    return this._onagerLoaded
  }

  /**
   * The engine-level sandbox posture actually applied to this instance.
   * 'off' until initialize() runs. @since v1.7.0
   */
  get sandboxLevel(): 'off' | 'no-local-fs' | 'strict' {
    return this._sandboxLevel
  }

  constructor(config?: Partial<DuckDBServiceConfig>) {
    this.config = DuckDBConfigSchema.parse(config || {})
    this.extendedConfig = config
  }

  /**
   * Initialize DuckDB instance and connection
   */
  async initialize(): Promise<void> {
    // A new generation must not overlap asynchronous VFS teardown.
    while (this.closingPromise) await this.closingPromise
    if (this.initializationPromise) return this.initializationPromise
    if (this.isInitialized) return

    const initialization = this.initializeConnection()
    this.initializationPromise = initialization
    try {
      await initialization
    } finally {
      this.initializationPromise = null
    }
  }

  private async initializeConnection(): Promise<void> {
    try {
      // Validate the selected posture before allocating any engine resources.
      const sandboxLevel = this.resolveSandboxLevel()
      // Create DuckDB instance with configuration
      const instanceConfig: Record<string, string> = {
        max_memory: this.config.memory,
        threads: this.config.threads.toString(),
      }

      // Secret Manager settings become immutable after the first secret is used.
      // Apply this before trusted S3 provisioning can initialize that manager.
      if (sandboxLevel !== 'off') {
        instanceConfig.allow_persistent_secrets = 'false'
      }

      if (this.config.allowUnsignedExtensions) {
        instanceConfig.allow_unsigned_extensions = 'true'
      }

      this.instance = await DuckDBInstance.create(':memory:', instanceConfig)
      this.connection = await this.instance.connect()

      // Load DuckPGQ extension for Property Graph queries (SQL:2023 standard)
      if (this.config.allowUnsignedExtensions && process.env.ENABLE_DUCKPGQ !== 'false') {
        await this.loadDuckPGQ()
      }

      // Load Onager graph-analytics extension (65 native graph table
      // functions: centrality, community, paths, link prediction, …).
      // Opt-IN (unlike DuckPGQ) because Onager is alpha (0.1.0-alpha.x)
      // and its API may change between releases. @since v1.6.0
      if (this.config.allowUnsignedExtensions && process.env.ENABLE_ONAGER === 'true') {
        await this.loadOnager()
      }

      // Configure S3 if credentials provided (optional, non-blocking)
      if (this.config.s3Config?.accessKey && this.config.s3Config?.secretKey) {
        try {
          await this.configureS3()
          // Disabled to prevent JSON-RPC corruption
          // logger.debug('S3 configuration applied successfully')
        } catch (error) {
          logger.warn('Failed to configure S3, continuing without S3 support:', error)
          // Continue without S3 - database is still functional
        }
      }

      // Initialize Virtual Filesystem if enabled
      if (this.extendedConfig?.virtualFilesystem?.enabled) {
        await this.initializeVirtualFilesystem()
      }

      // Engine-level security hardening. MUST run last — after extensions (which
      // need INSTALL/LOAD) and trusted S3 credential provisioning have completed,
      // because the sandbox disables external capabilities and the lock is
      // one-way within the session.
      await this.applyEngineHardening(sandboxLevel)
      this.isInitialized = true
    } catch (error) {
      // Never retain a usable connection after rejected initialization.
      await this.releaseResources()
      logger.error('Failed to initialize DuckDB:', error)
      throw error
    }
  }

  /**
   * Resolve the effective sandbox level. Explicit config/env wins; otherwise
   * hardened iff MCP_SECURITY_MODE=production. Deliberately NOT keyed on
   * NODE_ENV. @since v1.7.0
   */
  private resolveSandboxLevel(): 'off' | 'no-local-fs' | 'strict' {
    // Always validate the mode, even when an explicit sandbox level wins.
    const productionMode = isProductionSecurityMode()
    const explicit = this.config.sandbox ?? process.env.MCP_SANDBOX
    if (explicit !== undefined) return DuckDBConfigSchema.shape.sandbox.unwrap().parse(explicit)
    return productionMode ? 'strict' : 'off'
  }

  /**
   * Loading httpfs imports ambient AWS_* / DUCKDB_S3_* environment variables into
   * global s3_* settings, which SQL can read back with current_setting(). Reset
   * them before the configuration is locked; the explicit s3Config secret is
   * unaffected. @since v1.7.2
   */
  private async clearEnvDerivedS3Settings(level: 'no-local-fs' | 'strict'): Promise<void> {
    if (!this.connection) return
    const names = [
      's3_access_key_id',
      's3_secret_access_key',
      's3_session_token',
      's3_region',
      's3_endpoint',
    ]
    // Reset unconditionally: DuckDB 2.0 no longer lists these legacy settings in
    // duckdb_settings() although current_setting() still returns the imported
    // values, so a listing-based loop would silently do nothing there. RESET
    // fails only when httpfs is not loaded, in which case nothing was imported.
    // GLOBAL is required from DuckDB 2.0.1: a plain RESET there keeps the
    // env-derived value (verified on 2.0.1; 1.5.4, 1.5.6 and 2.0.0 clear it
    // with either form). @since v2.0.0
    for (const name of names) {
      try {
        await this.connection.run(`RESET GLOBAL ${name}`)
      } catch (error) {
        // Only an unknown setting is harmless (httpfs not loaded, so nothing was
        // imported). Any other failure must fail closed, like the rest of hardening.
        const message = error instanceof Error ? error.message : String(error)
        if (
          !/not in the catalog|unrecognized configuration parameter|does not exist/i.test(message)
        ) {
          throw error
        }
      }
    }
    await this.clearProxyCredentials(level)
  }

  /**
   * DuckDB also imports HTTP_PROXY / http_proxy (userinfo included) from the
   * environment. RESET restores that env-derived default, so the settings are
   * overwritten instead. In 'strict' no network is reachable, so the proxy is
   * always cleared; in 'no-local-fs' it is cleared only when it carries
   * credentials. @since v1.7.2
   */
  private async clearProxyCredentials(level: 'no-local-fs' | 'strict'): Promise<void> {
    if (!this.connection) return
    const result = await this.connection.run(
      `SELECT name, value FROM duckdb_settings() WHERE name IN ('http_proxy', 'http_proxy_username', 'http_proxy_password')`
    )
    const rows = await result.getRowObjectsJson()
    const proxy = String(rows.find((row) => row.name === 'http_proxy')?.value ?? '')
    const hasCredentials = rows.some(
      (row) => row.name !== 'http_proxy' && String(row.value ?? '') !== ''
    )
    if (level !== 'strict' && !proxy.includes('@') && !hasCredentials) return
    for (const row of rows) {
      await this.connection.run(`SET ${String(row.name)}=''`)
    }
    if (level !== 'strict') {
      logger.warn('A proxy with credentials was found in the environment and has been cleared')
    }
  }

  /**
   * Apply engine-level sandboxing to the live connection. Validated on DuckDB
   * 1.5.4 and 1.5.6: disabling LocalFileSystem+HTTPFileSystem blocks arbitrary local file
   * read/write and raw HTTP reads, but S3FileSystem can still access network
   * endpoints. This compatibility posture is not an SSRF boundary. 'strict'
   * uses enable_external_access=false (a one-way latch) to block all external
   * access. lock_configuration=true then prevents injected SQL from re-opening
   * the gate (e.g. SET s3_endpoint / SET disabled_filesystems). @since v1.7.0
   */
  private async applyEngineHardening(level: 'off' | 'no-local-fs' | 'strict'): Promise<void> {
    if (!this.connection) throw new Error('Database connection unavailable during hardening')
    if (level === 'off') {
      this._sandboxLevel = level
      return
    }

    try {
      // Trusted provisioning is complete. Do not let later SQL implicitly install code.
      await this.connection.run('SET autoinstall_known_extensions=false')
      await this.connection.run('SET autoload_known_extensions=false')
      await this.clearEnvDerivedS3Settings(level)
      if (level === 'strict') {
        if (this.config.s3Config?.accessKey) {
          logger.warn(
            'MCP_SANDBOX=strict disables all external access; configured S3/httpfs will be unreachable'
          )
        }
        await this.connection.run('SET enable_external_access=false')
      } else {
        // no-local-fs: block local disk + raw http(s); keep S3FileSystem.
        await this.connection.run(`SET disabled_filesystems='LocalFileSystem,HTTPFileSystem'`)
      }
      // Seal the configuration so a later statement cannot relax it.
      await this.connection.run('SET lock_configuration=true')
      this._sandboxLevel = level
    } catch (error) {
      // Hardening must fail CLOSED: if we cannot apply the sandbox we asked for,
      // refuse to initialize rather than silently run wide open.
      logger.error(`Failed to apply security sandbox (level=${level}):`, error)
      throw new Error(
        `Failed to apply security sandbox (level=${level}): ${
          error instanceof Error ? error.message : 'unknown error'
        }`
      )
    }
  }

  /**
   * Defense-in-depth statement gate, enforced in every query path (so it also
   * covers library-mode consumers that bypass the MCP server's HITL handler).
   * The engine sandbox is the primary control; this blocks code-loading /
   * external-attach statements that the engine may still permit. @since v1.7.0
   */
  private enforceSandboxPolicy(sql: string): void {
    if (this._sandboxLevel === 'off') return
    // Inspect statement-leading tokens only. Keywords in data, quoted identifiers
    // or comments are harmless; the engine remains the primary security control.
    let statementStart = true
    // True right after a statement-leading EXPLAIN (and its ANALYZE/VERBOSE or
    // parenthesised options): the wrapped statement is still statement-leading.
    let explainPrefix = false
    // Depth of parentheses opened right after EXPLAIN. Strings, comments and
    // nested parentheses inside them are lexed like DuckDB does, so a ')' that
    // sits in a comment cannot end the options early.
    let explainParenDepth = 0
    let i = 0
    while (i < sql.length) {
      // DuckDB's lexer skips invisible format characters as whitespace; so must
      // the gate (the non-ASCII branch below also covers them). @since v1.7.2
      if (/[\s\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/.test(sql[i])) {
        i++
        continue
      }
      if (sql.startsWith('--', i)) {
        const end = sql.slice(i + 2).search(/[\r\n]/)
        i = end < 0 ? sql.length : i + 2 + end + 1
        continue
      }
      if (sql.startsWith('/*', i)) {
        let depth = 1
        i += 2
        while (i < sql.length && depth > 0) {
          if (sql.startsWith('/*', i)) {
            depth++
            i += 2
          } else if (sql.startsWith('*/', i)) {
            depth--
            i += 2
          } else i++
        }
        continue
      }
      if (sql[i] === ';') {
        statementStart = true
        explainPrefix = false
        explainParenDepth = 0
        i++
        continue
      }
      if (explainPrefix && sql[i] === '(') {
        explainParenDepth++
        i++
        continue
      }
      if (explainParenDepth > 0 && sql[i] === ')') {
        explainParenDepth--
        i++
        continue
      }
      if (sql[i] === "'" || sql[i] === '"') {
        const quote = sql[i++]
        // DuckDB E'...' literals additionally allow backslash escapes.
        const escapeLiteral =
          quote === "'" &&
          /[eE]/.test(sql[i - 2] || '') &&
          (i < 3 || !/[a-zA-Z0-9_]/.test(sql[i - 3]))
        while (i < sql.length) {
          if (escapeLiteral && sql[i] === '\\') {
            i += 2
            continue
          }
          if (sql[i] === quote) {
            if (sql[i + 1] === quote) {
              i += 2
              continue
            }
            i++
            break
          }
          i++
        }
        if (explainParenDepth === 0) {
          statementStart = false
          explainPrefix = false
        }
        continue
      }
      if (sql[i] === '$') {
        const delimiter = sql.slice(i).match(/^\$(?:[a-zA-Z_][a-zA-Z0-9_]*)?\$/)?.[0]
        if (delimiter) {
          const end = sql.indexOf(delimiter, i + delimiter.length)
          i = end < 0 ? sql.length : end + delimiter.length
          if (explainParenDepth === 0) {
            statementStart = false
            explainPrefix = false
          }
          continue
        }
      }
      const token = sql.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_]*/)?.[0]
      if (token) {
        const operation = token.toUpperCase()
        // DuckDB also accepts FORCE INSTALL as an extension-loading statement.
        if (explainParenDepth > 0) {
          i += token.length
          continue
        }
        if (statementStart && operation === 'FORCE') {
          i += token.length
          continue
        }
        if (statementStart && operation === 'EXPLAIN') {
          explainPrefix = true
          i += token.length
          continue
        }
        if (explainPrefix && ['ANALYZE', 'ANALYSE', 'VERBOSE'].includes(operation)) {
          i += token.length
          continue
        }
        if (statementStart && ['INSTALL', 'LOAD', 'ATTACH'].includes(operation)) {
          throw new Error(
            `Operation ${operation} is blocked by security sandbox (level=${this._sandboxLevel})`
          )
        }
        i += token.length
      } else if (explainParenDepth > 0) {
        i++
        continue
      } else if (statementStart && sql.charCodeAt(i) > 127) {
        // Unknown non-ASCII character before the first token: ignore it rather
        // than letting it hide a following keyword (fail closed).
        i++
        continue
      } else i++
      statementStart = false
      explainPrefix = false
    }
  }

  /**
   * Initialize Virtual Filesystem for mcp:// URI support
   */
  private async initializeVirtualFilesystem(): Promise<void> {
    const vfsConfig = this.extendedConfig?.virtualFilesystem

    if (!vfsConfig) return

    // Create or use provided resource registry
    const resourceRegistry = vfsConfig.resourceRegistry || new ResourceRegistry()

    // Create or use provided connection pool
    const connectionPool = vfsConfig.connectionPool || new MCPConnectionPool()

    // Create Virtual Filesystem
    this.virtualFs = new VirtualFilesystem(resourceRegistry, connectionPool, vfsConfig.config)

    await this.virtualFs.initialize()

    // logger.debug('Virtual Filesystem enabled for DuckDB') // Disabled to avoid STDIO interference
  }

  /**
   * Execute a SQL query with Virtual Filesystem support
   */
  async executeQueryWithVFS<T = any>(sql: string, params?: any[]): Promise<T[]> {
    this.ensureReady()
    this.enforceSandboxPolicy(sql)
    // VFS fetches and writes cache files in Node, outside DuckDB's sandbox.
    // Disable that preprocessing entirely for hardened engines: harmless URI
    // text stays ordinary SQL, while real external reads face the engine policy.
    if (this._sandboxLevel === 'off' && this.virtualFs) {
      sql = await this.virtualFs.processQuery(sql)
    }

    // Execute the transformed query
    return this.executeQuery(sql, params)
  }

  /**
   * Load DuckPGQ extension for Property Graph queries
   *
   * Supports multiple installation sources:
   * - community: Official DuckDB community repository (default)
   * - edge: Edge/nightly builds for experimental DuckDB versions
   * - custom: Custom repository URL specified in DUCKPGQ_CUSTOM_REPO
   *
   * Environment variables:
   * - DUCKPGQ_SOURCE: Installation source (community/edge/custom)
   * - DUCKPGQ_CUSTOM_REPO: Custom repository URL (when source=custom)
   * - DUCKPGQ_VERSION: Specific version to install (optional)
   * - DUCKPGQ_STRICT_MODE: If true, throw error on load failure
   *
   * On DuckDB >= 2.0 the SQL/PGQ grammar is then enabled for the connection
   * (see enableDuckPGQGrammar).
   *
   * @throws Error if DUCKPGQ_STRICT_MODE=true and load fails
   */
  private async loadDuckPGQ(): Promise<void> {
    if (!this.connection) {
      logger.warn('Cannot load DuckPGQ: connection not established')
      return
    }

    const source = process.env.DUCKPGQ_SOURCE || 'community'
    const customRepo = process.env.DUCKPGQ_CUSTOM_REPO
    const version = process.env.DUCKPGQ_VERSION
    const strictMode = process.env.DUCKPGQ_STRICT_MODE === 'true'

    let installCommand: string
    let sourceDescription: string = 'unknown source'
    let extensionLoaded = false

    try {
      // Build install command based on source
      switch (source) {
        case 'community':
          // Official DuckDB community repository
          installCommand = version
            ? `INSTALL duckpgq FROM community VERSION '${version}'`
            : 'INSTALL duckpgq FROM community'
          sourceDescription = 'DuckDB community repository'
          logger.info(
            `Loading DuckPGQ from ${sourceDescription}${version ? ` (version ${version})` : ''}`
          )
          break

        case 'edge':
          // Edge/nightly builds - typically from cwida repo direct downloads
          // Note: This requires the extension to be available via a public URL
          // Users should check https://github.com/cwida/duckpgq-extension for available builds
          installCommand = 'INSTALL duckpgq FROM community'
          sourceDescription = 'edge builds (via community with fallback)'
          logger.info(
            'Loading DuckPGQ from edge builds. ' +
              'Note: Edge builds must be published to community repo or use source=custom with DUCKPGQ_CUSTOM_REPO'
          )
          break

        case 'custom':
          // Custom repository URL
          if (!customRepo) {
            const error = new Error(
              'DUCKPGQ_SOURCE=custom requires DUCKPGQ_CUSTOM_REPO environment variable'
            )
            if (strictMode) throw error
            logger.warn(error.message)
            return
          }
          installCommand = `INSTALL duckpgq FROM '${customRepo}'`
          sourceDescription = `custom repository (${customRepo})`
          logger.info(`Loading DuckPGQ from ${sourceDescription}`)
          break

        default: {
          const error = new Error(
            `Invalid DUCKPGQ_SOURCE: ${source}. Must be one of: community, edge, custom`
          )
          if (strictMode) throw error
          logger.warn(error.message)
          return
        }
      }

      // Execute install and load commands
      await this.connection.run(`
        ${installCommand};
        LOAD duckpgq;
      `)
      extensionLoaded = true

      // Success! Log available features
      logger.info(
        `DuckPGQ extension loaded successfully from ${sourceDescription}. ` +
          'Property Graph features available: GRAPH_TABLE syntax, fixed-length paths, ' +
          'ANY SHORTEST paths (with ->* syntax), bounded quantifiers (->{n,m}), ' +
          'Kleene operators when used with ANY SHORTEST. ' +
          'Note: Standalone Kleene operators (->*, ->+) without ANY SHORTEST may not work in all versions. ' +
          'Run npm run test:duckpgq:syntax to validate your configuration.'
      )
    } catch (error: any) {
      const errorMessage = error?.message || String(error)

      // No community binary for this DuckDB version / platform (HTTP 404 from the
      // community repository). Expected on brand-new engines and on platforms the
      // extension does not build for; the database keeps working without graphs.
      const noBinary = source === 'community' && errorMessage.includes('HTTP 404')

      if (noBinary) {
        logger.warn(
          'No DuckPGQ community binary is available for this DuckDB version and platform. ' +
            'Database continues to work normally for non-graph queries. Options: ' +
            'wait for a community build, or use DUCKPGQ_SOURCE=custom with a compatible build. ' +
            'Set ENABLE_DUCKPGQ=false to suppress this message. ' +
            `Original error: ${errorMessage}`
        )

        if (strictMode) {
          throw new Error(
            `DuckPGQ strict mode enabled but no community binary is available for this DuckDB version/platform. Original error: ${errorMessage}`
          )
        }
      } else {
        // Unexpected error
        logger.warn(
          `Failed to load DuckPGQ from ${sourceDescription}: ${errorMessage}. ` +
            'Database will continue without graph features.'
        )

        if (strictMode) {
          throw new Error(`DuckPGQ strict mode enabled but load failed: ${errorMessage}`)
        }
      }

      // In non-strict mode, continue without DuckPGQ
      // Database is still functional for non-graph queries
    }

    if (extensionLoaded) {
      await this.enableDuckPGQGrammar(strictMode)
    }
  }

  /**
   * Enable the DuckPGQ SQL/PGQ grammar on the service connection (DuckDB >= 2.0).
   *
   * DuckDB 2.0 made grammar extensions opt-in per connection: CREATE PROPERTY GRAPH
   * and GRAPH_TABLE are only parsed after `SET active_grammar_extensions = ['duckpgq']`
   * (a new connection needs its own SET). On 1.x the setting does not exist and the
   * grammar is always active, so the SET is gated on the engine's major version.
   *
   * MUST run before applyEngineHardening(): `lock_configuration=true` rejects any
   * later SET. A failure degrades like other DuckPGQ load failures: warn, and throw
   * only when DUCKPGQ_STRICT_MODE=true.
   *
   * @throws Error if DUCKPGQ_STRICT_MODE=true and the grammar cannot be enabled
   */
  private async enableDuckPGQGrammar(strictMode: boolean): Promise<void> {
    if (!this.connection) return

    try {
      const result = await this.connection.run('SELECT version() AS version')
      const rows = await result.getRowObjectsJson()
      const engineVersion = String(rows[0]?.version) // e.g. 'v2.0.0'
      const major = Number(/^v?(\d+)\./.exec(engineVersion)?.[1])
      if (!(major >= 2)) return

      await this.connection.run("SET active_grammar_extensions = ['duckpgq']")
      logger.info(
        `DuckPGQ SQL/PGQ grammar enabled on DuckDB ${engineVersion} (active_grammar_extensions)`
      )
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      logger.warn(
        `Failed to enable the DuckPGQ SQL/PGQ grammar (SET active_grammar_extensions): ${errorMessage}. ` +
          'Database will continue without graph features.'
      )

      if (strictMode) {
        throw new Error(
          `DuckPGQ strict mode enabled but grammar activation failed: ${errorMessage}`
        )
      }
    }
  }

  /**
   * Load the Onager graph-analytics extension (community).
   *
   * Onager (https://github.com/CogitatorTech/onager) ships ~65 native graph
   * table functions — centrality (pagerank, betweenness, katz, closeness…),
   * community detection (louvain, infomap, label_prop…), shortest paths
   * (dijkstra, bellman_ford, floyd_warshall), link prediction (adamic_adar,
   * jaccard…), graph metrics, MST, ego/k-hop subgraphs and more — callable
   * directly on edge tables without CREATE PROPERTY GRAPH.
   *
   * Opt-in via ENABLE_ONAGER=true because the extension is alpha:
   * - node ids must be BIGINT (cast with `column::BIGINT`)
   * - some functions bind only via named parameters (e.g. `source = 1`)
   * - not built for osx_amd64 / windows_amd64_mingw / WASM
   *
   * Environment variables:
   * - ENABLE_ONAGER: 'true' to install+load (default: off)
   * - ONAGER_STRICT_MODE: 'true' to throw on load failure (default: warn)
   *
   * Requires DuckDB >= 1.5.4 (first version with a published Onager binary
   * compatible with the current release line).
   *
   * @since v1.6.0
   */
  private async loadOnager(): Promise<void> {
    if (!this.connection) {
      logger.warn('Cannot load Onager: connection not established')
      return
    }

    const strictMode = process.env.ONAGER_STRICT_MODE === 'true'

    try {
      logger.info('Loading Onager graph-analytics extension from DuckDB community repository')
      await this.connection.run(`
        INSTALL onager FROM community;
        LOAD onager;
      `)
      this._onagerLoaded = true
      logger.info(
        'Onager extension loaded successfully. ~65 native graph table functions available ' +
          '(onager_ctr_* centrality, onager_cmm_* community, onager_pth_* paths, ' +
          'onager_lnk_* link prediction, onager_mtr_* metrics, onager_sub_* subgraphs, …). ' +
          'Note: node ids must be BIGINT; some functions require named parameters.'
      )
    } catch (error: any) {
      const errorMessage = error?.message || String(error)
      logger.warn(
        `Failed to load Onager: ${errorMessage}. ` +
          'Database continues without Onager graph analytics (DuckPGQ and the ' +
          'iterative-SQL graph tools are unaffected). Onager requires DuckDB >= 1.5.4 ' +
          'and is not built for all platforms. Set ENABLE_ONAGER=false to suppress.'
      )
      if (strictMode) {
        throw new Error(`Onager strict mode enabled but load failed: ${errorMessage}`)
      }
    }
  }

  /**
   * Configure S3 credentials for DuckDB
   */
  private async configureS3(): Promise<void> {
    if (!this.connection || !this.config.s3Config) {
      return
    }

    let { endpoint } = this.config.s3Config
    const { accessKey, secretKey, region, useSSL } = this.config.s3Config

    // We only call this method when accessKey and secretKey are present
    if (!accessKey || !secretKey) {
      return
    }

    // Determine which endpoint to use based on execution context
    // If we're in a Railway/production environment, use private endpoint
    // Otherwise, use public endpoint for local testing
    if (!endpoint) {
      // Check if we're in Railway (production) environment
      const isRailway = process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_SERVICE_NAME
      const isProduction = process.env.NODE_ENV === 'production'

      if (isRailway || isProduction) {
        // Use private endpoint for internal communication
        endpoint = process.env.MINIO_PRIVATE_ENDPOINT
        // Logging disabled to prevent JSON-RPC corruption
        // logger.debug('Using MinIO private endpoint for internal communication')
      } else {
        // Use public endpoint for local development
        endpoint = process.env.MINIO_PUBLIC_ENDPOINT
        // Logging disabled to prevent JSON-RPC corruption
        // logger.debug('Using MinIO public endpoint for local development')
      }
    }

    // Escape all S3 parameters to prevent SQL injection
    const sql = `
      CREATE SECRET IF NOT EXISTS s3_secret (
        TYPE S3,
        KEY_ID ${escapeString(accessKey)},
        SECRET ${escapeString(secretKey)},
        ${endpoint ? `ENDPOINT ${escapeString(endpoint)},` : ''}
        REGION ${escapeString(region)},
        USE_SSL ${useSSL}
      )
    `

    await this.connection.run(sql)
    // S3 configuration applied successfully
  }

  /**
   * Execute a SQL query and return results
   */
  async executeQuery<T = any>(sql: string, params?: any[]): Promise<T[]> {
    return this.runQuery<T>(this.ensureReady(), sql, params)
  }

  /**
   * Run `work` in a transaction, on a connection of its own: queries sent to this
   * service in the meantime are neither part of the transaction nor undone with
   * it. Commits when `work` resolves, rolls back when it throws. TEMP tables of
   * the service are not visible inside. @since v1.7.7
   */
  async transaction<T>(work: (tx: Pick<DuckDBService, 'executeQuery'>) => Promise<T>): Promise<T> {
    const [{ path }] = await this.executeQuery("SELECT current_setting('search_path') AS path")
    this.ensureReady()
    const connection = await this.instance!.connect()
    try {
      // Unqualified names must designate the same tables as in the service.
      if (path) await connection.run(`SET search_path=${escapeString(path)}`)
      await connection.run('BEGIN TRANSACTION')
      try {
        const result = await work({ executeQuery: (sql) => this.runQuery(connection, sql) })
        await connection.run('COMMIT')
        return result
      } catch (error) {
        await connection.run('ROLLBACK').catch(() => undefined)
        throw error
      }
    } finally {
      connection.disconnectSync()
    }
  }

  private async runQuery<T>(
    connection: DuckDBConnection,
    sql: string,
    params?: any[]
  ): Promise<T[]> {
    // Defense-in-depth: enforced in all query paths, including library mode.
    this.enforceSandboxPolicy(sql)

    // Start timing
    const startTime = performance.now()

    try {
      const result = await (params?.length ? connection.run(sql, params) : connection.run(sql))
      const rows = await result.getRowObjectsJson()

      // Record metrics
      const executionTimeMs = performance.now() - startTime
      const metricsCollector = getMetricsCollector()
      metricsCollector.recordQuery(
        sql,
        executionTimeMs,
        rows.length,
        undefined // Will add space ID support later
      )

      return rows as T[]
    } catch (error: any) {
      // Record failed query metrics
      const executionTimeMs = performance.now() - startTime
      const metricsCollector = getMetricsCollector()
      metricsCollector.recordQuery(sql, executionTimeMs, 0, undefined)

      throw new Error(`Query failed: ${error.message}`)
    }
  }

  /**
   * Execute a SQL query and return a single result
   */
  async executeScalar<T = any>(sql: string, params?: any[]): Promise<T | null> {
    const results = await this.executeQuery<T>(sql, params)
    return results.length > 0 ? results[0] : null
  }

  /**
   * Get database schema information
   */
  async getSchema(): Promise<any[]> {
    const sql = `
      SELECT 
        table_schema,
        table_name,
        table_type
      FROM information_schema.tables
      WHERE table_schema NOT IN ('information_schema', 'pg_catalog')
      ORDER BY table_schema, table_name
    `
    return this.executeQuery(sql)
  }

  /**
   * Get columns for a specific table
   */
  async getTableColumns(tableName: string, schema: string = 'main'): Promise<any[]> {
    const sql = `
      SELECT 
        column_name,
        data_type,
        is_nullable,
        column_default
      FROM information_schema.columns
      WHERE table_schema = ${escapeString(schema)}
        AND table_name = ${escapeString(tableName)}
      ORDER BY ordinal_position
    `
    return this.executeQuery(sql)
  }

  /**
   * Create a table from JSON data. Every column is VARCHAR; arrays and objects are
   * stored as JSON text. Columns come from the first row.
   */
  async createTableFromJSON(tableName: string, jsonData: any[]): Promise<void> {
    if (jsonData.length === 0) {
      throw new Error('Cannot create table from empty JSON array')
    }

    // Get the keys from the first object to define columns
    const keys = Object.keys(jsonData[0])
    const columns = keys.map((key) => `${escapeIdentifier(key)} VARCHAR`).join(', ')

    // Create the table
    await this.executeQuery(`CREATE OR REPLACE TABLE ${escapeIdentifier(tableName)} (${columns})`)

    // Values are appended as data, never as SQL text. Without a schema the appender
    // targets "main", not the schema where the table was just created.
    const [current] = await this.executeQuery<{ catalog: string; schema: string }>(
      'SELECT current_database() AS catalog, current_schema() AS schema'
    )
    const appender = await this.ensureReady().createAppender(
      tableName,
      current.schema,
      current.catalog
    )
    try {
      for (const row of jsonData) {
        for (const key of keys) {
          const value = jsonValueToText(row[key])
          if (value === null) appender.appendNull()
          else appender.appendVarchar(value)
        }
        appender.endRow()
      }
    } finally {
      appender.closeSync()
    }
  }

  /**
   * Read a Parquet file
   */
  async readParquet(path: string, limit?: number): Promise<any[]> {
    let sql = `SELECT * FROM read_parquet(${escapeString(path)})`
    if (limit) {
      sql += ` LIMIT ${Math.min(parseInt(String(limit), 10) || 1000, 100000)}`
    }
    return this.executeQuery(sql)
  }

  /**
   * Read a CSV file
   */
  async readCSV(path: string, limit?: number): Promise<any[]> {
    let sql = `SELECT * FROM read_csv_auto(${escapeString(path)})`
    if (limit) {
      sql += ` LIMIT ${Math.min(parseInt(String(limit), 10) || 1000, 100000)}`
    }
    return this.executeQuery(sql)
  }

  /**
   * Read a JSON file
   */
  async readJSON(path: string, limit?: number): Promise<any[]> {
    let sql = `SELECT * FROM read_json_auto(${escapeString(path)})`
    if (limit) {
      sql += ` LIMIT ${Math.min(parseInt(String(limit), 10) || 1000, 100000)}`
    }
    return this.executeQuery(sql)
  }

  /**
   * Export query results to a file
   */
  async exportToFile(
    sql: string,
    outputPath: string,
    format: 'parquet' | 'csv' | 'json'
  ): Promise<void> {
    let exportSql: string

    // Escape the output path to prevent SQL injection
    const safePath = escapeFilePath(outputPath)
    const source = toReadOnlySubquery(sql)

    switch (format) {
      case 'parquet':
        exportSql = `COPY ${source} TO ${safePath} (FORMAT PARQUET)`
        break
      case 'csv':
        exportSql = `COPY ${source} TO ${safePath} (FORMAT CSV, HEADER)`
        break
      case 'json':
        exportSql = `COPY ${source} TO ${safePath} (FORMAT JSON)`
        break
      default:
        throw new Error(`Unsupported export format: ${format}`)
    }

    await this.executeQuery(exportSql)
  }

  /**
   * Check if a table exists
   */
  async tableExists(tableName: string, schema: string = 'main'): Promise<boolean> {
    // DuckDB Node API doesn't support prepared statements yet, use escaped strings
    const sql = `
      SELECT COUNT(*) as count
      FROM information_schema.tables
      WHERE table_schema = ${escapeString(schema)}
        AND table_name = ${escapeString(tableName)}
    `
    const result = await this.executeScalar<{ count: string | number }>(sql)
    return result ? Number(result.count) > 0 : false
  }

  /**
   * Get row count for a table
   */
  async getRowCount(tableName: string, schema: string = 'main'): Promise<number> {
    const qualifiedName = `${escapeIdentifier(schema)}.${escapeIdentifier(tableName)}`
    const sql = `SELECT COUNT(*) as count FROM ${qualifiedName}`
    const result = await this.executeScalar<{ count: string | number }>(sql)
    return result ? Number(result.count) : 0
  }

  /**
   * Close the database connection
   */
  private ensureReady(): DuckDBConnection {
    if (this.closingPromise || !this.isInitialized || !this.connection) {
      throw new Error('Database not initialized. Call initialize() first.')
    }
    return this.connection
  }

  async close(): Promise<void> {
    if (this.closingPromise) return this.closingPromise
    // Publish the close barrier before any cleanup callbacks can run. Concurrent
    // closes share it; later initialize() calls wait for the entire teardown.
    const closing = Promise.resolve().then(async () => {
      if (this.initializationPromise) {
        try {
          await this.initializationPromise
        } catch {
          /* initialization already cleaned up */
        }
      }
      await this.releaseResources()
    })
    this.closingPromise = closing
    try {
      await closing
    } finally {
      this.closingPromise = null
    }
  }

  private async releaseResources(): Promise<void> {
    const virtualFs = this.virtualFs
    const connection = this.connection
    const instance = this.instance
    this.virtualFs = undefined
    this.connection = null
    this.instance = null
    this.isInitialized = false
    this._sandboxLevel = 'off'
    this._onagerLoaded = false
    if (virtualFs) {
      try {
        await virtualFs.destroy()
      } catch {
        /* preserve initialization errors */
      }
    }
    if (connection) {
      try {
        // Properly disconnect the DuckDB connection
        connection.disconnectSync()
      } catch {
        // Silently ignore disconnect errors during cleanup
      }
    }
    try {
      instance?.closeSync()
    } catch {
      // Preserve the original initialization error if native cleanup fails.
    }
  }

  /**
   * Check if the service is initialized
   */
  isReady(): boolean {
    return !this.closingPromise && this.isInitialized && this.connection !== null
  }

  /**
   * Get Virtual Filesystem instance
   */
  getVirtualFilesystem(): VirtualFilesystem | undefined {
    return this.virtualFs
  }

  /**
   * Check if Virtual Filesystem is enabled
   */
  hasVirtualFilesystem(): boolean {
    return this.virtualFs !== undefined
  }

  /**
   * List available MCP resources
   */
  listMCPResources(): string[] {
    return this.virtualFs?.listAvailableResources() || []
  }

  /**
   * Search for MCP resources by pattern
   */
  searchMCPResources(pattern: string): string[] {
    return this.virtualFs?.searchResources(pattern) || []
  }
}

// Singleton instance for convenience
let duckDBInstance: DuckDBService | null = null
let singletonConfig: DuckDBConfig | undefined

/**
 * Get or create a singleton DuckDB service instance
 */
export async function getDuckDBService(config?: Partial<DuckDBConfig>): Promise<DuckDBService> {
  if (!duckDBInstance) {
    // Keep the selected security posture across transient failures. Retry
    // callers may omit config or supply only the fields they need to correct.
    // Snapshot validated engine settings while retaining extended service options.
    const requestedConfig = { ...singletonConfig, ...config }
    const selectedConfig = { ...requestedConfig, ...DuckDBConfigSchema.parse(requestedConfig) }
    duckDBInstance = new DuckDBService(selectedConfig)
    singletonConfig = selectedConfig
  }
  const candidate = duckDBInstance
  try {
    await candidate.initialize()
    return candidate
  } catch (error) {
    // A retry may supply corrected constructor settings. Other waiters from an
    // older failed generation must not discard a newer singleton.
    if (duckDBInstance === candidate) duckDBInstance = null
    throw error
  }
}

/**
 * Create a new DuckDB service instance (non-singleton)
 */
export function createDuckDBService(config?: Partial<DuckDBConfig>): DuckDBService {
  return new DuckDBService(config)
}
