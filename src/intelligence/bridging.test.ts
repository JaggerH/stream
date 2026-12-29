import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BRIDGING_POLICY,
  evaluateBridging,
  resolveBridgingPolicy,
  type BridgingPolicy,
  type BridgingSignal,
  type BridgingStatus,
} from './bridging.ts'
import { detectBlindspots } from './blindspot.ts'

const TWO_CAMPS = ['left', 'right']

function unrated(camp: string, count: number, prefix = camp): BridgingSignal[] {
  return Array.from({ length: count }, (_, i) => ({
    signalId: `${prefix}-${i}`,
    camp,
  }))
}

function rated(camp: string, approvals: boolean[], prefix = camp): BridgingSignal[] {
  return approvals.map((approved, i) => ({
    signalId: `${prefix}-${i}`,
    camp,
    approved,
  }))
}

interface CommunityNotesScenario {
  id: string
  description: string
  signals: BridgingSignal[]
  policy: BridgingPolicy
  expectBridging: boolean
  expectedStatus: BridgingStatus
  expectedMultiplier: number
  expectedEcho: boolean
}

/**
 * Eight Community Notes polarized scenarios replayed against the guarded bridging engine.
 * The three former benchmark false positives (low_sample_brigade, low_sample_cross_camp,
 * mild_both_sides_helpful) must now return multiplier 1.0.
 */
const COMMUNITY_NOTES_SCENARIOS: CommunityNotesScenario[] = [
  {
    id: 'true_cross_camp_consensus',
    description: '2+ opposing camps each with >=2 samples and >=5 total qualify for 1.15x',
    signals: [...unrated('left', 3), ...unrated('right', 3)],
    policy: { declaredCamps: TWO_CAMPS },
    expectBridging: true,
    expectedStatus: 'cross_camp_consensus',
    expectedMultiplier: 1.15,
    expectedEcho: false,
  },
  {
    id: 'true_bridging_pair_consensus',
    description: 'a configured high-value bridging pair both qualify for 1.35x',
    signals: [...unrated('primary_vc', 3), ...unrated('wallstreet_credit', 3)],
    policy: {
      declaredCamps: ['primary_vc', 'wallstreet_credit', 'supply_chain'],
      bridgingPairs: [['primary_vc', 'wallstreet_credit']],
    },
    expectBridging: true,
    expectedStatus: 'bridging_pair_consensus',
    expectedMultiplier: 1.35,
    expectedEcho: false,
  },
  {
    id: 'echo_chamber_single_camp',
    description: 'one qualifying camp surrounded by silence is still an echo chamber',
    signals: unrated('left', 6),
    policy: { declaredCamps: TWO_CAMPS },
    expectBridging: false,
    expectedStatus: 'echo_chamber',
    expectedMultiplier: 0.65,
    expectedEcho: true,
  },
  {
    id: 'low_sample_brigade',
    description: 'former FP: a 4-sample single-camp brigade must not be boosted or penalized',
    signals: unrated('left', 4),
    policy: { declaredCamps: TWO_CAMPS },
    expectBridging: false,
    expectedStatus: 'insufficient_samples',
    expectedMultiplier: 1.0,
    expectedEcho: false,
  },
  {
    id: 'low_sample_cross_camp',
    description: 'former FP: 2+2 cross-camp signals (4 total) fail minTotalSamples=5',
    signals: [...unrated('left', 2), ...unrated('right', 2)],
    policy: { declaredCamps: TWO_CAMPS },
    expectBridging: false,
    expectedStatus: 'insufficient_samples',
    expectedMultiplier: 1.0,
    expectedEcho: false,
  },
  {
    id: 'mild_both_sides_helpful',
    description: 'former FP: 12/20=0.60 approval on both sides is below the 0.65 threshold',
    signals: [...rated('left', [true, true, true, true, true, true, false, false, false, false]), ...rated('right', [true, true, true, true, true, true, false, false, false, false])],
    policy: { declaredCamps: TWO_CAMPS },
    expectBridging: false,
    expectedStatus: 'below_consensus_threshold',
    expectedMultiplier: 1.0,
    expectedEcho: false,
  },
  {
    id: 'noisy_counter_camp_does_not_convert_echo',
    description: 'an opposing camp rated entirely unhelpful fails approval and cannot unlock consensus',
    signals: [...rated('left', [true, true, true, true, true]), ...rated('right', [false, false, false, false, false])],
    policy: { declaredCamps: TWO_CAMPS },
    expectBridging: false,
    expectedStatus: 'echo_chamber',
    expectedMultiplier: 0.65,
    expectedEcho: true,
  },
  {
    id: 'minority_camp_below_min_per_camp_samples',
    description: 'a lone opposing signal (< minPerCampSamples=2) does not count as coverage',
    signals: [...unrated('left', 4), ...unrated('right', 1)],
    policy: { declaredCamps: TWO_CAMPS },
    expectBridging: false,
    expectedStatus: 'echo_chamber',
    expectedMultiplier: 0.65,
    expectedEcho: true,
  },
]

