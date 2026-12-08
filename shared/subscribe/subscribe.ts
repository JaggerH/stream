import { candidateKey, splitSourceId } from './memberKey.ts'
import type { Candidate, ChannelSummary, StreamCreateBody, SubscribeTransport } from './types.ts'

/** 参数值的规范文本：null/undefined → 空串，字符串去首尾空白。用于 id 哈希与存量流比对。 */
function paramText(v: unknown): string {
  return v == null ? '' : typeof v === 'string' ? v.trim() : String(v)
}

/** 参数表的规范序列化——键排序、值取全文（不截断）。同一组参数无论键序都必须得到同一串。 */
function canonicalParams(params: Record<string, unknown>): string {
  return Object.keys(params ?? {})
    .sort()
    .map((k) => `${k}=${paramText((params ?? {})[k])}`)
    .join('&')
}

/**
 * 确定性短哈希（cyrb53，53 位，base36）。**不能用 node:crypto**：这个模块会被打进 Web
 * bundle（`@subscribe/*`，见 app/vite.config.ts），`node:crypto` 在浏览器里不存在。纯算术
 * 实现跨进程、跨浏览器逐字符一致，53 位的碰撞概率对「一台实例里几百条流」可以忽略。
 */
function shortHash(s: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36).padStart(11, '0').slice(-11)
}

/**
 * Deterministic Stream id from the candidate.
 *
 * 后缀必须能区分**同一个源被订阅多次**（同一个视频站的两个 UP 主 uid、两个歌单）。旧实现拿
 * 参数值末尾 6 位当后缀：`https://stratechery.com/feed/` 与另外 13 个 `.../feed/` 源全部
 * 撞成 `feed-url-omfeed`（`?format=rss` → `matrss`，`feed.xml` → `eedxml`），后订阅的源直接
 * 覆写先订阅的流——44 个精选源实测丢了 15 个。可读后缀天生无法保证唯一。
 *
 * 现在：有参数就用**完整规范参数表**的确定性短哈希做后缀（`feed-url-<11 位 base36>`），
 * 同一 URL 重复订阅逐字符命中同一个 id；不同 URL 得到互不相同的 id。无参数时 slug 自身
 * 就是唯一身份，不再拼任何尾巴（`douyin-collection-x` 那类多余后缀造出过第二个主人）。
 */
function streamIdFor(candidate: Candidate): string {
  const slug = slugOf(candidate.sourceId)
  const params = candidate.params ?? {}
  if (Object.keys(params).length === 0) return slug
  return `${slug}-${shortHash(canonicalParams(params))}`
}

/** 一条已存在的流里，一个成员的可比形状——两种存量写法都要认：调度器里刚建的流是
 *  `source_id`，从库里读回来的是 `plugin_id + source_template_id`（见 store/compat.ts）。 */
export interface ExistingStream {
  id: string
  description?: string
  vault_subdir?: string
  cadence_seconds?: number
  harvest?: { backfillLimit?: number; incrementalLimit?: number }
  label_auto?: boolean
  sources?: ReadonlyArray<{
    plugin_id?: string
    source_template_id?: string
    source_id?: string
    params?: Record<string, unknown>
  }>
}

function memberSource(m: NonNullable<ExistingStream['sources']>[number]): { pluginId: string; templateId: string } {
  if (m.plugin_id != null && m.source_template_id != null) {
    return { pluginId: m.plugin_id, templateId: m.source_template_id }
  }
  return splitSourceId(m.source_id ?? '')
}

/**
 * 升级兼容：id 规则变了，但用户**已经订过的流**不能因此变成第二条。按「同一源 + 同一份参数」
 * 找既有流，找到就复用它的 id（而不是让新的哈希 id 再建一条重复流）。
 *
 * 源的比较容忍 plugin 前缀差异：`feed-url`（裸 manifest id，解析成 plugin `custom`）与库里
 * 读回来的 `plugin=feed / source=feed-url` 是同一条源。参数按规范串逐字比较。
 */
export function findExistingStream<T extends ExistingStream>(
  streams: ReadonlyArray<T>,
  candidate: Candidate,
): T | undefined {
  const want = { ...splitSourceId(candidate.sourceId), params: canonicalParams(candidate.params) }
  for (const stream of streams) {
    // 只认**单成员**流：subscribe_source 建的是一条单源流，而复用它意味着调用方会拿这份单成员
    // 成员表 upsert 那条流——多成员流会因此丢成员。往多成员流里加源是 append-stream 的事。
    if ((stream.sources?.length ?? 0) !== 1) continue
    for (const m of stream.sources ?? []) {
      const got = memberSource(m)
      if (got.templateId !== want.templateId) continue
      const samePlugin = got.pluginId === want.pluginId || got.pluginId === 'custom' || want.pluginId === 'custom'
      if (samePlugin && canonicalParams(m.params ?? {}) === want.params) return stream
    }
  }
  return undefined
}

