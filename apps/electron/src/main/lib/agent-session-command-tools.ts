/**
 * Agent 会话指挥工具（Pi customTools）
 *
 * 让一个 Agent 会话可以看见并指挥其它 Proma Agent 会话：
 * 列出渠道 / 工作区 / 会话，读取会话详情与消息历史，创建或分叉会话，
 * 向会话发送消息并等待回复，归档 / 取消归档会话。
 *
 * 与 collaboration（delegate_agent）互补：collaboration 负责「新建一次性子会话并等结果」，
 * 本工具组负责对已有会话做发现 / 读取 / 续写 / 归档，是跨会话协作的底层能力。
 *
 * 安全边界：
 * - 写操作（send_message / fork_session / archive_session）做 caller ownership 校验：
 *   只允许操作自己、自己的祖先 / 后代（沿 parentSessionId 链）、自己直接创建的下级会话，
 *   以及同父兄弟会话的 send_message；与委派树的血缘边界保持一致，避免任意会话被注入消息或归档。
 * - 委派子会话（triggeredBy === 'delegation'）不注入本工具组，防止递归扩张会话树。
 * - create_session 会把新会话挂到调用方名下（parentSessionId + delegationDepth），
 *   因此调用方可以继续 send_message / archive_session 自己创建的会话。
 * - 所有工具以 JSON 文本返回；失败返回 { ok: false, error: { code, msg } }，不抛异常。
 */

import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { AgentSessionMeta, PromaPermissionMode, SDKMessage } from '@proma/shared'
import { Type } from 'typebox'
import { getChannelById, listChannels } from './channel-manager'
import { getAgentWorkspace, listAgentWorkspaces } from './agent-workspace-manager'
import {
  createAgentSession,
  forkAgentSession,
  getAgentSessionMeta,
  getAgentSessionSDKMessages,
  listAgentSessions,
  updateAgentSessionMeta,
} from './agent-session-manager'
import { runRegisteredHeadlessAgent } from './agent-headless-runner-registry'
import { serializePiToolResultPayload } from './adapters/pi-tool-result-json'

type PiSdk = typeof import('@earendil-works/pi-coding-agent')

/** 委派链最大深度；与 agent-collaboration 的委派边界保持一致（防止无限套娃） */
export const MAX_SESSION_COMMAND_DEPTH = 10

export type SessionCommandAction = 'send' | 'fork' | 'archive'

export interface SessionOwnershipDecision {
  allow: boolean
  rule: string
}

type SessionMetaLookup = (sessionId: string) => AgentSessionMeta | undefined

export interface SessionCommandToolContext {
  sessionId: string
  channelId?: string
  modelId?: string
  workspaceId?: string
  permissionMode?: PromaPermissionMode
  triggeredBy?: 'user' | 'automation' | 'delegation' | 'external'
}

type SessionMetaUpdates = Parameters<typeof updateAgentSessionMeta>[1]

function piJsonResult(payload: unknown): { content: Array<{ type: 'text'; text: string }>; details: unknown } {
  const serialized = serializePiToolResultPayload(payload)
  return {
    content: [{ type: 'text', text: serialized.text }],
    details: serialized.details,
  }
}

function denied(action: SessionCommandAction, targetSessionId: string, decision: SessionOwnershipDecision): Record<string, unknown> {
  return {
    ok: false,
    error: {
      code: decision.rule,
      msg: `${action} denied: caller has no ownership over session ${targetSessionId.slice(0, 8)} (${decision.rule})`,
    },
  }
}

// ===== 归属校验（caller ownership） =====

function chainReaches(from: string, seek: string, lookup: SessionMetaLookup, maxDepth: number): boolean {
  let current: string | undefined = from
  for (let i = 0; i < maxDepth; i += 1) {
    if (!current) return false
    const parent: string | undefined = lookup(current)?.parentSessionId
    if (!parent) return false
    if (parent === seek) return true
    current = parent
  }
  return false
}

/** A、B 之间是否存在祖先 / 后代关系（沿 parentSessionId 链，带环保护与深度上限） */
export function isAncestorOrDescendant(
  sessionIdA: string,
  sessionIdB: string,
  lookup: SessionMetaLookup = getAgentSessionMeta,
  maxDepth = MAX_SESSION_COMMAND_DEPTH,
): boolean {
  return chainReaches(sessionIdA, sessionIdB, lookup, maxDepth) || chainReaches(sessionIdB, sessionIdA, lookup, maxDepth)
}

