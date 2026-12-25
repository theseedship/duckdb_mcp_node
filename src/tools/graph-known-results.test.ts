/**
 * Graph tools checked against results known in advance: small invented graphs,
 * Zachary's karate club, and an exhaustive search of paths.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { DuckDBService } from '../duckdb/service.js'
import { handleCommunityDetect, handleModularity } from './graph-community.js'
import { handleWeightedPath } from './graph-paths.js'

type Edge = [string, string, number?]

/** Every pair of a group, once. */
const clique = (names: string[]): Edge[] =>
  names.flatMap((a, i) => names.slice(i + 1).map((b): Edge => [a, b]))

const LEFT = ['a1', 'a2', 'a3', 'a4', 'a5']
const RIGHT = ['b1', 'b2', 'b3', 'b4', 'b5']
const TWO_GROUPS: Edge[] = [...clique(LEFT), ...clique(RIGHT), ['a5', 'b1']]

// Zachary (1977): each member, then the members met afterwards in the list.
const KARATE: Record<number, number[]> = {
  1: [2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 18, 20, 22, 32],
  2: [3, 4, 8, 14, 18, 20, 22, 31],
  3: [4, 8, 9, 10, 14, 28, 29, 33],
  4: [8, 13, 14],
  5: [7, 11],
  6: [7, 11, 17],
  7: [17],
  9: [31, 33, 34],
  10: [34],
  14: [34],
  15: [33, 34],
  16: [33, 34],
  19: [33, 34],
  20: [34],
  21: [33, 34],
  23: [33, 34],
  24: [26, 28, 30, 33, 34],
  25: [26, 28, 32],
  26: [32],
  27: [30, 34],
  28: [34],
  29: [32, 34],
  30: [33, 34],
  31: [33, 34],
  32: [33, 34],
  33: [34],
}
const KARATE_EDGES = Object.entries(KARATE).flatMap(([a, others]) =>
  others.map((b): Edge => [a, String(b)])
)
/** The members who stayed with the instructor when the club split. */
const INSTRUCTOR = [1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 13, 14, 17, 18, 20, 22].map(String)

