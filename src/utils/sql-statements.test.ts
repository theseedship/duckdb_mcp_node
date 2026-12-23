import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api'
import {
  findDestructiveStatements,
  findExternalAccess,
  scanSql,
  toReadOnlySubquery,
  toWhereExpression,
} from './sql-statements.js'
import { escapeTablePath, parseRowLimit } from './sql-escape.js'

const operations = (sql: string) => findDestructiveStatements(sql).map((s) => s.operation)

describe('findDestructiveStatements', () => {
  it.each([
    ['DROP TABLE users', 'DROP TABLE'],
    ['drop table USERS', 'DROP TABLE'],
    ['DROP/**/TABLE users', 'DROP TABLE'],
    ['DROP -- x\n TABLE users', 'DROP TABLE'],
    ['DROP SCHEMA s CASCADE', 'DROP SCHEMA'],
    ['DROP VIEW v', 'DROP VIEW'],
    ['TRUNCATE users', 'TRUNCATE'],
    ['Delete From users', 'DELETE'],
    ['INSERT INTO users VALUES (1)', 'INSERT'],
    ['UPDATE users SET name = 1', 'UPDATE'],
    ['UPDATE"users"SET name = 1', 'UPDATE'],
    ['MERGE INTO t USING s ON t.i = s.i WHEN MATCHED THEN DELETE', 'MERGE'],
    ['ALTER TABLE users ADD COLUMN e TEXT', 'ALTER TABLE'],
    ['GRANT SELECT ON users TO public', 'GRANT'],
    ['REVOKE SELECT ON users FROM public', 'REVOKE'],
    ['CREATE OR REPLACE TABLE t AS SELECT 1', 'CREATE OR REPLACE TABLE'],
    ['CREATE OR REPLACE VIEW v AS SELECT 1', 'CREATE OR REPLACE VIEW'],
    ['CREATE TRIGGER g AFTER INSERT ON t FOR EACH ROW DELETE FROM t', 'CREATE TRIGGER'],
    ['CREATE USER bob', 'CREATE USER'],
    ["COPY t FROM 'x.csv'", 'COPY FROM'],
    ["COPY t (a, b) FROM 'x.csv'", 'COPY FROM'],
    ['COPY FROM DATABASE a TO b', 'COPY FROM'],
    ["IMPORT DATABASE 'x'", 'IMPORT'],
    ['EXPLAIN ANALYZE DELETE FROM t', 'DELETE'],
    ['EXPLAIN (ANALYZE, FORMAT JSON) DELETE FROM t', 'DELETE'],
    ['PREPARE p AS DELETE FROM t', 'DELETE'],
    ['EXECUTE p', 'EXECUTE'],
    ['WITH x AS (SELECT 1) DELETE FROM t', 'DELETE'],
    ['WITH x AS (SELECT 1), DELETE FROM t', 'DELETE'],
    ['WITH x AS (SELECT 1), y AS (SELECT f(2)), UPDATE t SET a = 1', 'UPDATE'],
    ['WITH y AS (WITH x AS (SELECT 1), DELETE FROM t RETURNING *) FROM y', 'DELETE'],
    ['WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d', 'DELETE'],
    ['WITH d AS MATERIALIZED (TRUNCATE t) SELECT 1', 'TRUNCATE'],
    ['CREATE TABLE z AS WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d', 'DELETE'],
    ["COPY (WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d) TO 'x'", 'DELETE'],
    ['WITH d AS (DELETE FROM\u00a0t RETURNING *) SELECT * FROM d', 'DELETE'],
    ['WITH d AS (INSERT OR REPLACE INTO t VALUES (1) RETURNING *) FROM d', 'INSERT'],
    ['WITH d AS (UPDATE between SET a = 1 RETURNING *) FROM d', 'UPDATE'],
    ['FROBNICATE t', 'unrecognized statement FROBNICATE'],
  ])('asks for a confirmation: %s', (sql, operation) => {
    expect(operations(sql)).toEqual([operation])
  })

  it.each([
    'SELECT * FROM users',
    "SELECT 'grant', 'DROP TABLE users; --'",
    'SELECT "delete from", updated_at FROM t -- drop table t',
    'SELECT * REPLACE (upper(a) AS a) FROM t',
    'WITH x AS (SELECT 1) SELECT count(a), delete FROM t',
    'WITH x AS (SELECT 1), y AS (SELECT 2) SELECT 1',
    'SELECT count(*), sum(update_count) FROM t WHERE (deleted = false)',
    'WITH x AS (SELECT 1) SELECT * FROM x;',
    'SELECT * FROM t WHERE (delete IS NOT NULL) AND (update BETWEEN 1 AND 2)',
    'WITH x AS (SELECT * FROM t WHERE (delete IS NOT NULL)) SELECT CAST(update AS TEXT) FROM x',
    'WITH x AS (SELECT 1) SELECT * FROM t WHERE ("insert" OR "truncate" BETWEEN 1 AND 2)',
    'CREATE TABLE log (update TIMESTAMP, delete BOOLEAN)',
    '(SELECT 1) UNION (SELECT 2)',
    'FROM t',
    'PIVOT t ON i',
    'EXPLAIN SELECT 1',
    'CREATE TABLE test (id INT)',
    'CREATE TABLE IF NOT EXISTS test AS SELECT 1',
    'CREATE OR REPLACE TEMP TABLE t AS SELECT 1',
    'CREATE PROPERTY GRAPH g VERTEX TABLES (n) EDGE TABLES (e)',
    "COPY users TO '/tmp/users.csv'",
    "COPY (SELECT * FROM users) TO '/tmp/users.csv'",
    'PREPARE p AS SELECT $1',
    'SET VARIABLE x = 1',
    '',
    ' ; ; ',
  ])('lets through: %s', (sql) => {
    expect(operations(sql)).toEqual([])
  })

  it('reports every destructive statement, wherever it is', () => {
    const found = findDestructiveStatements('SELECT 1; /* a */ DROP TABLE t; DELETE FROM u')
    expect(found).toEqual([
      { operation: 'DROP TABLE', text: 'DROP TABLE t' },
      { operation: 'DELETE', text: 'DELETE FROM u' },
    ])
  })

  it.each([
    "SELECT 'unclosed",
    'SELECT /* unclosed',
    'SELECT a$$ ; $$',
    "SELECT 1e'\\' ; SELECT 2 --'",
    "SELECT E'a'\n'\\' ' ; SELECT 2 --'",
    'SELECT \u00e9$$ ; $$',
    'WITH d AS (\u00e9DELETE FROM t) SELECT 1',
    'SELECT 1 AS \u0001$$ ; $$',
  ])('asks when the text can be read in two ways: %s', (sql) => {
    expect(operations(sql)).toContain('ambiguous quoting')
  })
})

