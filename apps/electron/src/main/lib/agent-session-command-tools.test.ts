import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import * as os from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentSessionMeta, SDKMessage } from '@proma/shared'

type SessionCommandTools = typeof import('./agent-session-command-tools')

let toolsModule: SessionCommandTools
let tempHome: string
const originalHome = process.env.HOME
const originalPromaDev = process.env.PROMA_DEV

mock.module('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => join(process.env.HOME ?? tempHome, 'Library', 'Application Support'),
  },
  BrowserWindow: class {},
  clipboard: {},
  dialog: {},
  nativeImage: { createFromPath: () => ({}) },
  nativeTheme: {},
  powerMonitor: {},
  powerSaveBlocker: {},
  screen: {},
  shell: {},
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf-8'),
  },
}))

mock.module('node:os', () => ({
  ...os,
  homedir: () => tempHome,
}))

beforeAll(async () => {
  tempHome = mkdtempSync(join(os.tmpdir(), 'proma-session-command-tools-'))
  process.env.HOME = tempHome
  process.env.PROMA_DEV = '0'
  toolsModule = await import('./agent-session-command-tools')
})

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  rmSync(tempHome, { recursive: true, force: true })
})

function makeMeta(id: string, extra: Partial<AgentSessionMeta> = {}): AgentSessionMeta {
  return { id, title: id, createdAt: 1, updatedAt: 1, ...extra }
}

function lookupOf(entries: AgentSessionMeta[]): (id: string) => AgentSessionMeta | undefined {
  const map = new Map(entries.map((entry) => [entry.id, entry]))
  return (id) => map.get(id)
}

describe('会话指挥归属校验', () => {
  test('Given 目标是自己 When 任意写操作 Then 允许（self）', () => {
    const lookup = lookupOf([makeMeta('a')])
    expect(toolsModule.evaluateSessionOwnership('a', 'a', 'send', lookup)).toEqual({ allow: true, rule: 'self' })
    expect(toolsModule.evaluateSessionOwnership('a', 'a', 'archive', lookup)).toEqual({ allow: true, rule: 'self' })
  })

  test('Given 目标是直接下级 When send/fork/archive Then 允许（downstream）', () => {
    const lookup = lookupOf([makeMeta('parent'), makeMeta('child', { parentSessionId: 'parent' })])
    expect(toolsModule.evaluateSessionOwnership('parent', 'child', 'send', lookup).rule).toBe('downstream')
    expect(toolsModule.evaluateSessionOwnership('parent', 'child', 'archive', lookup).allow).toBe(true)
    expect(toolsModule.evaluateSessionOwnership('parent', 'child', 'fork', lookup).allow).toBe(true)
  })

  test('Given 目标是上级 When send Then 允许（upstream）', () => {
    const lookup = lookupOf([makeMeta('parent'), makeMeta('child', { parentSessionId: 'parent' })])
    expect(toolsModule.evaluateSessionOwnership('child', 'parent', 'send', lookup)).toEqual({ allow: true, rule: 'upstream' })
  })

  test('Given 目标是隔代后代 When archive Then 沿祖先链允许（ancestor-chain）', () => {
    const lookup = lookupOf([
      makeMeta('root'),
      makeMeta('mid', { parentSessionId: 'root' }),
      makeMeta('leaf', { parentSessionId: 'mid' }),
    ])
    expect(toolsModule.evaluateSessionOwnership('root', 'leaf', 'archive', lookup)).toEqual({ allow: true, rule: 'ancestor-chain' })
    expect(toolsModule.evaluateSessionOwnership('leaf', 'root', 'send', lookup)).toEqual({ allow: true, rule: 'ancestor-chain' })
  })

  test('Given 同父兄弟 When send Then 允许；fork/archive 拒绝', () => {
    const lookup = lookupOf([
      makeMeta('boss'),
      makeMeta('s1', { parentSessionId: 'boss' }),
      makeMeta('s2', { parentSessionId: 'boss' }),
    ])
    expect(toolsModule.evaluateSessionOwnership('s1', 's2', 'send', lookup)).toEqual({ allow: true, rule: 'sibling-send' })
    expect(toolsModule.evaluateSessionOwnership('s1', 's2', 'fork', lookup)).toEqual({ allow: false, rule: 'E_NO_OWNERSHIP' })
    expect(toolsModule.evaluateSessionOwnership('s1', 's2', 'archive', lookup)).toEqual({ allow: false, rule: 'E_NO_OWNERSHIP' })
  })

  test('Given 两个无血缘关系的会话 When send/fork/archive Then 拒绝（E_NO_OWNERSHIP）', () => {
    const lookup = lookupOf([makeMeta('a'), makeMeta('b')])
    expect(toolsModule.evaluateSessionOwnership('a', 'b', 'send', lookup)).toEqual({ allow: false, rule: 'E_NO_OWNERSHIP' })
    expect(toolsModule.evaluateSessionOwnership('a', 'b', 'fork', lookup)).toEqual({ allow: false, rule: 'E_NO_OWNERSHIP' })
  })

  test('Given 目标或调用方不存在 Then 返回对应错误码', () => {
    const lookup = lookupOf([makeMeta('a')])
    expect(toolsModule.evaluateSessionOwnership('a', 'missing', 'send', lookup).rule).toBe('E_TARGET_NOT_FOUND')
    expect(toolsModule.evaluateSessionOwnership('missing', 'a', 'send', lookup).rule).toBe('E_CALLER_NOT_FOUND')
  })

  test('Given 祖先链成环 When 判断血缘 Then 不无限循环且视为无关系', () => {
    const lookup = lookupOf([
      makeMeta('a', { parentSessionId: 'b' }),
      makeMeta('b', { parentSessionId: 'a' }),
      makeMeta('c'),
    ])
    expect(toolsModule.isAncestorOrDescendant('c', 'a', lookup)).toBe(false)
    expect(toolsModule.isAncestorOrDescendant('a', 'b', lookup)).toBe(true)
  })
})