/**
 * 判断 caller 会话是否有权对 target 会话执行 action。
 * 允许：自己 → 直接下级 → 上级 → 祖先 / 后代链 → 同父兄弟（仅 send）。
 * 其余一律拒绝（E_NO_OWNERSHIP）。
 */
export function evaluateSessionOwnership(
  callerSessionId: string,
  targetSessionId: string,
  action: SessionCommandAction,
  lookup: SessionMetaLookup = getAgentSessionMeta,
): SessionOwnershipDecision {
  if (callerSessionId === targetSessionId) return { allow: true, rule: 'self' }

  const caller = lookup(callerSessionId)
  const target = lookup(targetSessionId)
  if (!target) return { allow: false, rule: 'E_TARGET_NOT_FOUND' }
  if (!caller) return { allow: false, rule: 'E_CALLER_NOT_FOUND' }

  if (target.parentSessionId === callerSessionId) return { allow: true, rule: 'downstream' }
  if (caller.parentSessionId === targetSessionId) return { allow: true, rule: 'upstream' }
  if (isAncestorOrDescendant(callerSessionId, targetSessionId, lookup)) {
    return { allow: true, rule: 'ancestor-chain' }
  }

  // 同父兄弟（同一指挥官拆分出来的会话）只允许 send_message；fork / archive 会越权读取上下文或破坏协作链。
  if (
    action === 'send'
    && caller.parentSessionId
    && target.parentSessionId
    && caller.parentSessionId === target.parentSessionId
  ) {
    return { allow: true, rule: 'sibling-send' }
  }

  return { allow: false, rule: 'E_NO_OWNERSHIP' }
}

// ===== 共享的会话视图构建 =====

function summarizeSession(meta: AgentSessionMeta, workspaceNames: Record<string, string>): Record<string, unknown> {
  return {
    id: meta.id,
    title: meta.title,
    channel_id: meta.channelId ?? null,
    model_id: meta.modelId ?? null,
    workspace_id: meta.workspaceId ?? null,
    workspace_name: meta.workspaceId ? (workspaceNames[meta.workspaceId] ?? null) : null,
    pinned: !!meta.pinned,
    archived: !!meta.archived,
    permission_mode: meta.permissionMode ?? null,
    parent_session_id: meta.parentSessionId ?? null,
    delegation_depth: meta.delegationDepth ?? 0,
    created_at: meta.createdAt,
    updated_at: meta.updatedAt,
  }
}

function extractTextFromSdkMessage(message: SDKMessage): string[] {
  const record = message as unknown as Record<string, unknown>
  if (record.type !== 'assistant') return []
  const outer = record.message as Record<string, unknown> | undefined
  const content = outer?.content
  if (!Array.isArray(content)) return []
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const item = block as Record<string, unknown>
    if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text)
  }
  return parts
}

interface UsageSummary {
  input_tokens: number
  output_tokens: number
  cache_tokens: number
  total: number
}

/** 从会话最近一条 result 消息里读取 token 用量与上下文窗口（读不到返回空对象） */
export function readSessionUsage(messages: SDKMessage[]): { usage?: UsageSummary; context_window?: number; model?: string } {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as unknown as Record<string, unknown> | undefined
    if (!message || message.type !== 'result') continue
    const usageRaw = message.usage as Record<string, unknown> | undefined
    if (!usageRaw) continue
    const input = Number(usageRaw.input_tokens ?? 0)
    const output = Number(usageRaw.output_tokens ?? 0)
    const cache = Number(usageRaw.cache_read_input_tokens ?? 0) + Number(usageRaw.cache_creation_input_tokens ?? 0)
    const usage: UsageSummary = {
      input_tokens: input,
      output_tokens: output,
      cache_tokens: cache,
      total: input + output + cache,
    }
    const modelUsage = message.modelUsage as Record<string, { contextWindow?: number }> | undefined
    const model = modelUsage ? Object.keys(modelUsage)[0] : undefined
    const contextWindow = model && modelUsage ? modelUsage[model]?.contextWindow : undefined
    return {
      usage,
      ...(typeof contextWindow === 'number' ? { context_window: contextWindow } : {}),
      ...(model ? { model } : {}),
    }
  }
  return {}
}

function readReplyText(sessionId: string): string | null {
  try {
    const messages = getAgentSessionSDKMessages(sessionId)
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i]
      if (!message) continue
      if (message.type === 'assistant') {
        const texts = extractTextFromSdkMessage(message)
        if (texts.length > 0) return texts.join('\n')
      }
    }
  } catch {
    /* 读取失败时按「无文本输出」处理 */
  }
  return null
}

