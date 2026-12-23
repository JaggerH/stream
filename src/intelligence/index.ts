import type Database from 'better-sqlite3'
import {
  attributePrimarySource,
  resolveOfficialDomains,
  type AttributionOptions,
  type AttributionResult,
  type AttributionSignal,
  type ResolveOfficialDomainsOptions,
} from './attribution.ts'
import {
  detectBlindspots,
  type BlindspotAlert,
  type BlindspotEvent,
  type BlindspotOptions,
} from './blindspot.ts'
import {
  evaluateBridging,
  type BridgingEvaluation,
  type BridgingPolicy,
  type BridgingSignal,
} from './bridging.ts'
import { SourceReputationStore } from './reputation.ts'
import { SourceSandboxStore } from './sandbox.ts'
import { bootstrapIntelligenceSchema } from './sqlite-schema.ts'
import {
  clusterSignalsWithLlm,
  runIntelligenceLlmPipeline,
  scoreClustersWithLlm,
  type ClusterableSignal,
  type ClusterSignalsOptions,
  type ClusterSignalsResult,
  type EventCluster,
  type IntelligenceLlmPipelineOptions,
  type IntelligenceLlmPipelineResult,
  type ScoreClustersOptions,
  type ScoreClustersResult,
} from './llm-cluster.ts'

export * from './sqlite-schema.ts'
export * from './attribution.ts'
export * from './bridging.ts'
export * from './blindspot.ts'
export * from './reputation.ts'
export * from './sandbox.ts'
export * from './llm-cluster.ts'

/**
 * Unified Stream M3-A intelligence facade (L2 + L4 + L5).
 *
 * Bundles the SQLite-backed L5 store pair (`reputation`, `sandbox`) and exposes the pure
 * L2/L4 engines (`attributePrimarySource`, `evaluateBridging`, `detectBlindspots`).
 */
export class IntelligenceMiddlewareStore {
  db: Database.Database
  reputation: SourceReputationStore
  sandbox: SourceSandboxStore

  constructor(db: Database.Database) {
    this.db = db
    bootstrapIntelligenceSchema(db)
    this.reputation = new SourceReputationStore(db)
    this.sandbox = new SourceSandboxStore(db)
  }

  attributePrimarySource<T extends AttributionSignal>(
    signals: ReadonlyArray<T>,
    opts?: AttributionOptions,
  ): AttributionResult<T> {
    return attributePrimarySource(signals, opts)
  }

  resolveOfficialDomains(opts?: ResolveOfficialDomainsOptions): string[] {
    return resolveOfficialDomains(opts)
  }

  evaluateBridging(signals: ReadonlyArray<BridgingSignal>, policy?: BridgingPolicy): BridgingEvaluation {
    return evaluateBridging(signals, policy)
  }

  detectBlindspots(events: ReadonlyArray<BlindspotEvent>, options: BlindspotOptions): BlindspotAlert[] {
    return detectBlindspots(events, options)
  }

  clusterSignalsWithLlm<T extends ClusterableSignal>(
    signals: ReadonlyArray<T>,
    options?: ClusterSignalsOptions,
  ): Promise<ClusterSignalsResult<T>> {
    return clusterSignalsWithLlm(signals, options)
  }

  scoreClustersWithLlm<T extends ClusterableSignal>(
    clusters: ReadonlyArray<EventCluster<T>>,
    options?: ScoreClustersOptions,
  ): Promise<ScoreClustersResult<T>> {
    return scoreClustersWithLlm(clusters, options)
  }

  runIntelligenceLlmPipeline<T extends ClusterableSignal>(
    signals: ReadonlyArray<T>,
    options?: IntelligenceLlmPipelineOptions,
  ): Promise<IntelligenceLlmPipelineResult<T>> {
    return runIntelligenceLlmPipeline(signals, options)
  }
}
