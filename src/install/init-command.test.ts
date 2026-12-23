import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadConfig } from '../config-env.ts'
import {
  INIT_PRESETS,
  buildStarterPack,
  generateHeadlessConfigYaml,
  runInitCommand,
  type InitPreset,
} from './init-command.ts'

describe('stream init', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stream-init-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('creates clean headless config.yaml, 0600 64-hex api-token, and prints MCP snippets', () => {
    const out: string[] = []
    const res = runInitCommand(
      { kind: 'init', dir, force: false },
      { stdout: (l) => out.push(l), env: {} },
    )

    expect(res.exitCode).toBe(0)
    expect(res.configStatus).toBe('created')
    expect(res.tokenStatus).toBe('created')
    expect(res.starterPackPath).toBeUndefined()
    expect(res.token).toMatch(/^[0-9a-f]{64}$/)

    const cfgText = readFileSync(res.configPath, 'utf8')
    expect(cfgText).toContain('vault_enabled: false')
    expect(cfgText).not.toMatch(/obsidian|vault_root|nas-music|chrome extension|settings page/i)

    const tokenText = readFileSync(res.tokenPath, 'utf8').trim()
    expect(tokenText).toBe(res.token)
    if (process.platform !== 'win32') {
      expect(statSync(res.tokenPath).mode & 0o777).toBe(0o600)
    }

    const printed = out.join('\n')
    expect(printed).toContain(`export STREAM_API_TOKEN="${res.token}"`)
    expect(printed).toContain('http://127.0.0.1:8900/api/mcp/v1')
    expect(printed).toContain('claude mcp add')
    expect(printed).toContain('[mcp_servers.stream]')
    expect(printed).toContain('.cursor/mcp.json')
    expect(printed).toContain('stream doctor')
  })

  it.each<[InitPreset, string]>([
    ['ai-investing', 'ai_investing_signal'],
    ['osint-core', 'osint_event'],
    ['security-bounty', 'bounty_program'],
  ])('preset %s writes starter-pack.json with schema %s and starter sources', (preset, expectedSchemaId) => {
    const res = runInitCommand(
      { kind: 'init', dir, preset, force: false },
      { stdout: () => {}, env: {} },
    )

    expect(res.exitCode).toBe(0)
    expect(res.starterPackPath).toBe(join(dir, 'starter-pack.json'))
    expect(res.starterPackStatus).toBe('created')
    expect(existsSync(res.starterPackPath!)).toBe(true)

    const pack = JSON.parse(readFileSync(res.starterPackPath!, 'utf8')) as ReturnType<typeof buildStarterPack>
    expect(pack.preset).toBe(preset)
    expect(pack.schemas.map((s) => s.schemaId)).toContain(expectedSchemaId)
    expect(pack.sources.length).toBeGreaterThanOrEqual(3)
    for (const s of pack.schemas) {
      expect(s.primaryKey).toBeTruthy()
      expect(s.jsonSchema).toBeTruthy()
    }
  })

  it('keeps existing config/token/starter-pack without --force, and overwrites with --force', () => {
    const first = runInitCommand(
      { kind: 'init', dir, preset: 'ai-investing', force: false },
      { stdout: () => {}, env: {}, randomHex32: () => 'a'.repeat(64) },
    )
    writeFileSync(first.configPath, 'vault_enabled: false\n# custom edit\n', 'utf8')

    const kept = runInitCommand(
      { kind: 'init', dir, preset: 'osint-core', force: false },
      { stdout: () => {}, env: {}, randomHex32: () => 'b'.repeat(64) },
    )
    expect(kept.configStatus).toBe('kept')
    expect(kept.tokenStatus).toBe('reused')
    expect(kept.starterPackStatus).toBe('kept')
    expect(kept.token).toBe('a'.repeat(64))
    expect(readFileSync(kept.configPath, 'utf8')).toContain('# custom edit')

    const overwritten = runInitCommand(
      { kind: 'init', dir, preset: 'osint-core', force: true },
      { stdout: () => {}, env: {}, randomHex32: () => 'b'.repeat(64) },
    )
    expect(overwritten.configStatus).toBe('overwritten')
    expect(overwritten.tokenStatus).toBe('overwritten')
    expect(overwritten.starterPackStatus).toBe('overwritten')
    expect(overwritten.token).toBe('b'.repeat(64))
    expect(JSON.parse(readFileSync(overwritten.starterPackPath!, 'utf8')).preset).toBe('osint-core')
  })

  it('generated config.yaml and repo config.example.yaml load cleanly via loadConfig with zero warnings', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const genPath = join(dir, 'config.yaml')
    writeFileSync(genPath, generateHeadlessConfigYaml(), 'utf8')
    const genCfg = loadConfig(genPath)
    expect(genCfg.vault_enabled).toBe(false)

    const rootExample = resolve(import.meta.dirname, '../..', 'config.example.yaml')
    const exampleText = readFileSync(rootExample, 'utf8')
    expect(exampleText).not.toMatch(/obsidian|vault_root|nas-music|chrome extension|settings page/i)
    const exampleCfg = loadConfig(rootExample)
    expect(exampleCfg.vault_enabled).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it('exposes exactly the three documented starter presets', () => {
    expect([...INIT_PRESETS]).toEqual(['ai-investing', 'osint-core', 'security-bounty'])
  })
})
