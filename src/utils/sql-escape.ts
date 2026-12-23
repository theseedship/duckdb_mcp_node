/**
 * SQL escaping utilities to prevent SQL injection attacks
 */

/**
 * Escape a SQL identifier (table name, column name, schema name)
 * DuckDB uses double quotes for identifiers
 */
export function escapeIdentifier(identifier: string): string {
  if (!identifier) {
    throw new Error('Identifier cannot be empty')
  }

  // Check for invalid characters (only allow alphanumeric, underscore, and dash)
  if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(identifier)) {
    throw new Error(
      `Invalid identifier: ${identifier}. Only alphanumeric characters, underscore, and dash are allowed.`
    )
  }

  // Double quote the identifier and escape any existing quotes
  return `"${identifier.replace(/"/g, '""')}"`
}

/**
 * Escape a SQL string value
 * DuckDB uses single quotes for strings
 */
export function escapeString(value: string): string {
  if (value === null || value === undefined) {
    return 'NULL'
  }

  // Escape single quotes by doubling them
  return `'${value.replace(/'/g, "''")}'`
}

/**
 * Escape a file path for use in DuckDB file functions
 * File paths need special handling to prevent directory traversal
 */
export function escapeFilePath(path: string): string {
  if (!path) {
    throw new Error('File path cannot be empty')
  }

  // Prevent directory traversal attacks
  if (path.includes('../') || path.includes('..\\')) {
    throw new Error('Directory traversal not allowed in file paths')
  }

  // Escape the path as a string
  return escapeString(path)
}

/**
 * Build a safe qualified table name (schema.table)
 */
export function buildQualifiedName(schema: string, table: string): string {
  return `${escapeIdentifier(schema)}.${escapeIdentifier(table)}`
}

/**
 * Quote a table name given as `table`, `schema.table` or `catalog.schema.table`.
 * Each part must be a plain identifier. @since v1.7.6
 */
export function escapeTablePath(path: string): string {
  const parts = String(path ?? '').split('.')
  if (parts.length > 3) {
    throw new Error(`Invalid table name: ${path}. Expected [catalog.][schema.]table.`)
  }
  return parts.map(escapeIdentifier).join('.')
}

/**
 * Validate the row limit of a tool call. The MCP SDK does not check arguments
 * against the tool's schema, so the value can be of any type. @since v1.7.6
 */
export function parseRowLimit(limit: unknown, defaultLimit = 1000): number {
  if (limit === undefined || limit === null || limit === '') return defaultLimit
  const value = typeof limit === 'string' && /^\d+$/.test(limit) ? Number(limit) : limit
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Invalid limit: it must be a non-negative integer')
  }
  return value || defaultLimit
}

/**
 * Validate and escape a limit value
 */
export function escapeLimit(limit: number | string): number {
  const numLimit = typeof limit === 'string' ? parseInt(limit, 10) : limit

  if (isNaN(numLimit) || numLimit < 0) {
    throw new Error('Invalid LIMIT value')
  }

  // Cap at a reasonable maximum
  return Math.min(numLimit, 100000)
}

/**
 * Create a parameterized query placeholder
 * Note: DuckDB Node.js API may not support prepared statements yet,
 * so this is for future use
 */
export function createPlaceholder(index: number): string {
  return `$${index}`
}