describe('graph tools: results known in advance', () => {
  let duckdb: DuckDBService

  beforeEach(async () => {
    duckdb = new DuckDBService({ memory: '512MB', threads: 1 })
    await duckdb.initialize()
    await duckdb.executeQuery('CREATE TABLE n (id VARCHAR, space VARCHAR, grp VARCHAR)')
    await duckdb.executeQuery('CREATE TABLE e (src VARCHAR, dst VARCHAR, w DOUBLE, space VARCHAR)')
  })

  afterEach(() => duckdb.close())

  const base = {
    node_table: 'n',
    edge_table: 'e',
    node_id_column: 'id',
    source_column: 'src',
    target_column: 'dst',
  }

  async function add(edges: Edge[], groupOf: (id: string) => string | null = () => null) {
    const text = (value: string | null) =>
      value === null ? 'NULL' : `'${value.replace(/'/g, "''")}'`
    const ids = [...new Set(edges.flatMap(([a, b]) => [a, b]))]
    await duckdb.executeQuery(
      `INSERT INTO n VALUES ${ids.map((id) => `(${text(id)}, 's1', ${text(groupOf(id))})`)}`
    )
    await duckdb.executeQuery(
      `INSERT INTO e VALUES ${edges.map(([a, b, w]) => `(${text(a)}, ${text(b)}, ${w ?? 1}, 's1')`)}`
    )
  }

  const groups = (result: Awaited<ReturnType<typeof handleCommunityDetect>>) =>
    result.communities.map((c) => c.members).sort()

  describe('graph.community_detect', () => {
    it.each([false, true])(
      'separates two groups joined by one relation (directed: %s)',
      async (directed) => {
        await add(TWO_GROUPS)
        const result = await handleCommunityDetect({ ...base, directed }, duckdb)

        expect(groups(result)).toEqual([LEFT, RIGHT])
        expect(result.communities.map((c) => c.community_id).sort()).toEqual(['a1', 'b1'])
        expect(result.node_assignments).toContainEqual({ node_id: 'b4', community_id: 'b1' })
        expect(result.converged).toBe(true)
      }
    )

    it('keeps nodes without relation, and counts duplicate node rows once', async () => {
      await add(TWO_GROUPS)
      await duckdb.executeQuery(`INSERT INTO n VALUES ('a1', 's1', NULL), ('alone', 's1', NULL)`)
      const result = await handleCommunityDetect(base, duckdb)

      expect(groups(result)).toEqual([LEFT, ['alone'], RIGHT])
    })

    it('settles at once when no relation is left', async () => {
      await add(TWO_GROUPS)
      await duckdb.executeQuery('DELETE FROM e')
      const result = await handleCommunityDetect(base, duckdb)

      expect(result).toMatchObject({ num_communities: 10, iterations_used: 1, converged: true })
      expect((await handleModularity(base, duckdb)).modularity).toBe(0)
    })

    it('stays inside the filter', async () => {
      await add(TWO_GROUPS)
      // In the other space, relations tie the two groups together.
      await duckdb.executeQuery(
        `INSERT INTO e SELECT a.id, b.id, 1, 's2' FROM n a, n b WHERE a.id < b.id`
      )
      await duckdb.executeQuery(`INSERT INTO n SELECT id, 's2', NULL FROM n`)
      const result = await handleCommunityDetect({ ...base, filter: `space = 's1'` }, duckdb)

      expect(groups(result)).toEqual([LEFT, RIGHT])
    })

    it('finds larger groups in a graph of 20,000 relations', async () => {
      // 40 groups of 50 nodes; three relations out of four stay inside a group.
      await duckdb.executeQuery(`INSERT INTO n SELECT i, 's1', i // 50 FROM range(2000) t(i)`)
      await duckdb.executeQuery(
        `INSERT INTO e
         SELECT a, CASE WHEN i % 4 > 0 THEN a // 50 * 50 + hash(i + 5) % 50
                        ELSE hash(i + 5) % 2000 END, 1, 's1'
         FROM (SELECT i, hash(i) % 2000 AS a FROM range(20000) t(i))`
      )
      const result = await handleCommunityDetect(base, duckdb)

      expect(result.converged).toBe(true)
      expect(result.num_communities).toBe(40)
      expect(result.communities.every((c) => c.size === 50)).toBe(true)
    })

    it('stops at max_iterations and says it did not finish', async () => {
      await add(KARATE_EDGES)
      const result = await handleCommunityDetect({ ...base, max_iterations: 1 }, duckdb)

      expect(result.iterations_used).toBe(1)
      expect(result.converged).toBe(false)
    })
  })

  describe('graph.modularity', () => {
    it('scores the split of two groups joined by one relation', async () => {
      await add(TWO_GROUPS, (id) => id[0])
      const expected = 2 * (10 / 21 - (21 / 42) ** 2)

      for (const community_column of ['grp', undefined]) {
        const result = await handleModularity({ ...base, community_column }, duckdb)
        expect(result.modularity).toBeCloseTo(expected, 10)
        expect(result).toMatchObject({ num_communities: 2, total_edges: 21 })
      }
    })

    it('gives 0 when everything is in one community', async () => {
      await add(TWO_GROUPS, () => 'all')
      const result = await handleModularity({ ...base, community_column: 'grp' }, duckdb)

      expect(result.modularity).toBeCloseTo(0, 10)
    })

    it('counts only the relations inside the filter', async () => {
      await add(TWO_GROUPS, (id) => id[0])
      await duckdb.executeQuery(
        `INSERT INTO e SELECT a.id, b.id, 1, 's2' FROM n a, n b WHERE a.id < b.id`
      )
      const result = await handleModularity(
        { ...base, community_column: 'grp', filter: `space = 's1'` },
        duckdb
      )

      expect(result.total_edges).toBe(21)
      expect(result.modularity).toBeCloseTo(2 * (10 / 21 - (21 / 42) ** 2), 10)
    })

    it('leaves a node without community on its own', async () => {
      await add(
        [
          ['a', 'b'],
          ['c', 'd'],
        ],
        (id) => (id < 'c' ? 'g' : null)
      )
      const result = await handleModularity({ ...base, community_column: 'grp' }, duckdb)

      // [1/2 - (2/4)²] for a and b, then -(1/4)² for c and for d.
      expect(result.modularity).toBeCloseTo(0.125, 10)
      expect(result.num_communities).toBe(3)
    })

    it("matches the published values on Zachary's karate club", async () => {
      await add(KARATE_EDGES, (id) => (INSTRUCTOR.includes(id) ? 'instructor' : 'administrator'))
      expect(KARATE_EDGES).toHaveLength(78)

      const split = await handleModularity({ ...base, community_column: 'grp' }, duckdb)
      expect(split.modularity).toBeCloseTo(0.3715, 4)

      // 0.4198 is the proven maximum for this graph.
      const found = await handleModularity(base, duckdb)
      expect(found.modularity).toBeGreaterThan(0.4)
      expect(found.modularity).toBeLessThan(0.4199)
    })
  })

  describe('graph.weighted_path', () => {
    const chain = (result: Awaited<ReturnType<typeof handleWeightedPath>>) =>
      result.paths[0]?.path.map((step) => step.node_id)

    it('finds a near target whatever the number of neighbours', async () => {
      const crowd = Array.from({ length: 8 }, (_, i): Edge => ['s', `x${i}`, 0.9])
      await add([...crowd, ['s', 'm', 0.5], ['m', 't', 0.5]])
      const result = await handleWeightedPath(
        { ...base, weight_column: 'w', source_node: 's', target_node: 't', mode: 'cheapest' },
        duckdb
      )

      expect(chain(result)).toEqual(['s', 'm', 't'])
      expect(result.paths[0]).toMatchObject({ total_weight: 1, hops: 2 })
      expect(result.paths[0].path.map((s) => s.cumulative_weight)).toEqual([0, 0.5, 1])
    })

    it.each(['strongest', 'cheapest', 'combined'])(
      '%s never goes round in circles',
      async (mode) => {
        await add([
          ['a', 'b', 0.9],
          ['b', 'a', 0.9],
          ['b', 'c', 0.9],
        ])
        const args = { ...base, weight_column: 'w', source_node: 'a', target_node: 'c', mode }

        expect(chain(await handleWeightedPath(args, duckdb))).toEqual(['a', 'b', 'c'])
      }
    )

    it('counts hops when there is no weight column', async () => {
      await add([
        ['a', 'b'],
        ['b', 'c'],
        ['c', 'd'],
        ['a', 'c'],
      ])
      for (const mode of ['strongest', 'cheapest']) {
        const args = { ...base, source_node: 'a', target_node: 'd', mode }
        expect(chain(await handleWeightedPath(args, duckdb))).toEqual(['a', 'c', 'd'])
      }
    })

    it('respects max_hops', async () => {
      await add([
        ['a', 'b'],
        ['b', 'c'],
        ['c', 'd'],
      ])
      const args = { ...base, source_node: 'a', target_node: 'd' }

      expect((await handleWeightedPath({ ...args, max_hops: 2 }, duckdb)).paths).toEqual([])
      expect((await handleWeightedPath({ ...args, max_hops: 3 }, duckdb)).paths).toHaveLength(1)
    })

    it.each(['strongest', 'cheapest'])('%s equals an exhaustive search', async (mode) => {
      let seed = 7
      const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647
      const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
      const edges = names.flatMap((a) =>
        names
          .filter((b) => b !== a && random() < 0.45)
          .map((b): Edge => [a, b, Math.round(random() * 98 + 1) / 100])
      )
      await add(edges)
      const strongest = mode === 'strongest'

      for (const max_hops of [1, 2, 3, 6]) {
        const best = new Map<string, number>()
        const walk = (path: string[], weight: number) => {
          const node = path[path.length - 1]
          if (path.length > 1) {
            const known = best.get(node) ?? (strongest ? -Infinity : Infinity)
            best.set(node, strongest ? Math.max(known, weight) : Math.min(known, weight))
          }
          if (path.length > max_hops) return
          for (const [a, b, w = 1] of edges) {
            if (a === node && !path.includes(b)) {
              walk([...path, b], strongest ? weight * w : weight + 1 - w)
            }
          }
        }
        walk(['a'], strongest ? 1 : 0)

        const result = await handleWeightedPath(
          { ...base, weight_column: 'w', source_node: 'a', mode, max_hops },
          duckdb
        )
        expect(result.paths.map((p) => p.target).sort()).toEqual([...best.keys()].sort())
        for (const p of result.paths) {
          expect(p.total_weight).toBeCloseTo(best.get(String(p.target)) ?? NaN, 9)
          expect(p.hops).toBeLessThanOrEqual(max_hops)
        }
      }
    })
  })

  it('accepts names with an apostrophe or a comma', async () => {
    const edges: Edge[] = [
      ["l'usine", 'Dupont, Marie', 0.8],
      ['Dupont, Marie', "l'atelier", 0.5],
    ]
    await add(edges)
    const path = await handleWeightedPath(
      { ...base, weight_column: 'w', source_node: "l'usine", target_node: "l'atelier" },
      duckdb
    )

    expect(path.paths[0].path.map((s) => s.node_id)).toEqual([
      "l'usine",
      'Dupont, Marie',
      "l'atelier",
    ])
    expect(path.paths[0].hops).toBe(2)
    expect((await handleModularity(base, duckdb)).total_edges).toBe(2)
  })
})
