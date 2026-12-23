import { describe, expect, it } from 'vitest'
import {
  JsonPathError,
  evaluateJsonPath,
  extractJsonPathValue,
  normalizeJsonPath,
  parseJsonPath,
  projectByJsonPaths,
} from './jsonpath.ts'

const SAMPLE_RELEASE_DOC = {
  _id: 'rel-2026',
  'release-channel': 'stable',
  'meta.info': {
    'build tag': 'rc-1',
    minVersion: 8,
  },
  platforms: {
    android: {
      variants: [
        {
          arch: 'arm64',
          versionName: '8.0.68',
          sizeMb: 42,
          active: true,
          url: 'https://example.com/app-arm64.apk',
        },
        {
          arch: 'arm32',
          versionName: '8.0.41',
          sizeMb: 38,
          active: false,
          url: 'https://example.com/app-arm32.apk',
        },
        {
          arch: 'x86_64',
          versionName: '8.0.68',
          sizeMb: 45,
          active: true,
          url: 'https://example.com/app-x86_64.apk',
        },
      ],
    },
    ios: {
      versionName: '8.0.70',
      minOs: 16,
    },
  },
  emptyVal: null,
  zeroVal: 0,
  falseVal: false,
}

describe('normalizeJsonPath & parseJsonPath', () => {
  it('normalizes optional json: prefix and classifies singular vs multi-match paths', () => {
    expect(normalizeJsonPath('json:$.platforms.android.variants[0].versionName')).toBe(
      '$.platforms.android.variants[0].versionName',
    )
    expect(normalizeJsonPath('  JSON: $.a.b  ')).toBe('$.a.b')
    expect(normalizeJsonPath('$')).toBe('$')

    expect(parseJsonPath('$').isSingular).toBe(true)
    expect(parseJsonPath('json:$.platforms.android.variants[0].versionName').isSingular).toBe(true)
    expect(parseJsonPath("$['meta.info'][\"build tag\"]").isSingular).toBe(true)
    expect(parseJsonPath('$.platforms.android.variants[-1].arch').isSingular).toBe(true)

    expect(parseJsonPath('$.platforms.android.variants[*].versionName').isSingular).toBe(false)
    expect(parseJsonPath('$.platforms.*').isSingular).toBe(false)
    expect(parseJsonPath('$.platforms.android.variants[0:2]').isSingular).toBe(false)
    expect(parseJsonPath('$.platforms.android.variants[0,2]').isSingular).toBe(false)
    expect(parseJsonPath('$..versionName').isSingular).toBe(false)
    expect(parseJsonPath('$.platforms.android.variants[?(@.active)]').isSingular).toBe(false)
  })

  it('rejects malformed, empty, or unsafe path expressions with JsonPathError', () => {
    const invalidPaths = [
      '',
      '   ',
      'json:',
      'json:   ',
      'platforms.android',
      '$.',
      '$.a.',
      '$..',
      '$.a[]',
      '$.a[',
      '$.a[0',
      '$.a[0,]',
      '$.a[abc]',
      "$['unterminated",
      '$["bad\\u12zz"]',
      '$.a..',
      '$.a.[0]',
      '$.a[?(@.id==)]',
      '$.a[?(@.id=="x"]',
      '$.a[?(process.exit(1))]',
      '$.a[?(globalThis)]',
      '$.a trailing',
    ]
    for (const bad of invalidPaths) {
      expect(() => parseJsonPath(bad), `expected invalid: ${bad}`).toThrow(JsonPathError)
    }
    expect(() => parseJsonPath(null as unknown as string)).toThrow(JsonPathError)
  })
})