describe('L4 guarded cross-camp bridging', () => {
  it('ships the guarded default policy', () => {
    expect(DEFAULT_BRIDGING_POLICY.declaredCamps).toEqual([])
    expect(DEFAULT_BRIDGING_POLICY.minTotalSamples).toBe(5)
    expect(DEFAULT_BRIDGING_POLICY.minPerCampSamples).toBe(2)
    expect(DEFAULT_BRIDGING_POLICY.minNetApprovalRatio).toBe(0.65)
    expect(DEFAULT_BRIDGING_POLICY.echoPenalty).toBe(0.65)
    expect(DEFAULT_BRIDGING_POLICY.crossCampBoost).toBe(1.15)
    expect(DEFAULT_BRIDGING_POLICY.bridgingPairBoost).toBe(1.35)
  })

  it.each(COMMUNITY_NOTES_SCENARIOS)('replays Community Notes scenario: $id', (scenario) => {
    const result = evaluateBridging(scenario.signals, scenario.policy)
    expect(result.status).toBe(scenario.expectedStatus)
    expect(result.multiplier).toBeCloseTo(scenario.expectedMultiplier, 10)
    expect(result.isEchoChamber).toBe(scenario.expectedEcho)
    expect(result.multiplier > 1).toBe(scenario.expectBridging)
  })

  it('achieves Precision = 1.00 on declared camps across all 8 Community Notes scenarios', () => {
    let truePositives = 0
    let falsePositives = 0
    for (const scenario of COMMUNITY_NOTES_SCENARIOS) {
      const result = evaluateBridging(scenario.signals, scenario.policy)
      const predictedBridging = result.multiplier > 1
      if (predictedBridging && scenario.expectBridging) truePositives += 1
      if (predictedBridging && !scenario.expectBridging) falsePositives += 1
    }
    expect(falsePositives).toBe(0)
    expect(truePositives).toBeGreaterThan(0)
    const precision = truePositives / (truePositives + falsePositives)
    expect(precision).toBe(1)
  })

  describe('Community Notes Arena 5 former false positives', () => {
    it('rejects low_sample_brigade: 4 same-camp signals stay neutral with no echo penalty', () => {
      const result = evaluateBridging(unrated('left', 4), { declaredCamps: TWO_CAMPS })
      expect(result.multiplier).toBe(1.0)
      expect(result.status).toBe('insufficient_samples')
      expect(result.isEchoChamber).toBe(false)
      expect(result.totalSamples).toBe(4)
    })

    it('rejects low_sample_cross_camp: 2+2 signals fail minTotalSamples=5', () => {
      const result = evaluateBridging([...unrated('left', 2), ...unrated('right', 2)], {
        declaredCamps: TWO_CAMPS,
      })
      expect(result.multiplier).toBe(1.0)
      expect(result.status).toBe('insufficient_samples')
      expect(result.isEchoChamber).toBe(false)
    })

    it('rejects mild_both_sides_helpful: 12/20 approval (0.60 < 0.65) yields no bridging boost', () => {
      const approvals = [true, true, true, true, true, true, false, false, false, false]
      const result = evaluateBridging([...rated('left', approvals), ...rated('right', approvals)], {
        declaredCamps: TWO_CAMPS,
      })
      expect(result.multiplier).toBe(1.0)
      expect(result.status).toBe('below_consensus_threshold')
      expect(result.isEchoChamber).toBe(false)
      expect(result.camps.every((camp) => Math.abs(camp.netApprovalRatio - 0.6) < 1e-9)).toBe(true)
    })
  })

  describe('Horizon Arena 2 fix: undeclared pools stay neutral', () => {
    it('returns 1.0 neutral_undeclared instead of applying the 0.65 echo penalty', () => {
      const signals = Array.from({ length: 12 }, (_, i) => ({
        signalId: `horizon-${i}`,
        campTag: i % 2 === 0 ? 'left' : 'right',
      }))
      const result = evaluateBridging(signals)
      expect(result.multiplier).toBe(1.0)
      expect(result.status).toBe('neutral_undeclared')
      expect(result.isEchoChamber).toBe(false)
      expect(result.reason).toBe('no_declared_topology')
      expect(result.declaredCamps).toEqual([])
      expect(result.totalSignals).toBe(12)
    })

    it('stays neutral when only one camp is declared', () => {
      const result = evaluateBridging(unrated('left', 8), { declaredCamps: ['left'] })
      expect(result.status).toBe('neutral_undeclared')
      expect(result.multiplier).toBe(1.0)
      expect(result.isEchoChamber).toBe(false)
      expect(result.reason).toBe('no_declared_topology')
    })
  })

  describe('thresholds, approval ratios and policy overrides', () => {
    it('requires exactly 5 total samples at the boundary', () => {
      const result = evaluateBridging([...unrated('left', 2), ...unrated('right', 3)], {
        declaredCamps: TWO_CAMPS,
      })
      expect(result.totalSamples).toBe(5)
      expect(result.status).toBe('cross_camp_consensus')
      expect(result.multiplier).toBe(1.15)
    })

    it('computes net approval from helpful/notHelpful counts weighted by rater volume', () => {
      const result = evaluateBridging(
        [
          { signalId: 'l1', camp: 'left', helpful: 7, notHelpful: 3 },
          { signalId: 'l2', camp: 'left', helpful: 7, notHelpful: 3 },
          { signalId: 'r1', camp: 'right', helpful: 12, notHelpful: 8 },
          { signalId: 'r2', camp: 'right', helpful: 12, notHelpful: 8 },
          { signalId: 'r3', camp: 'right', helpful: 6, notHelpful: 4 },
        ],
        { declaredCamps: TWO_CAMPS },
      )
      const left = result.camps.find((camp) => camp.camp === 'left')!
      const right = result.camps.find((camp) => camp.camp === 'right')!
      expect(left.netApprovalRatio).toBeCloseTo(0.7, 10)
      expect(right.netApprovalRatio).toBeCloseTo(0.6, 10)
      expect(left.qualified).toBe(true)
      expect(right.qualified).toBe(false)
      expect(result.status).toBe('echo_chamber')
      expect(result.multiplier).toBe(0.65)
    })

    it('maps stance signals to positive/negative/neutral ratios', () => {
      const result = evaluateBridging(
        [
          { signalId: 'l1', camp: 'left', stance: 'support' },
          { signalId: 'l2', camp: 'left', stance: 'support' },
          { signalId: 'r1', camp: 'right', stance: 'support' },
          { signalId: 'r2', camp: 'right', stance: 'oppose' },
          { signalId: 'r3', camp: 'right', stance: 'neutral' },
        ],
        { declaredCamps: TWO_CAMPS },
      )
      const right = result.camps.find((camp) => camp.camp === 'right')!
      expect(right.netApprovalRatio).toBeCloseTo(0.5, 10)
      expect(result.status).toBe('echo_chamber')
    })

    it('ignores signals from unknown camps when counting declared samples', () => {
      const result = evaluateBridging(
        [
          ...unrated('left', 4),
          ...unrated('unknown', 5, 'unknown'),
        ],
        { declaredCamps: TWO_CAMPS },
      )
      expect(result.totalSamples).toBe(4)
      expect(result.status).toBe('insufficient_samples')
      expect(result.multiplier).toBe(1.0)
    })

    it('deduplicates repeated signalIds within a camp', () => {
      const result = evaluateBridging(
        [
          { signalId: 'dup', camp: 'left' },
          { signalId: 'dup', camp: 'left' },
          { signalId: 'dup', camp: 'left' },
          ...unrated('right', 3),
        ],
        { declaredCamps: TWO_CAMPS },
      )
      const left = result.camps.find((camp) => camp.camp === 'left')!
      expect(left.samples).toBe(1)
      expect(left.qualified).toBe(false)
      expect(result.totalSamples).toBe(4)
      expect(result.status).toBe('insufficient_samples')
    })

    it('allows custom thresholds and boost multipliers via policy', () => {
      expect(resolveBridgingPolicy({ declaredCamps: [' a ', 'a', 'b'] }).declaredCamps).toEqual(['a', 'b'])
      const result = evaluateBridging([...unrated('left', 2), ...unrated('right', 1)], {
        declaredCamps: TWO_CAMPS,
        minTotalSamples: 3,
        minPerCampSamples: 1,
        crossCampBoost: 1.2,
        echoPenalty: 0.5,
      })
      expect(result.status).toBe('cross_camp_consensus')
      expect(result.multiplier).toBe(1.2)

      const echo = evaluateBridging(unrated('left', 3), {
        declaredCamps: TWO_CAMPS,
        minTotalSamples: 3,
        echoPenalty: 0.5,
      })
      expect(echo.status).toBe('echo_chamber')
      expect(echo.multiplier).toBe(0.5)
    })

    it('returns below_consensus_threshold when both sides fail approval even with enough samples', () => {
      const low = [true, false, false, false, false]
      const result = evaluateBridging([...rated('left', low), ...rated('right', low)], {
        declaredCamps: TWO_CAMPS,
      })
      expect(result.totalSamples).toBe(10)
      expect(result.qualifiedCamps).toEqual([])
      expect(result.status).toBe('below_consensus_threshold')
      expect(result.multiplier).toBe(1.0)
      expect(result.isEchoChamber).toBe(false)
    })
  })
})

