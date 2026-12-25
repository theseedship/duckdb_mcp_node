/**
 * F2: Community detection (Louvain) and modularity
 *
 * DuckDB filters, joins and merges the relations; the grouping itself runs in
 * memory on the merged list, so results do not depend on the host's SQL loop.
 */

import {
  CommunityDetectInputSchema,
  ModularityInputSchema,
  type GraphInputBase,
} from '../types/graph-schemas.js'
import type { CommunityDetectResult, ModularityResult } from '../types/graph-types.js'
import { openComputeSession, type ComputeSession, type DuckDBLike } from '../compute-session.js'
import {
  validateGraphTables,
  tempTablePrefix,
  getColumnRefs,
  filterClause,
  dropTempTable,
} from './graph-utils.js'
import { escapeIdentifier } from '../utils/sql-escape.js'
import { logger } from '../utils/logger.js'
import { GraphError } from '../errors/graph-errors.js'

/** `count` parallel relations from node `src` to node `dst` (positions in the node list). */
interface Edge {
  src: number
  dst: number
  count: number
}

interface LoadedGraph {
  /** One entry per distinct node id, in id order. */
  nodes: Array<{ node_id: string | number; community: unknown }>
  edges: Edge[]
  /** Relations inside the filter whose two ends are known nodes. */
  total: number
}

async function loadGraph(
  session: ComputeSession,
  input: GraphInputBase,
  communityColumn?: string
): Promise<LoadedGraph> {
  const { nodeTable, nodeIdCol, sourceCol, targetCol, edgeSub } = getColumnRefs(input)
  const community = communityColumn ? `MIN(${escapeIdentifier(communityColumn)})` : 'NULL'
  const nodeList = `${tempTablePrefix()}_nodes`
  try {
    await session.exec(
      `CREATE TEMP TABLE ${nodeList} AS
       SELECT node_id, community, ROW_NUMBER() OVER (ORDER BY node_id) - 1 AS idx
       FROM (SELECT ${nodeIdCol} AS node_id, ${community} AS community
             FROM ${nodeTable}${filterClause(input)} GROUP BY ${nodeIdCol})
       WHERE node_id IS NOT NULL`
    )
    const nodes = await session.exec(`SELECT node_id, community FROM ${nodeList} ORDER BY idx`)
    const rows = await session.exec(
      `SELECT s.idx AS src, t.idx AS dst, COUNT(*) AS cnt
       FROM ${edgeSub} e
       JOIN ${nodeList} s ON e.${sourceCol} = s.node_id
       JOIN ${nodeList} t ON e.${targetCol} = t.node_id
       GROUP BY s.idx, t.idx
       ORDER BY s.idx, t.idx`
    )
    const edges = rows.map((r) => ({
      src: Number(r.src),
      dst: Number(r.dst),
      count: Number(r.cnt),
    }))
    return { nodes, edges, total: edges.reduce((sum, e) => sum + e.count, 0) }
  } finally {
    await dropTempTable(session, nodeList)
  }
}

/** A pass that raises modularity by no more than this ends the level. */
const MIN_GAIN = 1e-3

/**
 * Louvain: move each node to the neighbouring community that raises modularity
 * the most, merge every community into one node, start again until nothing moves.
 * Nodes are visited in id order, so the same graph always gives the same groups.
 * Like every method based on modularity, it may join small groups in a large graph.
 *
 * With Q = SUM_c [ inside(c)/m - out(c)*in(c)/m² ], an undirected relation
 * counts half on each side; the same formula then covers both kinds of graph.
 */
function louvain(
  graph: LoadedGraph,
  maxPasses: number,
  directed: boolean
): { labels: number[]; passes: number; converged: boolean } {
  let labels = graph.nodes.map((_, i) => i)
  let edges = graph.edges
  let size = labels.length
  let passes = 0

  for (;;) {
    const out = new Float64Array(size)
    const into = new Float64Array(size)
    const neighbours = Array.from({ length: size }, () => new Map<number, number>())
    for (const { src, dst, count } of edges) {
      const half = directed ? 0 : count / 2
      out[src] += count - half
      into[src] += half
      out[dst] += half
      into[dst] += count - half
      if (src !== dst) {
        neighbours[src].set(dst, (neighbours[src].get(dst) ?? 0) + count)
        neighbours[dst].set(src, (neighbours[dst].get(src) ?? 0) + count)
      }
    }

    const community = Array.from({ length: size }, (_, i) => i)
    const outOf = out.slice()
    const intoOf = into.slice()
    let moved = false
    let settled = size === 0
    while (!settled && passes < maxPasses) {
      passes++
      let gained = 0
      for (let node = 0; node < size; node++) {
        const own = community[node]
        outOf[own] -= out[node]
        intoOf[own] -= into[node]
        const links = new Map([[own, 0]])
        for (const [other, count] of neighbours[node]) {
          links.set(community[other], (links.get(community[other]) ?? 0) + count)
        }
        let best = own
        let bestGain = -Infinity
        let ownGain = 0
        for (const [candidate, count] of links) {
          const expected = out[node] * intoOf[candidate] + into[node] * outOf[candidate]
          const gain = count - expected / graph.total
          // The node's own community comes first: a tie never moves it.
          if (candidate === own) ownGain = gain
          if (gain > bestGain + 1e-9) {
            best = candidate
            bestGain = gain
          }
        }
        outOf[best] += out[node]
        intoOf[best] += into[node]
        if (best !== own) {
          community[node] = best
          gained += bestGain - ownGain
          moved = true
        }
      }
      settled = gained <= MIN_GAIN * graph.total
    }

    // Merge each community into one node for the next level.
    const renumbered = new Map<number, number>()
    for (const c of community) if (!renumbered.has(c)) renumbered.set(c, renumbered.size)
    const next = community.map((c) => renumbered.get(c) ?? 0)
    labels = labels.map((label) => next[label])
    if (!settled || !moved) return { labels, passes, converged: settled }

    const merged = new Map<number, Edge>()
    size = renumbered.size
    for (const { src, dst, count } of edges) {
      const key = next[src] * size + next[dst]
      const edge = merged.get(key)
      if (edge) edge.count += count
      else merged.set(key, { src: next[src], dst: next[dst], count })
    }
    edges = [...merged.values()]
  }
}