describe('evaluateJsonPath', () => {
  it('supports root, dot properties (hyphenated & underscore), and bracket quoted keys', () => {
    expect(evaluateJsonPath(SAMPLE_RELEASE_DOC, '$')).toEqual([SAMPLE_RELEASE_DOC])
    expect(evaluateJsonPath(SAMPLE_RELEASE_DOC, '$._id')).toEqual(['rel-2026'])
    expect(evaluateJsonPath(SAMPLE_RELEASE_DOC, '$.release-channel')).toEqual(['stable'])
    expect(evaluateJsonPath(SAMPLE_RELEASE_DOC, "$['meta.info'][\"build tag\"]")).toEqual(['rc-1'])
    expect(
      evaluateJsonPath(
        { "a'b": { 'c"d': { 'line\nbreak': 'ok' } } },
        "$['a\\'b'][\"c\\\"d\"]['line\\nbreak']",
      ),
    ).toEqual(['ok'])
  })

  it('supports positive and negative array indices, including json: prefix', () => {
    expect(
      evaluateJsonPath(SAMPLE_RELEASE_DOC, 'json:$.platforms.android.variants[0].versionName'),
    ).toEqual(['8.0.68'])
    expect(
      evaluateJsonPath(SAMPLE_RELEASE_DOC, '$.platforms.android.variants[-1].arch'),
    ).toEqual(['x86_64'])
    expect(evaluateJsonPath(SAMPLE_RELEASE_DOC, '$.platforms.android.variants[99]')).toEqual([])
    expect(evaluateJsonPath(SAMPLE_RELEASE_DOC, '$.platforms.android.variants[-99]')).toEqual([])
    expect(evaluateJsonPath(SAMPLE_RELEASE_DOC, '$.platforms[0]')).toEqual([])
  })

  it('supports wildcards [*] and .* with deterministic sorted object key order', () => {
    expect(
      evaluateJsonPath(SAMPLE_RELEASE_DOC, '$.platforms.android.variants[*].arch'),
    ).toEqual(['arm64', 'arm32', 'x86_64'])

    const objA = { z: 1, a: 2, m: 3 }
    const objB = { m: 3, z: 1, a: 2 }
    expect(evaluateJsonPath(objA, '$.*')).toEqual([2, 3, 1])
    expect(evaluateJsonPath(objB, '$.*')).toEqual([2, 3, 1])
    expect(evaluateJsonPath(objA, '$[*]')).toEqual([2, 3, 1])
  })

  it('supports array slices [start:end:step] including negative indices and reverse step', () => {
    const arr = { items: [10, 20, 30, 40, 50] }
    expect(evaluateJsonPath(arr, '$.items[0:2]')).toEqual([10, 20])
    expect(evaluateJsonPath(arr, '$.items[1:]')).toEqual([20, 30, 40, 50])
    expect(evaluateJsonPath(arr, '$.items[:3]')).toEqual([10, 20, 30])
    expect(evaluateJsonPath(arr, '$.items[-2:]')).toEqual([40, 50])
    expect(evaluateJsonPath(arr, '$.items[:-2]')).toEqual([10, 20, 30])
    expect(evaluateJsonPath(arr, '$.items[0:5:2]')).toEqual([10, 30, 50])
    expect(evaluateJsonPath(arr, '$.items[::-1]')).toEqual([50, 40, 30, 20, 10])
    expect(evaluateJsonPath(arr, '$.items[0:3:0]')).toEqual([])
  })

  it('supports index, property, and mixed unions', () => {
    expect(
      evaluateJsonPath(SAMPLE_RELEASE_DOC, '$.platforms.android.variants[0,2].arch'),
    ).toEqual(['arm64', 'x86_64'])
    expect(
      evaluateJsonPath(SAMPLE_RELEASE_DOC, "$['_id','release-channel']"),
    ).toEqual(['rel-2026', 'stable'])
    expect(
      evaluateJsonPath({ items: ['a', 'b', 'c', 'd'] }, '$.items[0, -1, 1:3]'),
    ).toEqual(['a', 'd', 'b', 'c'])
  })

  it('supports recursive descent ..prop, ..*, and ..[bracket] deterministically and cycle-safely', () => {
    expect(evaluateJsonPath(SAMPLE_RELEASE_DOC, '$..versionName')).toEqual([
      '8.0.68',
      '8.0.41',
      '8.0.68',
      '8.0.70',
    ])
    expect(evaluateJsonPath(SAMPLE_RELEASE_DOC, "$..['arch']")).toEqual(['arm64', 'arm32', 'x86_64'])
    expect(evaluateJsonPath({ b: { x: 2 }, a: { x: 1 } }, '$..*')).toEqual([
      { x: 1 },
      { x: 2 },
      1,
      2,
    ])

    const shared = { name: 'dup' }
    expect(evaluateJsonPath({ a: shared, b: shared }, '$..name')).toEqual(['dup', 'dup'])

    const cyclic: Record<string, unknown> = { name: 'root', child: { name: 'leaf' } }
    cyclic.self = cyclic
    expect(evaluateJsonPath(cyclic, '$..name')).toEqual(['root', 'leaf'])
  })

  it('supports safe eval-free filter expressions (equality, relational, existence, boolean ops)', () => {
    expect(
      evaluateJsonPath(
        SAMPLE_RELEASE_DOC,
        "$.platforms.android.variants[?(@.arch=='arm64')].versionName",
      ),
    ).toEqual(['8.0.68'])
    expect(
      evaluateJsonPath(
        SAMPLE_RELEASE_DOC,
        '$.platforms.android.variants[?(@.active)].arch',
      ),
    ).toEqual(['arm64', 'x86_64'])
    expect(
      evaluateJsonPath(
        SAMPLE_RELEASE_DOC,
        '$.platforms.android.variants[?(!@.active)].arch',
      ),
    ).toEqual(['arm32'])
    expect(
      evaluateJsonPath(
        SAMPLE_RELEASE_DOC,
        '$.platforms.android.variants[?(@.sizeMb >= 40 && @.arch != "x86_64")].arch',
      ),
    ).toEqual(['arm64'])
    expect(
      evaluateJsonPath(
        SAMPLE_RELEASE_DOC,
        "$.platforms.android.variants[?(@.arch=='arm32' || @.sizeMb > 44)].arch",
      ),
    ).toEqual(['arm32', 'x86_64'])
    // RFC 9535 style without outer parens + root reference
    expect(
      evaluateJsonPath(
        { threshold: 40, items: [{ n: 30 }, { n: 40 }, { n: 50 }] },
        '$.items[?@.n >= $.threshold].n',
      ),
    ).toEqual([40, 50])
    // Self comparison on scalar array
    expect(evaluateJsonPath({ nums: [1, 5, 2, 8] }, '$.nums[?(@ > 3)]')).toEqual([5, 8])
  })

  it('never leaks Object.prototype properties', () => {
    expect(evaluateJsonPath({ a: 1 }, '$.toString')).toEqual([])
    expect(evaluateJsonPath({ a: 1 }, '$.constructor')).toEqual([])
    expect(evaluateJsonPath({ a: 1 }, '$.__proto__')).toEqual([])
  })
})

