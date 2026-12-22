/**
 * Clean-room guard for `src/middleware/**`.
 *
 * The middleware imports public data formats and public API protocols only. No source
 * code from copyleft projects may be copied into this tree, and no copied-file license
 * headers or attribution markers may appear in any module or test here.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const MIDDLEWARE_ROOT = fileURLToPath(new URL('.', import.meta.url))
const SELF = 'clean-room-license.guard.test.ts'

const FORBIDDEN_PATTERNS: Array<{ name: string; re: RegExp }> = [
  {
    name: 'copyleft SPDX / license identifier',
    re: /\b(?:AGPL|LGPL|GPL)(?:-?[23](?:\.\d)?)?\b/i,
  },
  {
    name: 'GNU copyleft license text',
    re: /GNU\s+(?:Affero\s+|Lesser\s+)?General\s+Public\s+License/i,
  },
  {
    name: 'copyleft @license pragma',
    re: /@license\s+(?:AGPL|LGPL|GPL)/i,
  },
  {
    name: 'copied attribution referencing copyleft sources',
    re: /\b(?:copied|adapted|ported|borrowed|vendored)\s+from\b[^\n]{0,160}\b(?:worldmonitor|trendradar|rsshub|freshRSS)\b/i,
  },
  {
    name: 'copyleft project copyright attribution',
    re: /Copyright[^\n]{0,100}\b(?:koala73|sansan0|DIYgod|FreshRSS)\b/i,
  },
  {
    name: 'raw source URL for a copyleft project',
    re: /raw\.githubusercontent\.com\/(?:koala73\/worldmonitor|sansan0\/TrendRadar|DIYgod\/RSSHub|FreshRSS\/FreshRSS)/i,
  },
]

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (name.endsWith('.ts')) out.push(full)
  }
  return out
}

function scanFiles(): string[] {
  return walk(MIDDLEWARE_ROOT)
    .map((full) => relative(MIDDLEWARE_ROOT, full).split('\\').join('/'))
    .filter((rel) => rel !== SELF)
    .sort()
}

function forbiddenHits(text: string): string[] {
  const hits: string[] = []
  for (const { name, re } of FORBIDDEN_PATTERNS) {
    const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)
    let match: RegExpExecArray | null
    while ((match = global.exec(text)) !== null) {
      hits.push(`${name}: ${match[0]}`)
      if (match[0].length === 0) global.lastIndex += 1
    }
  }
  return hits
}

describe('src/middleware clean-room boundary', () => {
  const files = scanFiles()

  it('scans enough middleware files for the guard to have teeth', () => {
    expect(files.length).toBeGreaterThanOrEqual(15)
    expect(files).toEqual(
      expect.arrayContaining([
        'raw-signal.ts',
        'importers/horizon.ts',
        'importers/opml.ts',
        'importers/substack.ts',
        'importers/osint-catalog.ts',
        'diff/catalog-diff.ts',
        'diff/seen-ledger.ts',
        'diff/changedetection-adapter.ts',
      ]),
    )
  })

  it('rejects copyleft headers / copied attribution in every middleware file', () => {
    const violations: Array<{ file: string; hit: string }> = []
    for (const rel of files) {
      const text = readFileSync(join(MIDDLEWARE_ROOT, rel), 'utf8')
      for (const hit of forbiddenHits(text)) violations.push({ file: rel, hit })
    }
    expect(violations).toEqual([])
  })

  it('self-test: synthetic copyleft headers and attribution are detected', () => {
    expect(forbiddenHits('// SPDX-License-Identifier: AGPL-3.0-or-later')).not.toEqual([])
    expect(forbiddenHits('// SPDX-License-Identifier: GPL-3.0-only')).not.toEqual([])
    expect(forbiddenHits('This file is part of the GNU Affero General Public License.')).not.toEqual([])
    expect(forbiddenHits('// copied from koala73/worldmonitor src/sources.ts')).not.toEqual([])
    expect(forbiddenHits('// adapted from TrendRadar crawler logic')).not.toEqual([])
    expect(
      forbiddenHits('https://raw.githubusercontent.com/DIYgod/RSSHub/master/lib/routes/x.ts'),
    ).not.toEqual([])

    // Allowed: clean-room public protocol notes and permissive licenses.
    expect(
      forbiddenHits('/** Apache-2.0 clean interoperability with changedetection.io */'),
    ).toEqual([])
    expect(forbiddenHits('// Clean-room importer for the MIT-licensed Horizon config format.')).toEqual([])
    expect(forbiddenHits('// Consumes the public GDELT DOC 2.0 JSON endpoint.')).toEqual([])
  })
})
