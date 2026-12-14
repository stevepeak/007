import { describe, expect, test } from 'bun:test'

import { firstLine, toText, truncate, truncateMiddle } from './text'

describe('truncate', () => {
  test('returns text that fits unchanged', () => {
    expect(truncate({ text: 'abcde', max: 5 })).toBe('abcde')
    expect(truncate({ text: 'abcde', max: 5, suffix: 'count' })).toBe('abcde')
  })

  test('ellipsis fits within max and drops whitespace before the …', () => {
    expect(truncate({ text: 'abcdefgh', max: 5 })).toBe('abcd…')
    expect(truncate({ text: 'abc defgh', max: 5 })).toBe('abc…')
  })

  test('count keeps max chars and names how many were dropped', () => {
    expect(truncate({ text: 'abcdefgh', max: 5, suffix: 'count' })).toBe(
      'abcde… [truncated 3 chars]',
    )
    expect(
      truncate({ text: 'abcdefgh', max: 5, suffix: 'count', hint: 'ask' }),
    ).toBe('abcde… [truncated 3 chars — ask]')
  })
})

describe('firstLine', () => {
  test('takes the first non-empty trimmed line, truncated', () => {
    expect(firstLine('\n  hello world  \nnext', 8)).toBe('hello w…')
  })
})

describe('toText', () => {
  test('matches JSON.stringify for JSON values', () => {
    expect(toText('hi')).toBe('hi')
    expect(toText(42)).toBe('42')
    expect(toText(true)).toBe('true')
    expect(toText({ a: [1] })).toBe('{"a":[1]}')
    expect(toText({ a: 1 }, { indent: 2 })).toBe('{\n  "a": 1\n}')
  })

  test('null is nullText, undefined is empty', () => {
    expect(toText(null)).toBe('')
    expect(toText(null, { nullText: 'null' })).toBe('null')
    expect(toText(undefined, { nullText: 'null' })).toBe('')
  })

  test('never throws on what JSON.stringify rejects', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(toText(cyclic)).toBe('[object Object]')
    expect(toText(10n)).toBe('10')
  })
})

describe('truncateMiddle', () => {
  test('leaves short text alone', () => {
    expect(truncateMiddle({ text: 'abc', max: 5 })).toBe('abc')
  })

  test('keeps the start and the end and says how much went', () => {
    expect(truncateMiddle({ text: 'abcdefghij', max: 4, hint: 'fit' })).toBe(
      'ab\n… [6 chars cut from the middle — fit] …\nij',
    )
  })
})
