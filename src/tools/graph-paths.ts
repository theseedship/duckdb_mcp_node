/**
 * F3: Weighted path algorithms — strongest, cheapest, combined
 *
 * Uses iterative SQL with temp tables (no recursive CTEs — segfault risk).
 */

import { WeightedPathInputSchema } from '../types/graph-schemas.js'
import type { WeightedPathResult, PathResult } from '../types/graph-types.js'
import { openComputeSession, type ComputeSession, type DuckDBLike } from '../compute-session.js'
import {
  validateGraphTables,
  tempTablePrefix,
  getColumnRefs,
  dropTempTable,
} from './graph-utils.js'
import { escapeString } from '../utils/sql-escape.js'
import { logger } from '../utils/logger.js'
import { GraphError } from '../errors/graph-errors.js'

/** How each mode starts, adds one relation of weight `w`, and picks the better path. */
const MODES = {
  strongest: { start: '1.0', extend: 'd.weight * w', better: '>', order: 'DESC' },
  cheapest: { start: '0.0', extend: 'd.weight + (1.0 - w)', better: '<', order: 'ASC' },
  combined: { start: '0.0', extend: 'd.weight + w', better: '>', order: 'DESC' },
} as const

/**
 * graph.weighted_path — Find paths using one of three modes:
 * - strongest: maximize the product of the weights
 * - cheapest: minimize the sum of the costs (1 - weight)
 * - combined: maximize the sum of the weights
 *
 * Every hop extends the best path of every reached node (Bellman-Ford). A path
 * never goes through the same node twice. With weights between 0 and 1,
 * `strongest` and `cheapest` are exact. `combined` rewards longer paths, so on
 * a graph with cycles it returns a good path, not always the best one.
 */
export async function handleWeightedPath(
  args: unknown,
  duckdb: DuckDBLike | ComputeSession
): Promise<WeightedPathResult> {
  const session = openComputeSession(duckdb)

  const input = WeightedPathInputSchema.parse(args)
  const t0 = Date.now()
  const { distinctNodeCount, nodeCount, edgeCount } = await validateGraphTables(session, input)
  const { nodeIdCol, sourceCol, targetCol, edgeSub, weightCol, nodeSub } = getColumnRefs(input)
  const prefix = tempTablePrefix()
  logger.debug('graph.weighted_path: start', {
    nodes: nodeCount,
    edges: edgeCount,
    distinct_node_count: distinctNodeCount,
    mode: input.mode,
    max_hops: input.max_hops,
    has_weight_column: Boolean(weightCol),
    has_target: input.target_node !== undefined,
    has_filter: Boolean(input.filter),
  })
  if (distinctNodeCount < nodeCount) {
    logger.warn(
      'graph.weighted_path: node table has duplicate node_ids — using DISTINCT subquery',
      {
        nodeCount,
        distinctNodeCount,
        duplicates: nodeCount - distinctNodeCount,
      }
    )
  }

  const { start, extend, better, order } = MODES[input.mode]
  const literal = (node: string | number) => (typeof node === 'string' ? escapeString(node) : node)
  const source = literal(input.source_node)
  const distTable = `${prefix}_dist`
  const distNextTable = `${prefix}_dist_next`

  try {
    // One row per reached node: its best weight so far, and the path that gives it.
    await session.exec(
      `CREATE TEMP TABLE ${distTable} AS
       SELECT ${nodeIdCol} AS node_id, CAST(${start} AS DOUBLE) AS weight,
         [CAST(${nodeIdCol} AS VARCHAR)] AS path, [CAST(${start} AS DOUBLE)] AS weights
       FROM ${nodeSub}
       WHERE ${nodeIdCol} = ${source}`
    )

    for (let hop = 0; hop < input.max_hops; hop++) {
      await session.exec(
        `CREATE TEMP TABLE ${distNextTable} AS
         WITH edges AS (
           SELECT e.${sourceCol} AS src, n.${nodeIdCol} AS dst,
             ${weightCol ? `CAST(e.${weightCol} AS DOUBLE)` : '1.0'} AS w
           FROM ${edgeSub} e
           JOIN ${nodeSub} n ON e.${targetCol} = n.${nodeIdCol}
         ),
         candidates AS (
           SELECT edges.dst AS node_id, ${extend} AS weight, d.path, d.weights
           FROM ${distTable} d
           JOIN edges ON d.node_id = edges.src
           WHERE NOT list_contains(d.path, CAST(edges.dst AS VARCHAR))
         ),
         best AS (
           SELECT * FROM candidates
           WHERE weight IS NOT NULL
           QUALIFY ROW_NUMBER() OVER (
             PARTITION BY node_id ORDER BY weight ${order}, len(path), path
           ) = 1
         )
         SELECT cur.* FROM ${distTable} cur
         LEFT JOIN best b ON cur.node_id = b.node_id
         WHERE b.node_id IS NULL OR NOT b.weight ${better} cur.weight
         UNION ALL
         SELECT b.node_id, b.weight, list_append(b.path, CAST(b.node_id AS VARCHAR)),
           list_append(b.weights, b.weight)
         FROM best b
         LEFT JOIN ${distTable} cur ON cur.node_id = b.node_id
         WHERE cur.node_id IS NULL OR b.weight ${better} cur.weight`
      )

      await dropTempTable(session, distTable)
      await session.exec(`ALTER TABLE ${distNextTable} RENAME TO ${distTable}`)
    }

    // Lists travel as JSON: hosts convert DuckDB lists in different ways.
    const rows = await session.exec(
      `SELECT node_id, weight, CAST(to_json(path) AS VARCHAR) AS path,
         CAST(to_json(weights) AS VARCHAR) AS weights
       FROM ${distTable}
       WHERE node_id ${
         input.target_node === undefined ? `!= ${source}` : `= ${literal(input.target_node)}`
       }${input.mode === 'strongest' ? ' AND weight > 0' : ''}
       ORDER BY weight ${order}, len(path), node_id`
    )

    const paths: PathResult[] = rows.map((r) => {
      const nodes: string[] = JSON.parse(r.path)
      const weights: number[] = JSON.parse(r.weights)
      return {
        source: input.source_node,
        target: r.node_id,
        path: nodes.map((node_id, i) => ({ node_id, cumulative_weight: weights[i] })),
        total_weight: Number(r.weight),
        hops: nodes.length - 1,
      }
    })

    logger.debug('graph.weighted_path: done', {
      mode: input.mode,
      paths_found: paths.length,
      duration_ms: Date.now() - t0,
    })
    return {
      success: true,
      algorithm: 'weighted_path',
      mode: input.mode,
      paths,
      max_hops: input.max_hops,
    }
  } catch (error) {
    logger.error('graph.weighted_path failed', { duration_ms: Date.now() - t0, error })
    throw GraphError.fromUnknown(error)
  } finally {
    await dropTempTable(session, distTable)
    await dropTempTable(session, distNextTable)
  }
}
