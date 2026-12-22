import { importHorizonConfig } from './horizon.ts'
import { importOpml } from './opml.ts'
import { importSubstackFeed, type ImportSubstackFeedOptions } from './substack.ts'
import { importOsintPresets } from './osint-catalog.ts'
import type { ImportFormat, ImportResult } from '../raw-signal.ts'

export * from '../raw-signal.ts'
export * from './horizon.ts'
export * from './opml.ts'
export * from './substack.ts'
export * from './osint-catalog.ts'

export interface ImportSourcesRequest {
  format: ImportFormat
  /** Raw config/XML/URL for horizon, opml, and substack imports. */
  content?: string | Record<string, unknown>
  /** Optional category filter for `format: "osint"`. */
  categories?: string[]
  /** Options forwarded to the Substack normalizer. */
  substackOptions?: ImportSubstackFeedOptions
}

/** Unified L1 importer entry point across Horizon, OPML, Substack, and OSINT presets. */
export function importSources(request: ImportSourcesRequest): ImportResult {
  if (!request || typeof request !== 'object') {
    throw new Error('importSources requires a request object')
  }
  switch (request.format) {
    case 'horizon': {
      if (request.content === undefined || request.content === '') {
        throw new Error('content is required for horizon imports')
      }
      return importHorizonConfig(request.content)
    }
    case 'opml': {
      if (typeof request.content !== 'string' || !request.content.trim()) {
        throw new Error('content (OPML XML string) is required for opml imports')
      }
      return importOpml(request.content)
    }
    case 'substack': {
      if (typeof request.content !== 'string' || !request.content.trim()) {
        throw new Error('content (publication URL or slug) is required for substack imports')
      }
      return importSubstackFeed(request.content, request.substackOptions)
    }
    case 'osint': {
      return importOsintPresets(request.categories)
    }
    default: {
      const unknownFormat: never = request.format
      throw new Error(`Unsupported import format: ${String(unknownFormat)}`)
    }
  }
}
