import { describe, expect, test } from 'bun:test'

import { resolveKeyPools, wfKeyPoolsSchema } from './key-pools'

describe('wfKeyPoolsSchema', () => {
  test('accepts pools with a default that exists', () => {
    const parsed = wfKeyPoolsSchema.safeParse({
      pools: [{ id: 'bulk', name: 'Bulk', credentials: ['a', 'b'] }],
      defaultPoolId: 'bulk',
    })
    expect(parsed.success).toBe(true)
  })

  test('rejects a default that names no pool, duplicate ids and credentials', () => {
    const issues = (value: unknown) => {
      const parsed = wfKeyPoolsSchema.safeParse(value)
      return parsed.success ? [] : parsed.error.issues.map((i) => i.message)
    }
    expect(issues({ pools: [], defaultPoolId: 'x' })).toEqual([
      'The default pool "x" does not exist.',
    ])
    expect(
      issues({
        pools: [
          { id: 'a', name: 'A', credentials: ['k'] },
          { id: 'a', name: 'A2', credentials: ['k', 'k'] },
        ],
        defaultPoolId: null,
      }),
    ).toEqual([
      'Two pools share the id "a".',
      'Pool "a" lists a credential twice.',
    ])
  })

  test('a stored value that no longer validates reads as no pools', () => {
    expect(resolveKeyPools({ pools: 'nope' })).toEqual({
      pools: [],
      defaultPoolId: null,
    })
    expect(resolveKeyPools(undefined).pools).toEqual([])
  })
})
