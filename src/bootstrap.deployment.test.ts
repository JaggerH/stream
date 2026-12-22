// deploymentFromEnv：环境变量 → AppConfig.deployment 的唯一翻译处。新键（任务 5 收进来的那批）
// 在这里钉住：缺省值、精确开关、透传。
import { describe, expect, it } from 'vitest'
import { deploymentFromEnv } from './bootstrap.ts'

const env = (over: Record<string, string> = {}) => over as NodeJS.ProcessEnv

describe('deploymentFromEnv（收编后的全量键）', () => {
  it('缺省：开关全开、地址类缺省缺', () => {
    const d = deploymentFromEnv(env())
    expect(d.scheduler).toBe(true)
    expect(d.recipe_update_check).toBe(true)
    expect(d.desktop_see_trace).toBeUndefined()
    expect(d.desktop_status).toBe(true)
    expect(d.recipe_probe).toBe(true)
    expect(d.plugin_network).toBe('none')
    expect(d.mineru_url).toBeUndefined()
    expect(d.npm_registry).toBeUndefined()
    expect(d.docker_host).toBeUndefined()
    expect(d.rsshub_pkg).toBeUndefined()
  })

  it('开关与地址逐键翻译', () => {
    const d = deploymentFromEnv(env({
      STREAM_NO_SCHEDULER: '1',
      STREAM_RECIPE_UPDATE_CHECK: '0',
      STREAM_DESKTOP_SEE_TRACE: '1',
      STREAM_DESKTOP_STATUS: '0',
      RECIPE_PROBE: '0',
      STREAM_PLUGIN_NETWORK: 'compose',
      MINERU_URL: 'https://mineru.example/',
      STREAM_NPM_REGISTRY: 'https://mirror.example',
      DOCKER_HOST: 'unix:///run/docker.sock',
      RSSHUB_PKG: '/x/rsshub/lib/pkg.ts',
    }))
    expect(d.scheduler).toBe(false)
    expect(d.recipe_update_check).toBe(false)
    expect(d.desktop_see_trace).toBe(true)
    expect(d.desktop_status).toBe(false)
    expect(d.recipe_probe).toBe(false)
    expect(d.plugin_network).toBe('compose')
    expect(d.mineru_url).toBe('https://mineru.example/')
    expect(d.npm_registry).toBe('https://mirror.example')
    expect(d.docker_host).toBe('unix:///run/docker.sock')
    expect(d.rsshub_pkg).toBe('/x/rsshub/lib/pkg.ts')
  })

  it('浏览器后端 env 键：STREAM_BROWSER_BACKEND 与 STREAM_OMNI_USE_*', () => {
    const d = deploymentFromEnv(env({
      STREAM_BROWSER_BACKEND: 'omni-use',
      STREAM_OMNI_USE_RELAY_URL: 'http://cortana:8766',
      STREAM_OMNI_USE_RELAY_TOKEN: 'tok',
      STREAM_OMNI_USE_RELAY_HOST: 'cortana',
      STREAM_OMNI_USE_BROWSER: 'edge',
    }))
    expect(d.browser_backend).toBe('omni-use')
    expect(d.omni_use_relay_url).toBe('http://cortana:8766')
    expect(d.omni_use_relay_token).toBe('tok')
    expect(d.omni_use_relay_host).toBe('cortana')
    expect(d.omni_use_browser).toBe('edge')
    // 缺省时不带这些键（默认 backend 由 resolveOmniUseLauncherOptions 选 omni-use）
    expect(deploymentFromEnv(env()).browser_backend).toBeUndefined()
    expect(deploymentFromEnv(env()).omni_use_relay_url).toBeUndefined()

    // 无前缀 OMNI_USE_* 别名同样映射。
    const alias = deploymentFromEnv(env({
      OMNI_USE_RELAY_URL: 'http://omni:8766',
      OMNI_USE_TOKEN: 'otok',
      OMNI_USE_RELAY_HOST: 'omni',
      OMNI_USE_BROWSER: 'edge',
    }))
    expect(alias.omni_use_relay_url).toBe('http://omni:8766')
    expect(alias.omni_use_relay_token).toBe('otok')
    expect(alias.omni_use_relay_host).toBe('omni')
    expect(alias.omni_use_browser).toBe('edge')
  })
})
