// 握手自报字段里的节点那三格（browser-identity D1）与构建漂移判据。
import { describe, expect, it } from 'vitest'
import {
  cleanNodeId,
  isExtensionBuildStale,
  parseExtHandshake,
  sanitizeHandshake,
  summarizeExtensionHealth,
} from './handshake.ts'

describe('handshake node fields', () => {
  it('nodeId / profileDir / profileName 从升级 URL 的 query 里取', () => {
    const q = new URLSearchParams({ nodeId: 'node_c1ea2200-1111-4222-8333-444455556666', profileDir: 'Profile 1', profileName: '工作' })
    expect(parseExtHandshake(`/api/ext?${q}`)).toEqual({
      nodeId: 'node_c1ea2200-1111-4222-8333-444455556666',
      profileDir: 'Profile 1',
      profileName: '工作',
    })
  })

  it('extBuildCommit 从升级 URL 的 query 里取', () => {
    expect(parseExtHandshake('/api/ext?extVersion=0.2.0&extBuildCommit=489538d')).toEqual({
      extVersion: '0.2.0',
      extBuildCommit: '489538d',
    })
  })

  it('不是扩展生成的那个形状就当没带——它要拼进绑定 id 与文件路径', () => {
    for (const bad of ['../etc', 'node_', 'node_a/b', 'x_node_1', 'node_' + 'a'.repeat(60)]) expect(cleanNodeId(bad)).toBeUndefined()
    expect(parseExtHandshake('/api/ext?nodeId=..%2Fx&profileDir=Default')).toEqual({})
  })

  it('老扩展什么都不带', () => {
    expect(parseExtHandshake('/api/ext')).toEqual({})
  })

  it('能力缓存那一份不收节点字段', () => {
    expect(sanitizeHandshake({ extVersion: '1.0', nodeId: 'node_a' })).toEqual({ extVersion: '1.0' })
  })
})

describe('extension build drift detection', () => {
  it('isExtensionBuildStale 覆盖匹配/不匹配/未知/未连', () => {
    expect(isExtensionBuildStale(false, null, '489538d')).toBe(false)
    expect(isExtensionBuildStale(false, '016abd6', '489538d')).toBe(false)
    expect(isExtensionBuildStale(true, '489538d', '489538d')).toBe(false)
    expect(isExtensionBuildStale(true, '489538D', '489538d3a')).toBe(false)
    expect(isExtensionBuildStale(true, '489538d3a', '489538d')).toBe(false)
    expect(isExtensionBuildStale(true, '016abd6', '489538d')).toBe(true)
    expect(isExtensionBuildStale(true, null, '489538d')).toBe(true)
    expect(isExtensionBuildStale(true, 'unknown', '489538d')).toBe(true)
    expect(isExtensionBuildStale(true, '489538d', undefined)).toBe(false)
    expect(isExtensionBuildStale(true, null, undefined)).toBe(true)
  })

  it('summarizeExtensionHealth 生成 /api/health 所需的 extension 摘要', () => {
    expect(summarizeExtensionHealth(true, { extVersion: '0.2.0', extBuildCommit: '489538d' }, '489538d')).toEqual({
      connected: true,
      version: '0.2.0',
      build_commit: '489538d',
      stale: false,
    })
    expect(summarizeExtensionHealth(false, { extVersion: '0.2.0', extBuildCommit: '016abd6' }, '489538d')).toEqual({
      connected: false,
      version: null,
      build_commit: null,
      stale: false,
    })
  })
})