describe('会话 token 用量读取', () => {
  test('Given 最近一条 result 带 usage/modelUsage When 读取 Then 汇总 input/output/cache 与上下文窗口', () => {
    const messages = [
      { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } },
      {
        type: 'result',
        subtype: 'success',
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cache_read_input_tokens: 3000,
          cache_creation_input_tokens: 500,
        },
        modelUsage: { 'deepseek-v4': { contextWindow: 128000 } },
      },
    ] as unknown as SDKMessage[]

    const summary = toolsModule.readSessionUsage(messages)

    expect(summary.usage).toEqual({ input_tokens: 1000, output_tokens: 200, cache_tokens: 3500, total: 4700 })
    expect(summary.context_window).toBe(128000)
    expect(summary.model).toBe('deepseek-v4')
  })

  test('Given 没有任何 result 消息 When 读取 Then 返回空对象', () => {
    const messages = [{ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }] as unknown as SDKMessage[]
    expect(toolsModule.readSessionUsage(messages)).toEqual({})
  })
})

describe('会话指挥工具定义', () => {
  test('Given 一个 Pi sdk When 构建工具组 Then 暴露 11 个 mcp__session__* 工具', () => {
    const fakeSdk = { defineTool: (definition: unknown) => definition }
    const tools = toolsModule.buildPiSessionCommandTools(fakeSdk as never, { sessionId: 'sess-1' }) as unknown as Array<{ name: string }>
    expect(tools.map((tool) => tool.name)).toEqual([
      'mcp__session__get_my_session_id',
      'mcp__session__list_channels',
      'mcp__session__list_workspaces',
      'mcp__session__list_sessions',
      'mcp__session__get_session_info',
      'mcp__session__get_session_context',
      'mcp__session__list_messages',
      'mcp__session__create_session',
      'mcp__session__fork_session',
      'mcp__session__send_message',
      'mcp__session__archive_session',
    ])
  })

  test('Given get_my_session_id When 执行 Then 返回当前会话 ID', async () => {
    const fakeSdk = { defineTool: (definition: unknown) => definition }
    const tools = toolsModule.buildPiSessionCommandTools(fakeSdk as never, { sessionId: 'sess-1' }) as unknown as Array<{
      name: string
      execute: (toolCallId: string, params: unknown) => Promise<{ details: { session_id: string } }>
    }>
    const me = tools.find((tool) => tool.name === 'mcp__session__get_my_session_id')!
    const result = await me.execute('call-1', {})
    expect(result.details.session_id).toBe('sess-1')
  })
})
