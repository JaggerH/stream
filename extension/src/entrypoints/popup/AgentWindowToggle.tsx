import { AppWindow } from 'lucide-react'
import { isAgentWindowEnabled, withAgentWindow, type Config } from '../../lib/config.ts'
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from '@/components/acrylic/item.tsx'
import { Button } from '@/components/acrylic/button.tsx'

export const AGENT_WINDOW_COPY = {
  title: '独立 Agent 窗口',
  offDescription: '关闭时后台标签放进当前窗口的 Stream 标签组，不新建窗口。',
  onDescription: '开启时放到独立非聚焦窗口，隔离主窗顶部调试黄条。',
  onLabel: '开',
  offLabel: '关',
} as const

/**
 * 计算切换「独立 Agent 窗口」后的 config patch。
 * 与 UI 解耦，方便单测直接验证对 `chrome.storage.local` 的读写契约。
 */
export function buildAgentWindowPatch(cfg: Pick<Config, 'background'>, nextEnabled: boolean): Partial<Config> {
  return { background: withAgentWindow(cfg.background, nextEnabled) }
}

/**
 * 浏览器 profile 级后台落点开关：默认关闭（当前窗口 Chrome Tab Group 后台标签），
 * 按需开启后切到独立非聚焦 Agent 窗口。立即写入 `chrome.storage.local`，无需重载扩展。
 */
export function AgentWindowToggle({
  cfg,
  onConfig,
}: {
  cfg: Config
  onConfig: (patch: Partial<Config>) => void | Promise<void>
}) {
  const enabled = isAgentWindowEnabled(cfg)

  return (
    <Item variant="muted" size="sm" className="items-center">
      <ItemContent>
        <ItemTitle className="flex items-center gap-1.5 text-[12px]">
          <AppWindow className="size-3.5 text-muted-foreground" />
          <span>{AGENT_WINDOW_COPY.title}</span>
        </ItemTitle>
        <ItemDescription className="line-clamp-none">
          {enabled ? AGENT_WINDOW_COPY.onDescription : AGENT_WINDOW_COPY.offDescription}
        </ItemDescription>
      </ItemContent>
      <ItemActions>
        <Button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={AGENT_WINDOW_COPY.title}
          size="small"
          variant={enabled ? 'default' : 'neutral'}
          onClick={() => void onConfig(buildAgentWindowPatch(cfg, !enabled))}
        >
          {enabled ? AGENT_WINDOW_COPY.onLabel : AGENT_WINDOW_COPY.offLabel}
        </Button>
      </ItemActions>
    </Item>
  )
}
