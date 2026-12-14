/**
 * 扩展握手时自报字段（版本 / 浏览器 / 平台）的解析与清洗。
 *
 * 住在共享库而不是 `src/browser/capability-store.ts`：中继在 WS upgrade 的那一刻就要解析它，
 * 而中继必须能被独立进程（未来的 DSH 插件）import——把它留在 capability-store 里，中继就得
 * 背上那个文件的 fs 读写与 harvest-browser 类型。这里是叶子：零 import。
 *
 * `cleanField` / `MAX_FIELD_LEN` 原本是 capability-store 的模块私有件，随这一家一起搬过来并
 * 导出——capability-store 自己还有第二处用到 cleanField（解析 lastSeenAt），它从这里 import
 * 回去，保持单一定义。
 */

/**
 * 扩展握手时**自报**的三个字段（后端永远猜不到扩展自己的版本号）。
 * **老版本扩展一个都不带，这是正常情况不是异常**：缺失 → 该字段保持原样，绝不清空、不报错、
 * 更不能因此判成"扩展有问题"。
 */
export interface ExtHandshake {
  extVersion?: string
  /** 扩展构建时写入的 7 位 git commit（或 'unknown'）。老扩展不带。 */
  extBuildCommit?: string
  browser?: string
  platform?: string
  /**
   * 这个扩展实例的节点 id（browser-identity D1）：扩展首次运行生成、存在所在 profile 自己的
   * `chrome.storage.local` 里，所以它就是 profile 的稳定标识。老扩展不带 → 本机落兼容槽 `local`。
   */
  nodeId?: string
  /** profile 目录名 / 显示名：认领（计划 2）之后扩展才有，有就带上。 */
  profileDir?: string
  profileName?: string
}

/** 已连扩展自报的版本与构建提交；未连或老扩展未报时为 null。 */
export interface ExtensionInfo {
  extVersion: string | null
  extBuildCommit: string | null
}

/** `/api/health` 的 `extension` 漂移摘要。 */
export interface ExtensionHealthSummary {
  connected: boolean
  version: string | null
  build_commit: string | null
  stale: boolean
}

/**
 * 判定当前已连扩展是否相对后端构建过期：
 * - 未连接 → false（掉线不是构建漂移）
 * - 已连接但未报 build_commit 或为 'unknown'（老扩展 / 无法识别构建） → true
 * - 后端与扩展 commit 都已知时，小写短 SHA 互不前缀匹配 → true
 */
export function isExtensionBuildStale(
  connected: boolean,
  buildCommit: string | null | undefined,
  serverCommit: string | null | undefined,
): boolean {
  if (!connected) return false
  const ext = typeof buildCommit === 'string' ? buildCommit.trim().toLowerCase() : ''
  if (!ext || ext === 'unknown') return true
  const srv = typeof serverCommit === 'string' ? serverCommit.trim().toLowerCase() : ''
  if (!srv || srv === 'unknown') return false
  return !ext.startsWith(srv) && !srv.startsWith(ext)
}

export function summarizeExtensionHealth(
  connected: boolean,
  info: ExtensionInfo,
  serverCommit?: string | null,
): ExtensionHealthSummary {
  const version = connected ? (info.extVersion ?? null) : null
  const buildCommit = connected ? (info.extBuildCommit ?? null) : null
  return {
    connected,
    version,
    build_commit: buildCommit,
    stale: isExtensionBuildStale(connected, buildCommit, serverCommit),
  }
}

export function formatStaleExtensionWarning(
  info: ExtensionInfo,
  serverCommit?: string | null,
): string {
  const extVer = info.extVersion ?? 'unknown'
  const extSha = info.extBuildCommit ?? 'unknown'
  const srvSha = serverCommit ?? 'unknown'
  return (
    `[ext-relay] WARNING: connected extension is stale (extVersion=${extVer}, extBuildCommit=${extSha}, serverCommit=${srvSha})` +
    ' — rebuild with `pnpm --dir extension build`, materialize via `POST /api/extension/materialize`, and reload the extension in chrome://extensions'
  )
}

/**
 * 节点 id 会拼进绑定 id（`local:<nodeId>`）和快照路径（`cookies/<设备>/<nodeId>.json`），
 * 所以只收扩展生成的那个形状；别的一律当「没带」——退回兼容槽，不报错。
 */
const NODE_ID = /^node_[A-Za-z0-9-]{1,59}$/

export function cleanNodeId(v: unknown): string | undefined {
  return typeof v === 'string' && NODE_ID.test(v) ? v : undefined
}

/** 自报字段的长度上限：这些值原样进日志和 UI，扩展侧写飞了不该把缓存文件撑爆。 */
export const MAX_FIELD_LEN = 64

/** 非字符串 / 空白 / 超长 一律按"没给"处理，返回 undefined（调用方据此保持原值不动）。 */
export function cleanField(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim()
  if (!s) return undefined
  return s.slice(0, MAX_FIELD_LEN)
}

/** 把任意来源（URL query / JSON）的自报字段收成干净的 ExtHandshake。缺就是缺，不造值。 */
export function sanitizeHandshake(raw: unknown): ExtHandshake {
  const src = (raw ?? {}) as Record<string, unknown>
  const out: ExtHandshake = {}
  const extVersion = cleanField(src.extVersion)
  const browser = cleanField(src.browser)
  const platform = cleanField(src.platform)
  if (extVersion) out.extVersion = extVersion
  if (browser) out.browser = browser
  if (platform) out.platform = platform
  return out
}

/** 节点那三格。和上面分开：能力缓存（`markSeen`）只认版本 / 浏览器 / 平台，节点不进那份文件。 */
export function sanitizeNodeFields(raw: unknown): Pick<ExtHandshake, 'nodeId' | 'profileDir' | 'profileName'> {
  const src = (raw ?? {}) as Record<string, unknown>
  const nodeId = cleanNodeId(src.nodeId)
  if (!nodeId) return {} // 没有节点就谈不上它的 profile
  const profileDir = cleanField(src.profileDir)
  const profileName = cleanField(src.profileName)
  return { nodeId, ...(profileDir ? { profileDir } : {}), ...(profileName ? { profileName } : {}) }
}

/**
 * 从扩展 WS 升级请求的 URL 里取自报字段：`/api/ext?extVersion=…&browser=…&platform=…&nodeId=…`。
 *
 * 为什么走 query 而不是握手后的第一条消息：写入点必须**只有一处**（`ExtRelay.connect()`），
 * query 在 connect 那一刻就已经在手上了。token 仍然走 subprotocol（那个是 secret，不能进 URL 和
 * 访问日志）；这三个字段不是 secret。老版本扩展不带 query → 返回空对象，一切照常。
 */
export function parseExtHandshake(url: string | undefined): ExtHandshake {
  if (!url) return {}
  let params: URLSearchParams
  try {
    params = new URL(url, 'http://localhost').searchParams
  } catch {
    return {}
  }
  const get = (k: string) => params.get(k) ?? undefined
  const extBuildCommit = cleanField(get('extBuildCommit'))
  return {
    ...sanitizeHandshake({ extVersion: get('extVersion'), browser: get('browser'), platform: get('platform') }),
    ...(extBuildCommit ? { extBuildCommit } : {}),
    ...sanitizeNodeFields({ nodeId: get('nodeId'), profileDir: get('profileDir'), profileName: get('profileName') }),
  }
}
