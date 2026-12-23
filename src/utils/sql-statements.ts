/**
 * Lexical analysis of SQL text, used to decide what a caller-supplied query or
 * fragment is allowed to do before it reaches DuckDB.
 *
 * It splits the text the way DuckDB does (strings, quoted identifiers, comments,
 * dollar quotes) and looks at the verb of each statement. It is not a parser:
 * whenever the text could be read in two ways it is marked `ambiguous`, and the
 * callers refuse it or ask for a confirmation. The engine sandbox remains the
 * control for files and network. @since v1.7.6
 */

interface SqlToken {
  /** `word`: bare keyword, identifier or number. `quoted`: string or "identifier". */
  type: 'word' | 'quoted' | 'symbol'
  /** Upper-cased for words, the character itself for symbols, empty when quoted. */
  text: string
  start: number
  end: number
}

interface SqlStatement {
  tokens: SqlToken[]
  /** Source text from the first to the last token, without surrounding comments. */
  text: string
}

interface SqlScan {
  statements: SqlStatement[]
  /** True when DuckDB might split the text differently from this scan. */
  ambiguous: boolean
}

export interface DestructiveStatement {
  /** Short label shown to the user, for example `DROP TABLE`. */
  operation: string
  text: string
}

const DOLLAR_QUOTE = /\$(?:[a-zA-Z_\u0080-\uFFFF][a-zA-Z0-9_\u0080-\uFFFF]*)?\$/y
const WORD = /[a-zA-Z0-9_$\u0080-\uFFFF]+/y
const PLAIN_WORD = /^[A-Z_][A-Z0-9_]*$/
/** Whitespace, plus the invisible characters DuckDB skips like whitespace. */
const BLANK = /[\s\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/
const CONTROL = /\p{Cc}/u

/** Index just after the closing quote, or -1 when the literal is not closed. */
function endOfQuoted(sql: string, open: number, backslashEscapes: boolean): number {
  const quote = sql[open]
  for (let i = open + 1; i < sql.length; i++) {
    if (backslashEscapes && sql[i] === '\\') i++
    else if (sql[i] === quote) {
      if (sql[i + 1] !== quote) return i + 1
      i++
    }
  }
  return -1
}

/** Index just after a (nestable) block comment, or -1 when it is not closed. */
function endOfBlockComment(sql: string, open: number): number {
  let depth = 0
  for (let i = open; i < sql.length - 1; i++) {
    if (sql[i] === '/' && sql[i + 1] === '*') {
      depth++
      i++
    } else if (sql[i] === '*' && sql[i + 1] === '/') {
      depth--
      i++
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/** Verbs DuckDB accepts inside, or after, the body of a WITH clause. */
const NESTED_WRITES = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE'])

/** Split SQL text into statements and tokens, skipping comments. */
export function scanSql(sql: string): SqlScan {
  const statements: SqlStatement[] = []
  let tokens: SqlToken[] = []
  let ambiguous = false
  // DuckDB may continue an E'...' string into the next literal, keeping its
  // backslash escapes; that boundary is not reproduced here.
  let afterEscapeString = false

  // Whether a non-ASCII character is a space or part of a name decides what a
  // quote touching it means, and DuckDB versions differ: never guess.
  const touchesNonAscii = (index: number) => index > 0 && sql.charCodeAt(index - 1) > 127

  const endStatement = () => {
    if (tokens.length > 0) {
      const text = sql.slice(tokens[0].start, tokens[tokens.length - 1].end)
      statements.push({ tokens, text })
    }
    tokens = []
  }

  let i = 0
  while (i < sql.length) {
    const char = sql[i]

    if (BLANK.test(char)) {
      i++
      continue
    }
    if (sql.startsWith('--', i)) {
      while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i++
      continue
    }
    if (sql.startsWith('/*', i)) {
      const end = endOfBlockComment(sql, i)
      if (end < 0) ambiguous = true
      i = end < 0 ? sql.length : end
      continue
    }
    if (char === ';') {
      endStatement()
      i++
      continue
    }
    if (char === "'" || char === '"') {
      const previous = tokens[tokens.length - 1]
      const touching = previous?.type === 'word' && previous.end === i ? previous : undefined
      const escapeString = char === "'" && touching?.text === 'E'
      if (char === "'") {
        // For example 1e'...' or $1e'...': a number, then an escape string.
        if (touching && !PLAIN_WORD.test(touching.text)) ambiguous = true
        if (escapeString && touchesNonAscii(i - 1)) ambiguous = true
        if (afterEscapeString) ambiguous = true
      }
      const end = endOfQuoted(sql, i, escapeString)
      if (end < 0) ambiguous = true
      const stop = end < 0 ? sql.length : end
      tokens.push({ type: 'quoted', text: '', start: i, end: stop })
      afterEscapeString = escapeString
      i = stop
      continue
    }
    afterEscapeString = false

    DOLLAR_QUOTE.lastIndex = i
    const delimiter = char === '$' ? DOLLAR_QUOTE.exec(sql)?.[0] : undefined
    if (delimiter) {
      if (touchesNonAscii(i)) ambiguous = true
      const close = sql.indexOf(delimiter, i + delimiter.length)
      if (close < 0) ambiguous = true
      const stop = close < 0 ? sql.length : close + delimiter.length
      tokens.push({ type: 'quoted', text: '', start: i, end: stop })
      i = stop
      continue
    }

    WORD.lastIndex = i
    const word = WORD.exec(sql)?.[0]
    if (word) {
      // In a$$ or $1$, DuckDB versions disagree on where a dollar quote starts.
      if (word.lastIndexOf('$') > 0) ambiguous = true
      // A non-ASCII character that DuckDB reads as a space could hide a verb.
      const parts = word.toUpperCase().split(/[\u0080-\uFFFF]+/)
      if (parts.length > 1 && parts.some((part) => NESTED_WRITES.has(part))) ambiguous = true
      tokens.push({ type: 'word', text: word.toUpperCase(), start: i, end: i + word.length })
      i += word.length
      continue
    }

    // DuckDB 2.x reads a control character as part of a name, 1.x does not.
    if (CONTROL.test(char)) ambiguous = true
    tokens.push({ type: 'symbol', text: char, start: i, end: i + 1 })
    i++
  }
  endStatement()

  return { statements, ambiguous }
}

/** Verbs of statements that can be used as a subquery. */
const READ_VERBS = [
  ...['SELECT', 'FROM', 'WITH', 'VALUES', 'TABLE', 'SHOW', 'DESCRIBE', 'DESC', 'SUMMARIZE'],
  ...['PIVOT', 'PIVOT_WIDER', 'PIVOT_LONGER', 'UNPIVOT'],
]

/** Statements that read data, or that never change or remove existing rows. */
const NON_DESTRUCTIVE = new Set([
  ...READ_VERBS,
  ...['CALL', 'PRAGMA', 'BEGIN', 'START', 'COMMIT', 'END', 'ROLLBACK', 'ABORT'],
  ...['SET', 'RESET', 'USE', 'COMMENT', 'ANALYZE', 'VACUUM', 'CHECKPOINT', 'FORCE'],
  // Files, network and extensions are governed by the engine sandbox.
  ...['ATTACH', 'DETACH', 'INSTALL', 'LOAD', 'EXPORT', 'DEALLOCATE'],
])

/**
 * Words that can follow a column in an expression, but never a write verb:
 * DuckDB does not accept them as an unquoted table name.
 */
const AFTER_COLUMN = new Set([
  ...['IS', 'ISNULL', 'NOTNULL', 'NOT', 'IN', 'AND', 'OR', 'LIKE', 'ILIKE', 'SIMILAR', 'GLOB'],
  ...['COLLATE', 'AT', 'AS', 'ASC', 'DESC', 'ORDER'],
])

/**
 * Whether the comma at `comma` ends the list of a WITH clause. DuckDB 2.x accepts
 * one before the main statement: `WITH x AS (…), DELETE …`.
 */
function endsWithClause(tokens: SqlToken[], comma: number): boolean {
  let depth = 0
  for (let i = comma - 1; i >= 0; i--) {
    const { type, text } = tokens[i]
    if (text === ')') depth++
    else if (text === '(' && --depth < 0) return false
    if (depth > 0 || type !== 'word') continue
    if (text === 'SELECT' || text === 'FROM') return false // a list of columns or tables
    if (text.includes('WITH')) return true
  }
  return false
}

/** `WITH x AS (DELETE …) SELECT …` and `WITH x AS (…) DELETE …`. */
function findNestedWrite(tokens: SqlToken[]): string | null {
  // DuckDB only accepts a nested write next to a WITH clause. `includes`, because
  // a non-ASCII space stays attached to the word.
  if (!tokens.some((token) => token.type === 'word' && token.text.includes('WITH'))) return null

  for (let i = 1; i < tokens.length - 1; i++) {
    const { type, text } = tokens[i]
    if (type !== 'word' || !NESTED_WRITES.has(text)) continue
    const previous = tokens[i - 1].text
    const startsStatement =
      previous === '(' || previous === ')' || (previous === ',' && endsWithClause(tokens, i - 1))
    if (!startsStatement) continue
    // The names of these verbs are also valid column names: (delete IS NOT NULL).
    const next = tokens[i + 1]
    const insertOr = text === 'INSERT' && next.text === 'OR' // INSERT OR REPLACE INTO
    const isColumn = next.type === 'symbol' || (AFTER_COLUMN.has(next.text) && !insertOr)
    if (!isColumn) return text
  }
  return null
}

/** Index after the parenthesis that closes the one at `open`. */
function skipParentheses(tokens: SqlToken[], open: number): number {
  let depth = 0
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i].text === '(') depth++
    else if (tokens[i].text === ')' && --depth === 0) return i + 1
  }
  return tokens.length
}

/** Index of the first of `words` outside parentheses, or -1. */
function findWord(tokens: SqlToken[], words: string[], from: number): number {
  for (let i = from; i < tokens.length; i++) {
    if (tokens[i].text === '(') i = skipParentheses(tokens, i) - 1
    else if (tokens[i].type === 'word' && words.includes(tokens[i].text)) return i
  }
  return -1
}

/** Label of the destructive operation a statement performs, or null. */
function classifyTokens(tokens: SqlToken[]): string | null {
  const start = tokens.findIndex((token) => token.text !== '(')
  if (start < 0) return null
  const verb = tokens[start].type === 'word' ? tokens[start].text : ''
  const next = tokens[start + 1]
  const labelled = (label: string, object?: SqlToken) =>
    object?.type === 'word' ? `${label} ${object.text.slice(0, 40)}` : label

  switch (verb) {
    case 'EXPLAIN': {
      // EXPLAIN ANALYZE runs the statement it wraps.
      let i = next?.text === '(' ? skipParentheses(tokens, start + 1) : start + 1
      while (['ANALYZE', 'ANALYSE', 'VERBOSE'].includes(tokens[i]?.text)) i++
      return classifyTokens(tokens.slice(i))
    }
    case 'PREPARE': {
      const as = findWord(tokens, ['AS'], start + 1)
      return as < 0 ? 'PREPARE' : classifyTokens(tokens.slice(as + 1))
    }
    case 'COPY': {
      const direction = findWord(tokens, ['FROM', 'TO'], start + 1)
      if (tokens[direction]?.text !== 'TO') return 'COPY FROM'
      break
    }
    case 'CREATE': {
      const replace = next?.text === 'OR' && tokens[start + 2]?.text === 'REPLACE'
      const object = tokens[start + (replace ? 3 : 1)]
      const temporary = object?.text === 'TEMP' || object?.text === 'TEMPORARY'
      const type = tokens[start + (replace ? 3 : 1) + (temporary ? 1 : 0)]
      if (['TRIGGER', 'USER', 'ROLE'].includes(type?.text)) return `CREATE ${type.text}`
      if (replace && !temporary) return labelled('CREATE OR REPLACE', object)
      break
    }
    case 'DROP':
    case 'ALTER':
      return labelled(verb, next)
    case 'DELETE':
    case 'INSERT':
    case 'UPDATE':
    case 'MERGE':
    case 'TRUNCATE':
    case 'GRANT':
    case 'REVOKE':
    case 'EXECUTE':
    case 'IMPORT':
      return verb
    default:
      if (!NON_DESTRUCTIVE.has(verb)) return labelled('unrecognized statement', tokens[start])
  }

  return findNestedWrite(tokens)
}

/**
 * Statements of `sql` that change or remove existing data, or whose effect is
 * unknown. An empty result means the text can run without a confirmation.
 */
export function findDestructiveStatements(sql: string): DestructiveStatement[] {
  const { statements, ambiguous } = scanSql(sql)
  const found: DestructiveStatement[] = []
  for (const { tokens, text } of statements) {
    const operation = classifyTokens(tokens)
    if (operation) found.push({ operation, text })
  }
  if (ambiguous) found.push({ operation: 'ambiguous quoting', text: sql.trim() })
  return found
}

/** Verbs that load code, or open a database or an external system. */
const EXTERNAL_VERBS = ['INSTALL', 'LOAD', 'ATTACH', 'CONNECT', 'REGISTER', 'DESTROY']

/** Words that make another verb act on extensions or external resources (DuckDB 2.x). */
const EXTERNAL_OBJECTS = ['EXTENSION', 'EXTENSIONS', 'EXTERNAL']

/** Label of the external access a statement asks for, or null. */
function classifyExternal(statement: SqlToken[]): string | null {
  // A non-ASCII space stays attached to the words around it: split them again.
  const tokens = statement.flatMap((token) =>
    token.type === 'word'
      ? token.text
          .split(/[\u0080-\uFFFF]+/)
          .filter(Boolean)
          .map((text) => ({ ...token, text }))
      : [token]
  )
  let i = 0
  if (tokens[i]?.text === 'EXPLAIN') {
    i++
    while (tokens[i]?.text === '(' || ['ANALYZE', 'ANALYSE', 'VERBOSE'].includes(tokens[i]?.text)) {
      i = tokens[i].text === '(' ? skipParentheses(tokens, i) : i + 1
    }
  }
  const words = tokens.slice(i, i + 4).map((token) => token.text)
  const start = words[0] === 'FORCE' ? 1 : 0 // FORCE INSTALL
  const verb = words[start]
  if (EXTERNAL_VERBS.includes(verb)) return verb

  const object = verb === 'CREATE' && words[1] === 'OR' ? words[3] : words[start + 1]
  if (!EXTERNAL_OBJECTS.includes(object)) return null
  if (verb === 'CREATE' || verb === 'DROP') return `${verb} ${object}`
  // UPDATE EXTENSIONS [(name, …)], but not a table of that name: UPDATE extensions SET …
  const updatesAll = verb === 'UPDATE' && (words[2] === undefined || words[2] === '(')
  return updatesAll ? 'UPDATE EXTENSIONS' : null
}

/**
 * Operation of the first statement that would load code, attach a database or
 * open an external system, or null. @since v2.0.0
 */
export function findExternalAccess(sql: string): string | null {
  const { statements, ambiguous } = scanSql(sql)
  for (const { tokens } of statements) {
    const operation = classifyExternal(tokens)
    if (operation) return operation
  }
  // The engine may split this text differently: look for the words anywhere.
  if (!ambiguous) return null
  const words = sql.toUpperCase().split(/[^A-Z0-9_]+/)
  return [...EXTERNAL_VERBS, ...EXTERNAL_OBJECTS].find((word) => words.includes(word)) ?? null
}

/**
 * Check that a fragment stays inside the parentheses it will be placed in: one
 * statement, balanced parentheses, no unclosed quote or comment, no write.
 */
function assertContained(sql: string, label: string): SqlStatement {
  const { statements, ambiguous } = scanSql(sql)
  if (ambiguous) throw new Error(`Invalid ${label}: unclosed or ambiguous quoting`)
  if (statements.length === 0) throw new Error(`Invalid ${label}: it is empty`)
  if (statements.length > 1) throw new Error(`Invalid ${label}: only one statement is allowed`)

  let depth = 0
  for (const token of statements[0].tokens) {
    if (token.text === '(') depth++
    else if (token.text === ')' && --depth < 0) break
  }
  if (depth !== 0) throw new Error(`Invalid ${label}: unbalanced parentheses`)

  const write = findNestedWrite(statements[0].tokens)
  if (write) {
    throw new Error(`Invalid ${label}: ${write} is not allowed (quote it if it is a column name)`)
  }
  return statements[0]
}

/**
 * Validate a caller-supplied boolean expression and return it wrapped in
 * parentheses, ready to follow WHERE.
 */
export function toWhereExpression(filter: string): string {
  if (typeof filter !== 'string') throw new Error('Invalid filter: it must be a string')
  return `(${assertContained(filter, 'filter').text})`
}

/**
 * Validate a caller-supplied query that must only read, and return it wrapped in
 * parentheses, ready to be used as a subquery or in COPY.
 */
export function toReadOnlySubquery(query: string): string {
  if (typeof query !== 'string') throw new Error('Invalid query: it must be a string')
  const statement = assertContained(query, 'query')
  const verb = statement.tokens.find((token) => token.text !== '(')?.text ?? ''
  if (!READ_VERBS.includes(verb)) {
    throw new Error('Invalid query: only a SELECT query is allowed')
  }
  return `(${statement.text})`
}

/** Whether the outermost query already limits its number of rows. */
function hasRowLimit(tokens: SqlToken[]): boolean {
  const clauses = new Set<string>()
  let body: SqlToken[] = []
  for (let i = 0; i < tokens.length; i++) {
    const { type, text } = tokens[i]
    const previous = tokens[i - 1]?.text
    if (text === '(') {
      const end = skipParentheses(tokens, i)
      // The query itself, not the definition of a WITH clause: `AS (…) (SELECT …)`.
      if (i === 0 || previous === ')') body = tokens.slice(i + 1, end - 1)
      i = end - 1
    } else if (type === 'word' && previous !== '.' && previous !== 'AS') {
      // After a dot or AS, any keyword is a column name.
      if (text === 'LIMIT') return true
      if (text === 'FETCH' && ['FIRST', 'NEXT'].includes(tokens[i + 1]?.text)) return true
      clauses.add(text)
    }
  }
  // DuckDB refuses a second limit outside a query placed in parentheses.
  const operands = ['SELECT', 'FROM', 'VALUES', 'TABLE', 'UNION', 'INTERSECT', 'EXCEPT']
  return body.length > 0 && !operands.some((word) => clauses.has(word)) && hasRowLimit(body)
}

/**
 * Add `LIMIT` to a read query whose outermost level has none. Any other text is
 * returned unchanged.
 */
export function withRowLimit(sql: string, limit: number): string {
  const { statements, ambiguous } = scanSql(sql)
  if (ambiguous || statements.length !== 1) return sql

  const { tokens, text } = statements[0]
  const verb = tokens.find((token) => token.text !== '(')?.text ?? ''
  const reads = ['SELECT', 'FROM', 'WITH', 'VALUES', 'TABLE'].includes(verb)
  if (!reads || findNestedWrite(tokens) || hasRowLimit(tokens)) return sql

  // On its own line, so that a final `--` comment does not hide it.
  return `${text}\nLIMIT ${limit}`
}

/** Words followed by the name of a table, or of another object of a schema. */
const BEFORE_TABLE = new Set([
  ...['FROM', 'JOIN', 'LATERAL', 'USING', 'INTO', 'UPDATE', 'TABLE', 'VIEW', 'EXISTS', 'ONLY'],
  ...['DESCRIBE', 'DESC', 'SUMMARIZE', 'SHOW', 'COPY', 'CALL', 'ANALYZE', 'VACUUM'],
  ...['PIVOT', 'PIVOT_WIDER', 'PIVOT_LONGER', 'UNPIVOT', 'MACRO', 'FUNCTION', 'SEQUENCE', 'TYPE'],
])

/** Words that end a list of tables: a comma after them separates expressions. */
const AFTER_TABLES = new Set([
  ...['SELECT', 'WHERE', 'GROUP', 'HAVING', 'ORDER', 'WINDOW', 'QUALIFY', 'LIMIT', 'OFFSET'],
  ...['SET', 'VALUES', 'RETURNING', 'UNION', 'INTERSECT', 'EXCEPT'],
])

/**
 * Qualifiers of the tables and functions a query names: `s` in `FROM s.t` and
 * `s.f(…)`, but not the alias in `a.column`. Null when they cannot be known: the
 * text is ambiguous, or names a table in a string.
 */
export function findObjectQualifiers(sql: string): string[] | null {
  const { statements, ambiguous } = scanSql(sql)
  if (ambiguous) return null

  const found: string[] = []
  for (const { tokens } of statements) {
    const isName = (token?: SqlToken) =>
      token?.type === 'word' || (token?.type === 'quoted' && sql[token.start] === '"')
    const nameOf = (token: SqlToken) =>
      token.type === 'word'
        ? sql.slice(token.start, token.end)
        : sql.slice(token.start + 1, token.end - 1).replaceAll('""', '"')

    // `tables`: inside a list of tables. `expected`: the next name is a table.
    // `query`: false in a function call, where FROM is not a clause: EXTRACT(… FROM …).
    let level = { tables: false, query: true }
    let expected = false
    const outer: (typeof level)[] = []

    for (let i = 0; i < tokens.length; i++) {
      const { type, text } = tokens[i]

      if (type === 'symbol') {
        if (text === '(' || text === '[' || text === '{') {
          outer.push(level)
          const group: boolean = text === '(' && expected
          const query = group || READ_VERBS.includes(tokens[i + 1]?.text)
          level = { tables: group, query: text === '(' && (query || tokens[i + 1]?.text === '(') }
          expected = group
        } else if (text === ')' || text === ']' || text === '}') {
          level = outer.pop() ?? level
          expected = false
        } else if (text === ',') {
          expected = level.tables
        }
        continue
      }

      const isExpression = text === 'FROM' && (!level.query || tokens[i - 1]?.text === 'DISTINCT')
      if (type === 'word' && !isExpression && tokens[i + 1]?.text !== '.') {
        if (BEFORE_TABLE.has(text)) {
          expected = true
          if (text === 'FROM') level.tables = true
          continue
        }
        if (AFTER_TABLES.has(text)) {
          expected = false
          level.tables = false
          continue
        }
      }
      if (!isName(tokens[i])) {
        expected = false
        continue
      }

      const qualifiers: string[] = []
      while (tokens[i + 1]?.text === '.' && isName(tokens[i + 2])) {
        qualifiers.push(nameOf(tokens[i]))
        i += 2
      }
      const isCall = tokens[i + 1]?.text === '('
      if (isCall && ['query', 'query_table'].includes(nameOf(tokens[i]).toLowerCase())) return null
      if (expected || isCall) found.push(...qualifiers)
      // DuckDB also accepts the alias first: FROM alias: table.
      expected = expected && tokens[i + 1]?.text === ':'
    }
  }
  return found
}
