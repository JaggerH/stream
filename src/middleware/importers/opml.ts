import { DOMParser } from 'linkedom'
import {
  importResultSchema,
  type ImportedSourceSpec,
  type ImportResult,
} from '../raw-signal.ts'
import { isSafeHttpUrl, shortHash, slugify } from '../internal.ts'

/**
 * Clean-room OPML 1.0 / 2.0 importer.
 *
 * Nested `<outline>` elements without `xmlUrl` are treated as folder categories and
 * propagated as `tags` onto descendant feeds. XML entities are decoded by the XML parser.
 * Outlines without `xmlUrl` that contain no children are reported in `skipped`.
 */

interface XmlAttributeLike {
  name: string
  value: string
}

interface XmlElementLike {
  tagName?: string
  attributes?: ArrayLike<XmlAttributeLike>
  children?: ArrayLike<XmlElementLike>
  textContent?: string | undefined
}

interface XmlDocumentLike {
  documentElement?: XmlElementLike | undefined,
  querySelector?: (selector: string) => XmlElementLike | undefined,
}

function isOutline(node: XmlElementLike): boolean {
  const tag = (node.tagName ?? '').toLowerCase()
  return tag === 'outline' || tag.endsWith(':outline')
}

function attributesOf(node: XmlElementLike): Record<string, string> {
  const out: Record<string, string> = {}
  const attrs = node.attributes
  if (!attrs) return out
  for (let i = 0; i < attrs.length; i += 1) {
    const attr = attrs[i]
    if (!attr || typeof attr.name !== 'string') continue
    out[attr.name.toLowerCase()] = typeof attr.value === 'string' ? attr.value : String(attr.value ?? '')
  }
  return out
}

function cleanText(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function hostFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '') || url
  } catch {
    return url
  }
}

function toTagList(value: string | undefined): string[] {
  if (!value) return []
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
}

export function importOpml(xml: string): ImportResult {
  if (typeof xml !== 'string') throw new Error('Invalid OPML: expected XML string')
  if (!xml.trim()) throw new Error('Invalid OPML: empty input')

  let doc: XmlDocumentLike
  try {
    doc = new DOMParser().parseFromString(xml, 'text/xml') as unknown as XmlDocumentLike
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`Invalid OPML XML: ${msg}`)
  }

  const documentElement = doc.documentElement
  if (!documentElement || (documentElement.tagName ?? '').toLowerCase() !== 'opml') {
    throw new Error('Invalid OPML: missing <opml> root element')
  }

  const body = doc.querySelector?.('body') ?? documentElement
  const sources: ImportedSourceSpec[] = []
  const warnings: string[] = []
  const skipped: ImportResult['skipped'] = []
  const seenFeedUrls = new Set<string>()

  const visit = (outline: XmlElementLike, folderTags: string[]): void => {
    const attrs = attributesOf(outline)
    const label = cleanText(attrs.text) || cleanText(attrs.title)
    const xmlUrl = cleanText(attrs.xmlurl)
    const htmlUrl = cleanText(attrs.htmlurl)
    const categoryTags = [
      ...toTagList(attrs.category),
      ...toTagList(attrs.categories),
      ...toTagList(attrs.tags),
    ]
    const children: XmlElementLike[] = []
    if (outline.children) {
      for (let i = 0; i < outline.children.length; i += 1) {
        const child = outline.children[i]
        if (child && isOutline(child)) children.push(child)
      }
    }

    if (xmlUrl) {
      if (!isSafeHttpUrl(xmlUrl)) {
        skipped.push({
          label: label || xmlUrl,
          reason: 'unsupported or unsafe feed URL',
        })
      } else if (seenFeedUrls.has(xmlUrl)) {
        skipped.push({ label: label || xmlUrl, reason: 'duplicate feed URL' })
      } else {
        seenFeedUrls.add(xmlUrl)
        const tags = [...new Set([...folderTags, ...categoryTags])]
        const name = label || hostFromUrl(xmlUrl)
        const meta: Record<string, unknown> = {
          origin: 'opml',
          ...(htmlUrl ? { htmlUrl } : {}),
          ...(attrs.type ? { type: attrs.type } : {}),
          ...(label ? { opmlTitle: label } : {}),
          ...(folderTags.length > 0 ? { folders: [...folderTags] } : {}),
        }
        const spec: ImportedSourceSpec = {
          sourceId: `opml:${slugify(name)}:${shortHash(xmlUrl, 8)}`,
          name,
          adapter: 'rss',
          url: xmlUrl,
          kind: 'rss',
          ...(tags.length > 0 ? { tags } : {}),
          ...(htmlUrl ? { meta } : {}),
        }
        // Always attach meta only when it carries more than the origin marker? Keep origin
        // for provenance even without htmlUrl.
        spec.meta = meta
        sources.push(spec)
      }
    } else if (children.length === 0) {
      skipped.push({
        label: label || '(untitled outline)',
        reason: 'missing xmlUrl',
      })
    }

    if (children.length > 0) {
      const childFolderTags =
        label && !xmlUrl ? [...folderTags, label] : label ? [...folderTags, label] : folderTags
      for (const child of children) visit(child, childFolderTags)
    }
  }

  const topLevel: XmlElementLike[] = []
  if (body.children) {
    for (let i = 0; i < body.children.length; i += 1) {
      const child = body.children[i]
      if (child && isOutline(child)) topLevel.push(child)
    }
  }
  for (const outline of topLevel) visit(outline, [])

  if (topLevel.length === 0) {
    warnings.push('OPML contains no <outline> elements')
  }

  return importResultSchema.parse({
    format: 'opml',
    sources,
    warnings,
    skipped,
  })
}