describe('scanSql against the DuckDB parser', () => {
  let instance: DuckDBInstance
  let connection: DuckDBConnection

  beforeAll(async () => {
    instance = await DuckDBInstance.create(':memory:')
    connection = await instance.connect()
  })
  afterAll(() => {
    connection.closeSync()
    instance.closeSync()
  })

  it.each([
    'SELECT 1; SELECT 2',
    'SELECT $$ ; $$',
    'SELECT $a$ ; $$ ; $a$; SELECT 2',
    "SELECT E'\\';'",
    "SELECT '\\'; SELECT 2",
    "SELECT xe'\\' ; SELECT 2 --'",
    "SELECT n'\\'; SELECT 2",
    'SELECT 1 /* /* ; */ ; */ ; SELECT 2',
    'SELECT 1 -- x\r; SELECT 2',
    'SELECT 1 -- x\n; SELECT 2',
    'SELECT 1 -- x\u2028; SELECT 2',
    'SELECT "a;""b" FROM t',
    'SELECT 1 ;\u200b; SELECT 2',
    "SELECT ';' ; ; SELECT 3",
    "SELECT date'2020-01-01' ; SELECT 2",
  ])('finds the same number of statements: %j', async (sql) => {
    const engine = await connection.extractStatements(sql)
    const scan = scanSql(sql)
    expect(scan.ambiguous).toBe(false)
    expect(scan.statements).toHaveLength(engine.count)
  })

  // The lexer of DuckDB 2.x accepts characters in names that 1.x refused.
  it.each([
    ['before a dollar quote', (c: string) => `SELECT 1 AS ${c}$$;SELECT 2;--$$`],
    ['before a dollar tag', (c: string) => `SELECT 1 AS ${c}$a$;SELECT 2;--$a$`],
    ['before a string', (c: string) => `SELECT ${c}'\\';SELECT 2;--'`],
    ['before a comment', (c: string) => `SELECT 1 ${c}--;SELECT 2`],
    ['in a line comment', (c: string) => `SELECT 1 --${c};SELECT 2`],
    ['between statements', (c: string) => `SELECT 1${c}SELECT 2`],
  ])('never misses a statement, for any character %s', async (_name, build) => {
    const missed: string[] = []
    for (let code = 1; code < 0x3100; code++) {
      const sql = build(String.fromCharCode(code))
      const scan = scanSql(sql)
      if (scan.ambiguous) continue
      const count = await connection.extractStatements(sql).then(
        (statements) => statements.count,
        () => 0 // refused by the engine
      )
      if (count > scan.statements.length) missed.push(`U+${code.toString(16)}`)
    }
    expect(missed).toEqual([])
  })

  it.each([
    ['before the main statement', (k: string) => `WITH a AS (SELECT 1) ${k} DELETE FROM t`],
    ['before the body', (k: string) => `WITH a AS ${k} (DELETE FROM t RETURNING *) FROM a`],
    ['in the body', (k: string) => `WITH a AS (${k} DELETE FROM t RETURNING *) FROM a`],
    ['before the statement', (k: string) => `${k} DELETE FROM t`],
  ])('never misses a write that runs, for any keyword or symbol %s', async (_name, build) => {
    const keywords = await connection.runAndReadAll('SELECT keyword_name FROM duckdb_keywords()')
    const symbols = [...'(),;.:[]{}=*+-/%^~!?@#&|<>', '()', '(x)', "'x'", '"x"']
    const missed: string[] = []
    for (const word of [...keywords.getRowsJS().map(([name]) => String(name)), ...symbols]) {
      const sql = build(word)
      if (findDestructiveStatements(sql).length > 0) continue
      await connection.run('CREATE OR REPLACE TABLE t AS SELECT 1 AS a')
      await connection.run(sql).catch(() => undefined) // refused by the engine
      const rows = (await connection.runAndReadAll('FROM t')).currentRowCount
      if (rows !== 1) missed.push(sql)
    }
    expect(missed).toEqual([])
  })
})

