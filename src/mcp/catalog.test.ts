import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, test } from 'bun:test'

import { allTools, selectTools } from './catalog'

// guide.md's tool table is the only place a host can see what mounting this
// actually exposes, which makes it a contract and not a convenience. Both sides
// read fine on their own when they drift — the table stays plausible while the
// catalog moves under it — so nothing but a test catches it. The count sentence
// is in here because it was already wrong once: it said "seventeen" while the
// catalog held twenty-one.

const guide = readFileSync(
  fileURLToPath(new URL('../../guide.md', import.meta.url)),
  'utf8',
)

/** The number words the count sentence uses. Extend when the catalog grows. */
const WORDS: Record<number, string> = {
  3: 'three',
  4: 'four',
  5: 'five',
  6: 'six',
  7: 'seven',
  10: 'ten',
  11: 'eleven',
  12: 'twelve',
  13: 'thirteen',
  14: 'fourteen',
  15: 'fifteen',
  16: 'sixteen',
  17: 'seventeen',
  18: 'eighteen',
  19: 'nineteen',
  20: 'twenty',
  21: 'twenty-one',
  22: 'twenty-two',
  23: 'twenty-three',
  24: 'twenty-four',
  25: 'twenty-five',
  26: 'twenty-six',
  27: 'twenty-seven',
  28: 'twenty-eight',
  29: 'twenty-nine',
  30: 'thirty',
  31: 'thirty-one',
  32: 'thirty-two',
  33: 'thirty-three',
  34: 'thirty-four',
  35: 'thirty-five',
  36: 'thirty-six',
  37: 'thirty-seven',
  38: 'thirty-eight',
  39: 'thirty-nine',
  40: 'forty',
  41: 'forty-one',
  42: 'forty-two',
  43: 'forty-three',
  44: 'forty-four',
  45: 'forty-five',
  46: 'forty-six',
  47: 'forty-seven',
  48: 'forty-eight',
  49: 'forty-nine',
  50: 'fifty',
  51: 'fifty-one',
  52: 'fifty-two',
  53: 'fifty-three',
  54: 'fifty-four',
  55: 'fifty-five',
  56: 'fifty-six',
  57: 'fifty-seven',
  58: 'fifty-eight',
  59: 'fifty-nine',
  60: 'sixty',
  61: 'sixty-one',
  62: 'sixty-two',
  63: 'sixty-three',
  64: 'sixty-four',
}

describe('the tool catalog ↔ guide.md', () => {
  test('every tool is named in the guide', () => {
    const missing = allTools()
      .map((t) => t.name)
      .filter((name) => !guide.includes(`\`${name}\``))
    expect(missing).toEqual([])
  })

  test('the guide names no tool that does not exist', () => {
    const real = new Set(allTools().map((t) => t.name))
    // Only the table's rows — a backticked snake_case name in a `|` line.
    const claimed = new Set<string>()
    for (const line of guide.split('\n')) {
      if (!line.startsWith('|')) continue
      for (const m of line.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) {
        claimed.add(m[1] ?? '')
      }
    }
    // `wf_change` and friends are table nouns, not tools; only flag names that
    // look like a tool the guide is offering and that nothing implements.
    const phantom = [...claimed].filter(
      (n) => !real.has(n) && /^(?:list|get|create|update|delete|run|draft)_/.test(n),
    )
    expect(phantom).toEqual([])
  })

  test('the counts in the guide are the real counts', () => {
    const tools = allTools()
    const reads = selectTools(tools, false).length
    const writes = tools.length - reads
    const sentence = `${WORDS[tools.length]} tools — ${WORDS[reads]} reads, and ${WORDS[writes]} writes`
    expect(guide.toLowerCase()).toContain(sentence.toLowerCase())
  })
})
