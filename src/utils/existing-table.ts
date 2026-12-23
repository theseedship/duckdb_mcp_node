import { escapeString } from './sql-escape.js'

interface QueryRunner {
  executeQuery<T = any>(sql: string): Promise<T[]>
}

/**
 * Whether `CREATE OR REPLACE TABLE name` would replace something: DuckDB creates
 * the table in the current schema and compares names without case.
 */
export async function existsInCurrentSchema(duckdb: QueryRunner, name: string): Promise<boolean> {
  const rows = await duckdb.executeQuery(`
    SELECT 1 AS found
    FROM information_schema.tables
    WHERE table_catalog = current_database()
      AND table_schema = current_schema()
      AND lower(table_name) = lower(${escapeString(name)})
    LIMIT 1
  `)
  return rows.length > 0
}