// ===== 各工具的实现（独立成函数便于单测） =====

function listChannelsPayload(): Record<string, unknown> {
  const channels = listChannels()
  return {
    channels: channels.map((channel) => ({
      id: channel.id,
      name: channel.name,
      provider: channel.provider,
      enabled: !!channel.enabled,
      agent_models: (channel.models ?? [])
        .filter((model) => model.enabled !== false)
        .map((model) => ({ id: model.id, name: model.name })),
    })),
  }
}

function listWorkspacesPayload(): Record<string, unknown> {
  return {
    workspaces: listAgentWorkspaces().map((workspace) => ({
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      created_at: workspace.createdAt,
      updated_at: workspace.updatedAt,
    })),
  }
}

function listSessionsPayload(args: { include_archived?: boolean; workspace_id?: string; limit?: number }): Record<string, unknown> {
  const workspaceNames: Record<string, string> = {}
  try {
    for (const workspace of listAgentWorkspaces()) workspaceNames[workspace.id] = workspace.name
  } catch {
    /* 名称补全失败不影响列表 */
  }
  let sessions = listAgentSessions().filter((session) => !session.isDraft)
  if (!args.include_archived) sessions = sessions.filter((session) => !session.archived)
  if (args.workspace_id) sessions = sessions.filter((session) => session.workspaceId === args.workspace_id)
  const limit = Math.min(Math.max(args.limit ?? 50, 1), 200)
  const limited = sessions.slice(0, limit)
  return {
    count: limited.length,
    total: sessions.length,
    sessions: limited.map((session) => summarizeSession(session, workspaceNames)),
  }
}

function getSessionInfoPayload(sessionId: string): Record<string, unknown> {
  const meta = getAgentSessionMeta(sessionId)
  if (!meta) return { error: `Session not found: ${sessionId}` }
  const channel = meta.channelId ? getChannelById(meta.channelId) : undefined
  const workspace = meta.workspaceId ? getAgentWorkspace(meta.workspaceId) : undefined
  return {
    id: meta.id,
    title: meta.title,
    channel_id: meta.channelId ?? null,
    model_id: meta.modelId ?? null,
    channel: channel ? { id: channel.id, name: channel.name, provider: channel.provider } : null,
    workspace: workspace ? { id: workspace.id, name: workspace.name, slug: workspace.slug } : null,
    pinned: !!meta.pinned,
    archived: !!meta.archived,
    permission_mode: meta.permissionMode ?? null,
    parent_session_id: meta.parentSessionId ?? null,
    delegation_depth: meta.delegationDepth ?? 0,
    attached_directories: meta.attachedDirectories ?? [],
    attached_files: meta.attachedFiles ?? [],
    created_at: meta.createdAt,
    updated_at: meta.updatedAt,
  }
}

function getSessionContextPayload(sessionId: string): Record<string, unknown> {
  const meta = getAgentSessionMeta(sessionId)
  if (!meta) return { error: `Session not found: ${sessionId}` }
  let messages: SDKMessage[] = []
  try {
    messages = getAgentSessionSDKMessages(sessionId)
  } catch {
    messages = []
  }
  const summary = readSessionUsage(messages)
  if (!summary.usage) {
    return {
      session_id: sessionId,
      title: meta.title,
      model: summary.model ?? meta.modelId ?? null,
      message: 'No usage data yet.',
    }
  }
  return {
    session_id: sessionId,
    title: meta.title,
    model: summary.model ?? meta.modelId ?? null,
    context_window: summary.context_window ?? null,
    usage: summary.usage,
  }
}