describe('findExternalAccess', () => {
  it.each([
    ['EXPLAIN\u200b ANALYZE LOAD httpfs', 'LOAD'],
    ['EXPLAIN\u00a0(FORMAT json)\u3000ATTACH ":memory:" AS y', 'ATTACH'],
    ['EXPLAIN ANALYZE\ufeffINSTALL httpfs', 'INSTALL'],
    ['\u2003UPDATE\u2003EXTENSIONS', 'UPDATE EXTENSIONS'],
    ['INSTALL httpfs', 'INSTALL'],
    ['FORCE INSTALL httpfs', 'INSTALL'],
    ['INSTALL AND LOAD httpfs', 'INSTALL'],
    ['SELECT 1; /* a */ load httpfs', 'LOAD'],
    ["EXPLAIN (FORMAT json) ATTACH 'x' AS y", 'ATTACH'],
    ["EXPLAIN ANALYZE ATTACH 'x' AS y", 'ATTACH'],
    ["CONNECT 'x'", 'CONNECT'],
    ['CONNECT TO EXTERNAL RESOURCE r', 'CONNECT'],
    ["CREATE EXTENSION REPOSITORY r WITH PREFIX 'x'", 'CREATE EXTENSION'],
    ['CREATE OR REPLACE EXTENSION REPOSITORY example.com', 'CREATE EXTENSION'],
    ['DROP EXTENSION REPOSITORY r', 'DROP EXTENSION'],
    ['UPDATE EXTENSIONS', 'UPDATE EXTENSIONS'],
    ['UPDATE EXTENSIONS (httpfs)', 'UPDATE EXTENSIONS'],
    ['CREATE EXTERNAL RESOURCE a.b AS r', 'CREATE EXTERNAL'],
    ["REGISTER EXTERNAL RESOURCE a.b FROM 'x'", 'REGISTER'],
    ['DESTROY EXTERNAL RESOURCE r', 'DESTROY'],
    ["SELECT a$$; ATTACH 'x'; --$$", 'ATTACH'],
  ])('finds %j', (sql, operation) => {
    expect(findExternalAccess(sql)).toBe(operation)
  })

  it.each([
    "SELECT 'INSTALL httpfs; ATTACH x' AS load",
    'SELECT connect, register FROM "attach"',
    'UPDATE extensions SET a = 1',
    'CREATE TABLE extension (a INTEGER)',
    'CREATE OR REPLACE TABLE external (a INTEGER)',
    'DROP TABLE extensions',
    '-- ATTACH x\nSELECT 1',
    'SELECT a$$ ; $$',
  ])('lets %j through', (sql) => {
    expect(findExternalAccess(sql)).toBeNull()
  })
})

