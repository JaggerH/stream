import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { HELP } from './cli.ts'

/**
 * 对外两张脸（npm 页面渲染的 `cli/README.md` / `cli/README.zh-CN.md` 与 `stream --help`）守卫：
 * 1. 保留 Headless 中台的完整核验判据（`/api/health`、`any-use`、`stream doctor`、`/api/mcp/v1`、`/api/skills`、`/refresh`、`channel_id`）。
 * 2. 零鬼魂文档残留（禁止出现已退役的 Web UI 打开指引、Chrome 扩展安装指引、`/api/browser-capability`）。
 * 3. `cli/package.json` 声明公开 repository / homepage 与 README 出货清单。
 */
const root = resolve(import.meta.dirname, '../..')
const READMES = ['cli/README.md', 'cli/README.zh-CN.md'] as const
const readmes = READMES.map((rel) => [rel, readFileSync(join(root, rel), 'utf8')] as const)

describe('对外那两张脸（npm README / --help）', () => {
  const JUDGEMENTS: Array<[string, string]> = [
    ['后端与浏览器后端状态', '/api/health'],
    ['登录态采集手脚（any-use）', 'any-use'],
    ['一键环境诊断', 'stream doctor'],
    ['MCP 中台入口', '/api/mcp/v1'],
    ['skill 怎么装进自己的 agent', '/api/skills'],
  ]

  describe.each(readmes)('%s', (_rel, readme) => {
    it.each(JUDGEMENTS)('README 里留着「%s」的判据（%s）', (_why, needle) => {
      expect(readme).toContain(needle)
    })

    it('README 说清了建流要带 channel_id 且包含 /refresh 判据', () => {
      expect(readme).toContain('channel_id')
      expect(readme).toContain('/refresh')
    })

    it('README 不含已退役的 Chrome 扩展 / Web UI / /api/browser-capability 指引', () => {
      expect(readme).not.toContain('/api/browser-capability')
      expect(readme).not.toMatch(/open\s+<http:\/\/127\.0\.0\.1:8900>|打开\s*<http:\/\/127\.0\.0\.1:8900>/i)
      expect(readme).not.toMatch(/Chrome\s*扩展|Chrome\s*extension|browser\s*extension/i)
    })
  })

  it('--help 是自包含的 Headless 中台帮助：核心判据都在且无旧 UI / 扩展残留', () => {
    for (const [, needle] of JUDGEMENTS) expect(HELP).toContain(needle)
    expect(HELP).toMatch(/npmjs\.com\/package\/@streamapp\/stream|npm docs/)
    expect(HELP).not.toContain('/api/browser-capability')
    expect(HELP).not.toMatch(/Chrome\s*扩展|Chrome\s*extension|打开\s*http:\/\/127\.0\.0\.1:8900/i)
  })

  it('cli/package.json 声明公开 repository / homepage，npm 页面能带读者回到文档入口', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'cli/package.json'), 'utf8'))
    expect(pkg.repository).toEqual({ type: 'git', url: 'git+https://github.com/JaggerH/stream.git' })
    expect(pkg.homepage).toBe('https://github.com/JaggerH/stream#readme')
    for (const rel of READMES) expect(pkg.files).toContain(rel.replace('cli/', ''))
  })
})