function listMessagesPayload(sessionId: string, args: { limit?: number; offset?: number }): Record<string, unknown> {
  if (!getAgentSessionMeta(sessionId)) return { error: `Session not found: ${sessionId}` }
  let messages: SDKMessage[] = []
  try {
    messages = getAgentSessionSDKMessages(sessionId)
  } catch (error) {
    return { error: `Read failed: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (messages.length === 0) return { session_id: sessionId, messages: [], count: 0, total: 0 }

  const offset = Math.max(args.offset ?? 0, 0)
  const limit = Math.min(Math.max(args.limit ?? 50, 1), 200)
  const slice = messages.slice(offset, offset + limit)
  return {
    session_id: sessionId,
    count: slice.length,
    total: messages.length,
    offset,
    messages: slice.map((message, index) => {
      const record = message as unknown as Record<string, unknown>
      const entry: Record<string, unknown> = {
        index: offset + index,
        type: record.type ?? null,
        uuid: record.uuid ?? null,
      }
      if (record.type === 'result') {
        entry.subtype = record.subtype ?? null
        if (record.usage) entry.usage = record.usage
      }
      const texts = extractTextFromSdkMessage(message)
      if (texts.length > 0) {
        const text = texts.join('\n')
        entry.text = text.slice(0, 500)
        entry.text_full_length = text.length
      }
      return entry
    }),
  }
}

function createSessionPayload(ctx: SessionCommandToolContext, args: {
  channel_id: string
  model_id?: string
  title?: string
  workspace_id?: string
}): Record<string, unknown> {
  const channel = getChannelById(args.channel_id)
  if (!channel) {
    return { error: `Channel not found: "${args.channel_id}". Use list_channels to see available channels.` }
  }
  let modelId = args.model_id
  if (!modelId) {
    const first = (channel.models ?? []).find((model) => model.enabled !== false)
    if (first) modelId = first.id
    if (!modelId) return { error: `No enabled models found for channel "${channel.name}".` }
  }
  if (args.workspace_id && !getAgentWorkspace(args.workspace_id)) {
    return { error: `Workspace not found: "${args.workspace_id}". Use list_workspaces to see valid workspace ids.` }
  }

  const caller = getAgentSessionMeta(ctx.sessionId)
  const depth = (caller?.delegationDepth ?? 0) + 1
  if (depth > MAX_SESSION_COMMAND_DEPTH) {
    return { error: `Create denied: delegation depth ${depth} exceeds ${MAX_SESSION_COMMAND_DEPTH}.` }
  }

  try {
    const meta = createAgentSession(args.title, args.channel_id, args.workspace_id, modelId)
    // 新会话挂到调用方名下：调用方可继续 send_message / archive_session，且归属校验可识别。
    updateAgentSessionMeta(meta.id, { parentSessionId: ctx.sessionId, delegationDepth: depth })
    return {
      session: {
        id: meta.id,
        title: meta.title,
        channel_id: meta.channelId ?? null,
        model_id: meta.modelId ?? null,
        workspace_id: meta.workspaceId ?? null,
        parent_session_id: ctx.sessionId,
        created_at: meta.createdAt,
      },
    }
  } catch (error) {
    return { error: `Failed to create session: ${error instanceof Error ? error.message : String(error)}` }
  }
}

async function forkSessionPayload(ctx: SessionCommandToolContext, args: {
  source_session_id: string
  up_to_message_uuid?: string
  title?: string
  new_channel_id?: string
  new_model_id?: string
}): Promise<Record<string, unknown>> {
  const source = getAgentSessionMeta(args.source_session_id)
  if (!source) return { error: `Source session not found: "${args.source_session_id}".` }

  const decision = evaluateSessionOwnership(ctx.sessionId, args.source_session_id, 'fork')
  if (!decision.allow) return denied('fork', args.source_session_id, decision)

  if (!source.sdkSessionId) {
    return { error: 'Cannot fork: this session has no SDK session yet. Send at least one message first.' }
  }

  try {
    const forked = await forkAgentSession(
      args.up_to_message_uuid
        ? { sessionId: args.source_session_id, upToMessageUuid: args.up_to_message_uuid }
        : { sessionId: args.source_session_id },
    )
    const updates: SessionMetaUpdates = {}
    if (args.title) updates.title = args.title
    if (args.new_channel_id) updates.channelId = args.new_channel_id
    if (args.new_model_id) updates.modelId = args.new_model_id
    if (Object.keys(updates).length > 0) updateAgentSessionMeta(forked.id, updates)
    return {
      session: {
        id: forked.id,
        title: args.title ?? forked.title,
        channel_id: args.new_channel_id ?? forked.channelId ?? null,
        model_id: args.new_model_id ?? forked.modelId ?? null,
        workspace_id: forked.workspaceId ?? null,
        source_session_id: args.source_session_id,
        created_at: forked.createdAt,
      },
    }
  } catch (error) {
    return { error: `Fork failed: ${error instanceof Error ? error.message : String(error)}` }
  }
}

function archiveSessionPayload(ctx: SessionCommandToolContext, args: { session_id: string; archived?: boolean }): Record<string, unknown> {
  const meta = getAgentSessionMeta(args.session_id)
  if (!meta) return { error: `Session not found: "${args.session_id}".` }

  const decision = evaluateSessionOwnership(ctx.sessionId, args.session_id, 'archive')
  if (!decision.allow) return denied('archive', args.session_id, decision)

  const archived = args.archived !== false
  updateAgentSessionMeta(args.session_id, { archived })
  return { session_id: args.session_id, title: meta.title, archived }
}

async function sendMessagePayload(ctx: SessionCommandToolContext, args: {
  session_id: string
  message: string
  wait?: boolean
}): Promise<Record<string, unknown>> {
  const meta = getAgentSessionMeta(args.session_id)
  if (!meta) return { error: `Target session not found: "${args.session_id}".` }

  const decision = evaluateSessionOwnership(ctx.sessionId, args.session_id, 'send')
  if (!decision.allow) return denied('send', args.session_id, decision)

  const channelId = meta.channelId ?? ctx.channelId
  if (!channelId) return { error: 'No channel available for this session.' }
  const modelId = meta.modelId ?? ctx.modelId
  const shouldWait = args.wait !== false

  return await new Promise<Record<string, unknown>>((resolve) => {
    let settled = false
    const finish = (payload: Record<string, unknown>): void => {
      if (settled) return
      settled = true
      resolve(payload)
    }

    runRegisteredHeadlessAgent(
      {
        sessionId: args.session_id,
        userMessage: args.message,
        channelId,
        modelId,
        workspaceId: meta.workspaceId,
        permissionModeOverride: meta.permissionMode,
      },
      {
        onError: (error) => {
          if (shouldWait) finish({ session_id: args.session_id, status: 'error', error })
        },
        onComplete: () => {
          if (shouldWait) {
            finish({ session_id: args.session_id, status: 'completed', reply: readReplyText(args.session_id) })
          }
        },
        onTitleUpdated: (title) => {
          try {
            updateAgentSessionMeta(args.session_id, { title })
          } catch {
            /* 标题更新失败不影响消息送达 */
          }
        },
      },
    ).catch((error: unknown) => {
      finish({
        session_id: args.session_id,
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      })
    })

    if (!shouldWait) finish({ session_id: args.session_id, status: 'started' })
  })
}

// ===== Pi Runtime 工具定义 =====

/** 为 Pi runtime 构建「会话指挥」工具组（mcp__session__*）。 */
export function buildPiSessionCommandTools(
  sdk: PiSdk,
  ctx: SessionCommandToolContext,
): ToolDefinition[] {
  return [
    sdk.defineTool({
      name: 'mcp__session__get_my_session_id',
      label: '获取当前会话 ID',
      description: '获取你自己当前的会话 ID（在工具参数里需要引用自己时使用）。',
      parameters: Type.Object({}),
      async execute() {
        return piJsonResult({ session_id: ctx.sessionId })
      },
    }),
    sdk.defineTool({
      name: 'mcp__session__list_channels',
      label: '列出渠道与模型',
      description: '列出已配置的 AI 渠道及其启用的 Agent 模型（id / name / provider）。创建会话前先调用它拿 channel_id / model_id，不要编造。',
      parameters: Type.Object({}),
      async execute() {
        return piJsonResult(listChannelsPayload())
      },
    }),
    sdk.defineTool({
      name: 'mcp__session__list_workspaces',
      label: '列出工作区',
      description: '列出所有项目 / 工作区（id / name / slug）。创建会话或过滤会话时使用。',
      parameters: Type.Object({}),
      async execute() {
        return piJsonResult(listWorkspacesPayload())
      },
    }),
    sdk.defineTool({
      name: 'mcp__session__list_sessions',
      label: '列出会话',
      description: '列出 Agent 会话（标题、渠道、模型、所属工作区、归档状态、父子关系）。可按工作区过滤。',
      parameters: Type.Object({
        include_archived: Type.Optional(Type.Boolean({ description: '是否包含已归档会话（默认 false）' })),
        workspace_id: Type.Optional(Type.String({ description: '按工作区 ID 过滤；省略则返回全部工作区' })),
        limit: Type.Optional(Type.Number({ minimum: 1, maximum: 200, description: '最多返回条数（默认 50，最大 200）' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        return piJsonResult(listSessionsPayload(params as { include_archived?: boolean; workspace_id?: string; limit?: number }))
      },
    }),
    sdk.defineTool({
      name: 'mcp__session__get_session_info',
      label: '查看会话详情',
      description: '查看指定会话的详细信息：渠道 / 模型 / 工作区 / 归档 / 权限模式 / 父子关系 / 创建与更新时间。',
      parameters: Type.Object({
        session_id: Type.String({ description: '要查询的会话 ID' }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { session_id: string }
        return piJsonResult(getSessionInfoPayload(args.session_id))
      },
    }),
    sdk.defineTool({
      name: 'mcp__session__get_session_context',
      label: '查看会话上下文用量',
      description: '查看指定会话最近一轮的 token 用量（输入 / 输出 / 缓存）与上下文窗口大小。',
      parameters: Type.Object({
        session_id: Type.String({ description: '要查看上下文用量的会话 ID' }),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { session_id: string }
        return piJsonResult(getSessionContextPayload(args.session_id))
      },
    }),
    sdk.defineTool({
      name: 'mcp__session__list_messages',
      label: '读取会话消息',
      description: '读取指定会话的消息历史（支持 offset / limit 分页），返回每条消息的 uuid、类型与文本片段。',
      parameters: Type.Object({
        session_id: Type.String({ description: '会话 ID' }),
        limit: Type.Optional(Type.Number({ minimum: 1, maximum: 200, description: '最多返回条数（默认 50，最大 200）' })),
        offset: Type.Optional(Type.Number({ minimum: 0, description: '跳过前 N 条（默认 0）' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        const args = params as { session_id: string; limit?: number; offset?: number }
        return piJsonResult(listMessagesPayload(args.session_id, args))
      },
    }),
    sdk.defineTool({
      name: 'mcp__session__create_session',
      label: '新建会话',
      description: '新建一个 Agent 会话（会成为你的下级会话：parentSessionId=你）。channel_id / model_id / workspace_id 请取自 list_channels / list_workspaces。',
      parameters: Type.Object({
        channel_id: Type.String({ description: '渠道 ID' }),
        model_id: Type.Optional(Type.String({ description: '模型 ID；省略时用渠道首个启用模型' })),
        title: Type.Optional(Type.String({ description: '会话标题' })),
        workspace_id: Type.Optional(Type.String({ description: '所属工作区 ID' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        return piJsonResult(createSessionPayload(ctx, params as {
          channel_id: string
          model_id?: string
          title?: string
          workspace_id?: string
        }))
      },
    }),
    sdk.defineTool({
      name: 'mcp__session__fork_session',
      label: '分叉会话',
      description: 'Fork 一个你拥有权限的会话（可指定截断消息 UUID 或改标题 / 渠道 / 模型）。',
      parameters: Type.Object({
        source_session_id: Type.String({ description: '源会话 ID' }),
        up_to_message_uuid: Type.Optional(Type.String({ description: '在该消息 UUID 处截断 fork（默认复制全部历史）' })),
        title: Type.Optional(Type.String({ description: '新会话标题' })),
        new_channel_id: Type.Optional(Type.String({ description: '新会话渠道 ID' })),
        new_model_id: Type.Optional(Type.String({ description: '新会话模型 ID' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        return piJsonResult(await forkSessionPayload(ctx, params as {
          source_session_id: string
          up_to_message_uuid?: string
          title?: string
          new_channel_id?: string
          new_model_id?: string
        }))
      },
    }),
    sdk.defineTool({
      name: 'mcp__session__send_message',
      label: '向会话发消息',
      description: '向一个你拥有权限的会话发送消息并默认等待其完成（wait=true），返回 reply；wait=false 时立即返回 started。',
      parameters: Type.Object({
        session_id: Type.String({ description: '目标会话 ID' }),
        message: Type.String({ description: '要发送的消息内容（作为用户消息进入目标会话）' }),
        wait: Type.Optional(Type.Boolean({ description: '是否等待目标会话完成（默认 true）' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        return piJsonResult(await sendMessagePayload(ctx, params as {
          session_id: string
          message: string
          wait?: boolean
        }))
      },
    }),
    sdk.defineTool({
      name: 'mcp__session__archive_session',
      label: '归档会话',
      description: '归档（archived 默认 true）或取消归档（archived=false）一个你拥有权限的会话。归档只改元数据，不删除会话与消息。',
      parameters: Type.Object({
        session_id: Type.String({ description: '会话 ID' }),
        archived: Type.Optional(Type.Boolean({ description: 'true 归档（默认）/ false 取消归档' })),
      }),
      async execute(_toolCallId: string, params: unknown) {
        return piJsonResult(archiveSessionPayload(ctx, params as { session_id: string; archived?: boolean }))
      },
    }),
  ]
}