describe('toWhereExpression', () => {
  it('wraps an expression', () => {
    expect(toWhereExpression("type = 'a' OR id IN (SELECT id FROM t)")).toBe(
      "(type = 'a' OR id IN (SELECT id FROM t))"
    )
    expect(toWhereExpression("name = 'a;b)' -- note")).toBe("(name = 'a;b)')")
    expect(toWhereExpression('(update IS NOT NULL)')).toBe('((update IS NOT NULL))')
  })

  it.each([
    'true; DROP TABLE t',
    'true) UNION SELECT (1',
    '(true',
    "name = 'a",
    'true /* x',
    '',
    '-- only a comment',
  ])('refuses %j', (filter) => {
    expect(() => toWhereExpression(filter)).toThrow(/Invalid filter/)
  })
})

describe('toReadOnlySubquery', () => {
  it('wraps a query and drops the final semicolon', () => {
    expect(toReadOnlySubquery('SELECT 1;')).toBe('(SELECT 1)')
    const columns = 'SELECT * FROM t WHERE (delete IS NOT NULL)'
    expect(toReadOnlySubquery(columns)).toBe(`(${columns})`)
    expect(toReadOnlySubquery('WITH x AS (SELECT 1) FROM x')).toBe('(WITH x AS (SELECT 1) FROM x)')
  })

  it.each([
    'SELECT 1; DROP TABLE t',
    "SELECT 1) TO 'x'; DROP TABLE t; COPY (SELECT 1",
    'DELETE FROM t',
    'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d',
    '',
  ])('refuses %j', (query) => {
    expect(() => toReadOnlySubquery(query)).toThrow(/Invalid query/)
  })
})

describe('parseRowLimit', () => {
  it.each([
    [undefined, 1000],
    [null, 1000],
    [0, 1000],
    [5, 5],
    ['25', 25],
  ])('reads %j as %i', (limit, expected) => {
    expect(parseRowLimit(limit)).toBe(expected)
  })

  it.each(['1; DROP TABLE t', '1 OFFSET 2', -1, 1.5, NaN, Infinity, [1], { a: 1 }, true])(
    'refuses %j',
    (limit) => {
      expect(() => parseRowLimit(limit)).toThrow('Invalid limit')
    }
  )
})

describe('escapeTablePath', () => {
  it('quotes each part', () => {
    expect(escapeTablePath('t')).toBe('"t"')
    expect(escapeTablePath('s.t')).toBe('"s"."t"')
  })

  it.each(['', 's.', 'a.b.c.d', 't; DROP TABLE u', 't"'])('refuses %j', (path) => {
    expect(() => escapeTablePath(path)).toThrow()
  })
})