describe('L4 blindspot radar', () => {
  it('flags an event dominated by one camp while an opposing declared camp has zero coverage', () => {
    const alerts = detectBlindspots(
      [
        {
          eventId: 'evt-1',
          title: 'New GPU launch',
          signals: [{ camp: 'left' }, { camp: 'left' }, { camp: 'left' }],
        },
        {
          eventId: 'evt-2',
          title: 'Balanced story',
          signals: [{ camp: 'left' }, { camp: 'left' }, { camp: 'right' }, { camp: 'right' }],
        },
        {
          eventId: 'evt-3',
          title: 'Too small to call',
          signals: [{ camp: 'left' }],
        },
      ],
      { declaredCamps: TWO_CAMPS },
    )
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({
      eventId: 'evt-1',
      eventTitle: 'New GPU launch',
      leadingCamp: 'left',
      leadingCount: 3,
      silentCamps: ['right'],
      signalCount: 3,
      bridgingPair: null,
    })
    expect(alerts[0].campCounts).toEqual({ left: 3, right: 0 })
    expect(alerts[0].suggestedCounterQuery).toContain('New GPU launch')
    expect(alerts[0].suggestedCounterQuery).toContain('right')
    expect(alerts[0].suggestedCounterQuery.toLowerCase()).toContain('counter')
  })

  it('prioritizes the missing side of a configured bridging pair in the counter query', () => {
    const alerts = detectBlindspots(
      [
        {
          eventId: 'evt-pair',
          title: 'AI Capex debate',
          signals: [{ camp: 'primary_vc' }, { camp: 'primary_vc' }, { camp: 'primary_vc' }, { camp: 'supply_chain' }],
        },
      ],
      {
        declaredCamps: ['primary_vc', 'wallstreet_credit', 'supply_chain'],
        bridgingPairs: [['primary_vc', 'wallstreet_credit']],
      },
    )
    expect(alerts).toHaveLength(1)
    expect(alerts[0].leadingCamp).toBe('primary_vc')
    expect(alerts[0].silentCamps).toEqual(['wallstreet_credit'])
    expect(alerts[0].bridgingPair).toEqual(['primary_vc', 'wallstreet_credit'])
    expect(alerts[0].suggestedCounterQuery).toContain('wallstreet_credit')
    expect(alerts[0].campCounts).toEqual({ primary_vc: 3, wallstreet_credit: 0, supply_chain: 1 })
  })

  it('supports pre-aggregated campCounts, string signals and camps arrays', () => {
    const alerts = detectBlindspots(
      [
        { eventId: 'counts', title: 'Counted', campCounts: { left: 4, right: 0 } },
        { eventId: 'strings', title: 'Strings', signals: ['left', 'left'] },
        { eventId: 'camps', title: 'Camps', camps: ['left', 'left'] },
      ],
      { declaredCamps: TWO_CAMPS },
    )
    expect(alerts.map((alert) => alert.eventId)).toEqual(['counts', 'strings', 'camps'])
    expect(alerts[0].signalCount).toBe(4)
    expect(alerts[0].silentCamps).toEqual(['right'])
    expect(alerts[1].leadingCount).toBe(2)
    expect(alerts[2].leadingCount).toBe(2)
  })

  it('returns no alerts without a declared multi-camp topology', () => {
    const events = [{ eventId: 'e', title: 'T', signals: [{ camp: 'left' }, { camp: 'left' }] }]
    expect(detectBlindspots(events, { declaredCamps: [] })).toEqual([])
    expect(detectBlindspots(events, { declaredCamps: ['left'] })).toEqual([])
  })

  it('skips tied leading camps and respects minLeadingCampSamples', () => {
    const tied = detectBlindspots(
      [
        {
          eventId: 'tie',
          title: 'Tie',
          campCounts: { left: 3, right: 3, center: 0 },
        },
      ],
      { declaredCamps: ['left', 'right', 'center'] },
    )
    expect(tied).toEqual([])

    const small = [{ eventId: 's', title: 'Small', signals: [{ camp: 'left' }] }]
    expect(detectBlindspots(small, { declaredCamps: TWO_CAMPS, minLeadingCampSamples: 2 })).toEqual([])
    const alert = detectBlindspots(small, { declaredCamps: TWO_CAMPS, minLeadingCampSamples: 1 })
    expect(alert).toHaveLength(1)
    expect(alert[0].leadingCount).toBe(1)
  })

  it('news_cluster mode boosts >=2 distinct sources across >=2 declared camps while blocking same-source spoofing', () => {
    const policy: BridgingPolicy = {
      mode: 'news_cluster',
      declaredCamps: ['ai_lab', 'wall_street_media', 'skeptical_critic'],
      bridgingPairs: [['ai_lab', 'skeptical_critic']],
    }

    // 2 distinct sources across 2 declared camps -> cross_camp_consensus (1.15x)
    const bridged = evaluateBridging(
      [
        { signalId: 's1', sourceId: 'lab-blog', campTag: 'ai_lab' },
        { signalId: 's2', sourceId: 'market-wire', campTag: 'wall_street_media' },
      ],
      policy,
    )
    expect(bridged.status).toBe('cross_camp_consensus')
    expect(bridged.multiplier).toBe(1.15)

    // 2 distinct sources across configured bridging pair -> bridging_pair_consensus (1.35x)
    const pairBridged = evaluateBridging(
      [
        { signalId: 's1', sourceId: 'lab-blog', campTag: 'ai_lab' },
        { signalId: 's2', sourceId: 'critic-substack', campTag: 'skeptical_critic' },
      ],
      policy,
    )
    expect(pairBridged.status).toBe('bridging_pair_consensus')
    expect(pairBridged.multiplier).toBe(1.35)

    // Anti-FP: single sourceId claiming 2 camps must NOT bridge
    const spoofed = evaluateBridging(
      [
        { signalId: 's1', sourceId: 'same-outlet', campTag: 'ai_lab' },
        { signalId: 's2', sourceId: 'same-outlet', campTag: 'wall_street_media' },
      ],
      policy,
    )
    expect(spoofed.status).toBe('insufficient_samples')
    expect(spoofed.multiplier).toBe(1.0)

    // Generic plugin sourceId (`feed:feed-url`) resolves distinct publishers via primaryDomain/streamId
    const genericPluginDistinctPublishers = evaluateBridging(
      [
        {
          signalId: 'g1',
          sourceId: 'feed:feed-url',
          campTag: 'supply_chain',
          primaryDomain: 'supply.example.com',
        },
        {
          signalId: 'g2',
          sourceId: 'feed:feed-url',
          campTag: 'wall_street_media',
          primaryDomain: 'markets.example.com',
        },
      ],
      {
        mode: 'news_cluster',
        declaredCamps: ['supply_chain', 'wall_street_media'],
      },
    )
    expect(genericPluginDistinctPublishers.status).toBe('cross_camp_consensus')
    expect(genericPluginDistinctPublishers.multiplier).toBe(1.15)
  })
})