/**
 * graph.community_detect — Louvain
 * Groups of nodes that are more linked together than chance would explain.
 * Each community is named after its smallest node id.
 */
export async function handleCommunityDetect(
  args: unknown,
  duckdb: DuckDBLike | ComputeSession
): Promise<CommunityDetectResult> {
  const session = openComputeSession(duckdb)

  const input = CommunityDetectInputSchema.parse(args)
  const t0 = Date.now()
  const { distinctNodeCount, nodeCount, edgeCount } = await validateGraphTables(session, input)
  logger.debug('graph.community_detect: start', {
    nodes: nodeCount,
    edges: edgeCount,
    distinct_node_count: distinctNodeCount,
    max_iterations: input.max_iterations,
    directed: input.directed,
    has_filter: Boolean(input.filter),
  })
  if (distinctNodeCount < nodeCount) {
    logger.warn('graph.community: node table has duplicate node_ids — each one counts once', {
      nodeCount,
      distinctNodeCount,
      duplicates: nodeCount - distinctNodeCount,
    })
  }

  try {
    const graph = await loadGraph(session, input)
    const { labels, passes, converged } = louvain(graph, input.max_iterations, input.directed)

    // Nodes are in id order: the first member met is the smallest one.
    const groups = new Map<number, (string | number)[]>()
    graph.nodes.forEach(({ node_id }, i) => {
      const members = groups.get(labels[i])
      if (members) members.push(node_id)
      else groups.set(labels[i], [node_id])
    })
    const communities = [...groups.values()].map((members) => ({
      community_id: members[0],
      size: members.length,
      members,
    }))
    const node_assignments = communities.flatMap(({ community_id, members }) =>
      members.map((node_id) => ({ node_id, community_id }))
    )
    communities.sort((a, b) => b.size - a.size)

    logger.debug('graph.community_detect: done', {
      num_communities: communities.length,
      iterations_used: passes,
      converged,
      duration_ms: Date.now() - t0,
    })

    return {
      success: true,
      algorithm: 'louvain',
      communities,
      node_assignments,
      num_communities: communities.length,
      iterations_used: passes,
      converged,
    }
  } catch (error) {
    logger.error('graph.community_detect failed', { duration_ms: Date.now() - t0, error })
    throw GraphError.fromUnknown(error)
  }
}

/**
 * graph.modularity — Modularity score Q of an undirected grouping
 * Q = SUM_c [ L_c/m - (K_c/2m)² ]: L_c relations inside community c, K_c the
 * degrees of its nodes, m all relations inside the filter.
 * If no community_column is given, scores the groups of community_detect.
 */
export async function handleModularity(
  args: unknown,
  duckdb: DuckDBLike | ComputeSession
): Promise<ModularityResult> {
  const session = openComputeSession(duckdb)

  const input = ModularityInputSchema.parse(args)
  const t0 = Date.now()
  const { edgeCount, nodeCount, distinctNodeCount } = await validateGraphTables(session, input)
  logger.debug('graph.modularity: start', {
    nodes: nodeCount,
    edges: edgeCount,
    distinct_node_count: distinctNodeCount,
    has_community_column: Boolean(input.community_column),
    max_iterations: input.max_iterations,
  })

  try {
    const graph = await loadGraph(session, input, input.community_column)
    const labels: Array<number | string> = input.community_column
      ? // A node without community stands alone.
        graph.nodes.map(({ community }, i) => (community == null ? i : `c:${String(community)}`))
      : louvain(graph, input.max_iterations, false).labels

    const m = graph.total
    const inside = new Map<number | string, number>()
    const degree = new Map<number | string, number>()
    const add = (map: typeof inside, key: number | string, count: number) =>
      map.set(key, (map.get(key) ?? 0) + count)
    for (const { src, dst, count } of graph.edges) {
      add(degree, labels[src], count)
      add(degree, labels[dst], count)
      if (labels[src] === labels[dst]) add(inside, labels[src], count)
    }
    let Q = 0
    for (const [label, k] of degree) Q += (inside.get(label) ?? 0) / m - (k / (2 * m)) ** 2

    logger.debug('graph.modularity: done', {
      modularity: Q,
      num_communities: degree.size,
      total_edges: m,
      duration_ms: Date.now() - t0,
    })

    return {
      success: true,
      algorithm: 'modularity',
      modularity: Q,
      num_communities: degree.size,
      total_edges: m,
    }
  } catch (error) {
    logger.error('graph.modularity failed', { duration_ms: Date.now() - t0, error })
    throw GraphError.fromUnknown(error)
  }
}