/**
 * 一个 sourceId → 这条流 id 里那截可读的名字。**24 字符的预算只留给源自己的名字**，
 * 不给命名空间前缀。
 *
 * 为什么必须先剥前缀：全名是 `<npm 包名>/<局部名>`，前缀能吃掉整个预算——
 * `@streamapp/builtin/article-defuddle` 与 `@streamapp/builtin/article-readability`
 * 截断到 24 字符后是**同一个** slug，无参数时两者就铸出同一个 stream id，
 * 第二次订阅 409 撞上第一条流。那是静默的归属错误，不是崩溃。
 *
 * 怎么剥而不误伤 catalog：**含 `:` 的是 catalog id**（`rsshub:<ns>/search/:keyword`），
 * 走老路——剥掉 `plugin:` 前缀、其余整段做 slug；不含 `:` 的是全名或裸名，取最后一段
 * （局部名不含 `/`，见 registry/source-id.ts）。两族分得干净，而且裸名与旧的
 * `plugin:裸名` 两种形态铸出的 id 与命名空间化之前逐字符相同——存量流的 id 一个都没变。
 */
function slugOf(sourceId: string): string {
  const name = sourceId.includes(':')
    ? splitSourceId(sourceId).templateId
    : sourceId.slice(sourceId.lastIndexOf('/') + 1)
  return name.replace(/[^\w-]+/g, '-').slice(0, 24) || 'src'
}

/** T1 harvest policy applied to every freshly-subscribed Stream: pull the deep backfill on the
 *  first harvest (dedup-count 0), then a shallow incremental page each tick after. Without this,
 *  a new Stream has no policy → scheduler injects no `limit` → RSSHub's default page (~50) becomes
 *  the backfill depth. Users tune it in StreamSettingSheet「更多设置」. */
export const DEFAULT_HARVEST = { backfillLimit: 1000, incrementalLimit: 50 } as const

export function buildStreamCreate(candidate: Candidate): StreamCreateBody {
  const { pluginId, templateId } = splitSourceId(candidate.sourceId)
  const slug = slugOf(candidate.sourceId)
  return {
    id: streamIdFor(candidate),
    label: candidate.title || `${pluginId}:${templateId}`, // placeholder; overwritten on first harvest
    strategy: 'fanout',
    cadence_seconds: 1800,
    members: [{ plugin: pluginId, source: templateId, params: candidate.params }],
    options: { vault_subdir: slug, labelAuto: true, harvest: { ...DEFAULT_HARVEST } },
  }
}

/** Subscribe a candidate to a channel by composing existing endpoints.
 *  - No-op (created:false) when the candidate's memberKey is already reachable from THIS channel.
 *  - When the same member already exists on ANOTHER channel, its Stream is SHARED: attach the
 *    existing streamId to this channel (created:false) instead of creating a duplicate. The
 *    Stream id is deterministic from the candidate, so a blind create would 409; this also makes
 *    the shared-Stream state (which unsubscribe's 0-ref GC is built around) actually reachable.
 *  - Otherwise create a fresh single-member Stream **already bound to the channel** (created:true).
 *  `allChannels` defaults to just this channel (single-channel callers keep working). */
export async function subscribe(
  t: SubscribeTransport, candidate: Candidate, channel: ChannelSummary, allChannels: ChannelSummary[] = [channel],
): Promise<{ streamId: string; created: boolean }> {
  const key = candidateKey(candidate.sourceId, candidate.params)
  const here = channel.members.find((m) => m.key === key)
  if (here) return { streamId: here.streamId, created: false }
  const elsewhere = allChannels.flatMap((c) => c.members).find((m) => m.key === key)
  if (elsewhere) {
    if (!channel.streamIds.includes(elsewhere.streamId)) {
      await t.setChannelStreams(channel.id, [...channel.streamIds, elsewhere.streamId])
    }
    return { streamId: elsewhere.streamId, created: false }
  }
  // 建流 + 绑频道是**一次**请求：拆成两步的话，第一步那一刻这条流不属于任何频道，后端据此
  // 判它为采集流并当场抓一次（归 research 这类 live present 频道的流因此仍会落一次库）。
  const { id } = await t.createStream({ ...buildStreamCreate(candidate), channel_id: channel.id })
  return { streamId: id, created: true }
}

/** Unsubscribe = remove the Stream ref from the current channel; if no other channel still
 *  references it, delete the Stream (GC). Mirrors ChannelsPage.confirmStreamDelete. */
export async function unsubscribe(
  t: SubscribeTransport, candidate: Candidate, channel: ChannelSummary, allChannels: ChannelSummary[],
): Promise<{ removed: boolean; deleted: boolean }> {
  const key = candidateKey(candidate.sourceId, candidate.params)
  const hit = channel.members.find((m) => m.key === key)
  if (!hit) return { removed: false, deleted: false }
  const nextIds = channel.streamIds.filter((id) => id !== hit.streamId)
  await t.setChannelStreams(channel.id, nextIds)
  const orphan = !allChannels.some(
    (c) => c.id !== channel.id && c.streamIds.includes(hit.streamId),
  )
  if (orphan) await t.deleteStream(hit.streamId)
  return { removed: true, deleted: orphan }
}