describe('extractJsonPathValue & projectByJsonPaths', () => {
  it('returns scalar/undefined for singular paths and arrays for multi-match paths', () => {
    expect(
      extractJsonPathValue(SAMPLE_RELEASE_DOC, 'json:$.platforms.android.variants[0].versionName'),
    ).toBe('8.0.68')
    expect(extractJsonPathValue(SAMPLE_RELEASE_DOC, '$.emptyVal')).toBeNull()
    expect(extractJsonPathValue(SAMPLE_RELEASE_DOC, '$.zeroVal')).toBe(0)
    expect(extractJsonPathValue(SAMPLE_RELEASE_DOC, '$.falseVal')).toBe(false)
    expect(extractJsonPathValue(SAMPLE_RELEASE_DOC, '$.doesNotExist')).toBeUndefined()

    expect(
      extractJsonPathValue(SAMPLE_RELEASE_DOC, '$.platforms.android.variants[*].arch'),
    ).toEqual(['arm64', 'arm32', 'x86_64'])
    expect(
      extractJsonPathValue(SAMPLE_RELEASE_DOC, "$.platforms.android.variants[?(@.arch=='none')]"),
    ).toEqual([])
  })

  it('projects single and multiple paths into a deterministic sorted object, distinguishing null from missing', () => {
    const single = projectByJsonPaths(
      SAMPLE_RELEASE_DOC,
      'json:$.platforms.android.variants[0].versionName',
    )
    expect(single).toEqual({
      '$.platforms.android.variants[0].versionName': '8.0.68',
    })

    const multiA = projectByJsonPaths(SAMPLE_RELEASE_DOC, [
      '$.platforms.ios.versionName',
      'json:$.platforms.android.variants[0].versionName',
      '$.platforms.ios.versionName',
    ])
    const multiB = projectByJsonPaths(SAMPLE_RELEASE_DOC, [
      '$.platforms.android.variants[0].versionName',
      'json:$.platforms.ios.versionName',
    ])
    expect(Object.keys(multiA)).toEqual([
      '$.platforms.android.variants[0].versionName',
      '$.platforms.ios.versionName',
    ])
    expect(multiA).toEqual(multiB)

    // null vs absent singular path remain distinct
    expect(projectByJsonPaths({ a: null }, '$.a')).toEqual({ '$.a': null })
    expect(projectByJsonPaths({}, '$.a')).toEqual({})
    expect(projectByJsonPaths(SAMPLE_RELEASE_DOC, [])).toEqual({})
  })
})
