import { createHash, randomUUID } from 'node:crypto'
import { Acp, officialModels } from './acp.js'

function text(value) {
  return typeof value === 'string' ? value : JSON.stringify(value) ?? ''
}

function resultText(output) {
  const value = output?.value ?? output
  if (output?.type !== 'content' || !Array.isArray(value)) return text(value)
  return value.map(part => part.type === 'text' ? part.text : `[${part.type}]`).join('\n')
}

function parts(message) {
  return typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content
}

// ACP history injection pairs a tool result with the last tool call. Pair by ID first,
// since OpenCode can return parallel calls in a different order.
export function prepare(prompt) {
  const history = []
  const blocks = []
  const calls = new Map()
  const last = prompt.findLastIndex(m => m.role !== 'user' && m.role !== 'system')
  for (const [i, m] of prompt.entries()) {
    if (m.role === 'system') continue
    for (const p of parts(m)) {
      if (p.type === 'tool-call') calls.set(p.toolCallId, p)
      if (p.type === 'tool-result') {
        const call = calls.get(p.toolCallId)
        if (call) history.push({ role: 'tool_call', name: 'DelegateTool',
          arguments: { toolId: call.toolName, input: call.input } })
        history.push({ role: 'tool_result', tool_call_name: 'DelegateTool', output: resultText(p.output) })
      }
      if (p.type === 'text' && p.text) {
        if (i <= last) history.push({ role: m.role, content: p.text })
        // Keep literal user text from being consumed as a CLI slash/shell command.
        else blocks.push({ type: 'text', text: /^\s*[!/]/.test(p.text) ? `User message:\n${p.text}` : p.text })
      }
      if (p.type === 'file' && i > last) {
        if (!p.mediaType?.startsWith('image/') || p.data instanceof URL) {
          throw new Error('WorkBuddy 仅接受内嵌图片及文本，请先将附件转换为文本。')
        }
        const data = typeof p.data === 'string' ? p.data.replace(/^data:[^,]*,/, '') : Buffer.from(p.data).toString('base64')
        blocks.push({ type: 'image', mimeType: p.mediaType, data })
      }
    }
  }
  if (last >= 0 && !prompt.slice(last + 1).some(m => m.role === 'user')) {
    blocks.push({ type: 'text', text: 'Continue the last request using the recorded tool results. Do not repeat completed actions.' })
  }
  if (!blocks.length) throw new Error('WorkBuddy 收到空消息')
  return { history, blocks }
}

export function contextFor(options) {
  const choice = options.toolChoice
  const available = new Map()
  for (const t of options.tools ?? []) {
    if (t.type !== 'function' || choice?.type === 'none') continue
    if (choice?.type === 'tool' && t.name !== choice.toolName) continue
    available.set(t.name, { name: t.name, description: t.description ?? '', inputSchema: t.inputSchema })
  }
  const tools = [...available.values()]
  const instructions = new Set(options.prompt.filter(m => m.role === 'system').map(m => m.content).filter(Boolean))
  if (tools.length) instructions.add('Use DelegateTool for OpenCode tools. Pass the exact registered toolId and an input object. Never print tool calls as text.')
  const system = [...instructions].join('\n\n')
  return { system, tools, key: createHash('sha256').update(JSON.stringify([system, tools])).digest('hex') }
}

function usage(u = {}) {
  return {
    inputTokens: { total: u.inputTokens, noCache: undefined, cacheRead: u.cachedReadTokens, cacheWrite: u.cachedWriteTokens },
    outputTokens: { total: u.outputTokens, text: undefined, reasoning: u.thoughtTokens }
  }
}

// Each SDK stream ends at a tool boundary. The ACP prompt stays alive until
// OpenCode supplies the matching tool result, stops the session, or times out.
class Turn {
  waiting = new Map()
  queue = []
  constructor(owner, modelId, effort, options, context) {
    this.owner = owner
    this.modelId = modelId
    this.effort = effort
    this.tools = context.tools
    this.contextKey = context.key
    this.affinity = options.headers?.['x-session-affinity']
    this.client = owner.createClient(this.tools.length > 0, context.system)
    owner.turns.add(this)
  }

  async run(options) {
    const { client, tools, modelId, effort } = this
    const { history, blocks } = prepare(options.prompt)
    const caps = await client.initialize()
    if (tools.length && !caps.delegateToolsSupport) throw new Error('当前腾讯 CLI 不支持工具委托')
    const session = await client.newSession()
    const { sessionId } = session
    const model = officialModels(session).find(m => m.modelId === modelId)
    if (!model) throw new Error(`WorkBuddy 当前账号未提供 ${modelId}，请刷新模型列表。`)
    if (blocks.some(b => b.type === 'image') && !model._meta?.supportsImages) {
      throw new Error(`${modelId} 不支持图片输入`)
    }
    const selected = await client.request('session/set_model', { sessionId, modelId })
    if (selected?.modelId && selected.modelId !== modelId) throw new Error('WorkBuddy 模型切换失败')
    if (effort) await client.request('session/set_config_option', { sessionId, configId: 'thought_level', value: effort })
    if (tools.length) {
      await client.request('_codebuddy.ai/delegateToolsChanged', {
        sessionId, changeType: 'added', providerId: 'opencode',
        tools: tools.map(t => ({ id: t.name, name: t.name, description: t.description ?? '',
          inputSchema: t.inputSchema, provider: 'opencode' }))
      })
      client.delegateNames = new Set(tools.map(t => t.name))
    }
    if (history.length) await client.request('session/inject_history', { sessionId, messages: history })
    client.onNotify = (method, params) => {
      if (method !== 'session/update' || params.sessionId !== sessionId) return
      const u = params.update
      if (u?.content?.type !== 'text' || !u.content.text) return
      if (u.sessionUpdate === 'agent_message_chunk') this.delta('text', u.content.text)
      if (u.sessionUpdate === 'agent_thought_chunk') this.delta('reasoning', u.content.text)
    }
    client.onTool = (params, reply) => {
      if ((params.sessionId && params.sessionId !== sessionId) || !tools.some(t => t.name === params.toolId)) {
        reply({ status: 'error', error: { message: 'Unknown OpenCode tool' } })
        return
      }
      const toolCallId = `wb_${randomUUID()}`
      this.waiting.set(toolCallId, reply)
      this.queue.push({ type: 'tool-call', toolCallId, toolName: params.toolId, input: text(params.input ?? {}) })
      if (this.controller) this.flushTools()
    }
    const result = await client.request('session/prompt', { sessionId, prompt: blocks }, 60 * 60 * 1000)
    const reason = { end_turn: 'stop', max_tokens: 'length', refusal: 'content-filter', max_turn_requests: 'length' }[result.stopReason]
    if (!reason) throw new Error(`WorkBuddy 会话结束：${result.stopReason}`)
    this.finish(reason, result.usage)
    this.close()
  }

  endPart() {
    if (!this.part) return
    this.controller.enqueue({ type: `${this.part}-end`, id: this.partId })
    this.part = undefined
  }

  delta(type, delta) {
    if (!this.controller) return
    if (type !== this.part) {
      this.endPart()
      this.part = type
      this.partId = randomUUID()
      this.controller.enqueue({ type: `${type}-start`, id: this.partId })
    }
    this.controller.enqueue({ type: `${type}-delta`, id: this.partId, delta })
  }

  flushTools() {
    this.endPart()
    for (const call of this.queue.splice(0)) {
      const id = call.toolCallId
      this.controller.enqueue({ type: 'tool-input-start', id, toolName: call.toolName })
      this.controller.enqueue({ type: 'tool-input-delta', id, delta: call.input })
      this.controller.enqueue({ type: 'tool-input-end', id })
      this.controller.enqueue(call)
    }
    this.finish('tool-calls')
    this.timer = setTimeout(() => this.close(), 45 * 60 * 1000)
    this.timer.unref?.()
  }

  finish(reason, tokens) {
    if (!this.controller) return
    this.endPart()
    this.controller.enqueue({ type: 'finish', finishReason: { unified: reason, raw: reason }, usage: usage(tokens) })
    this.controller.close()
    this.controller = undefined
    this.detach()
  }

  close(error = new Error('WorkBuddy 请求已停止')) {
    clearTimeout(this.timer)
    this.detach?.()
    if (this.controller) {
      this.controller.error(error)
      this.controller = undefined
    }
    this.waiting.clear()
    this.owner.turns.delete(this)
    this.client.close()
  }

  open(options, results) {
    const signal = options.abortSignal
    const stop = () => this.close(signal?.reason)
    return new ReadableStream({
      start: controller => {
        this.controller = controller
        controller.enqueue({ type: 'stream-start', warnings: [] })
        if (signal?.aborted) return stop()
        this.detach = () => signal?.removeEventListener('abort', stop)
        signal?.addEventListener('abort', stop, { once: true })
        if (!results) {
          this.run(options).catch(error => this.close(error))
          return
        }
        clearTimeout(this.timer)
        for (const { toolCallId, output } of results) {
          const reply = this.waiting.get(toolCallId)
          if (!reply) continue
          this.waiting.delete(toolCallId)
          const failed = output?.type?.startsWith('error') || output?.type === 'execution-denied'
          const content = resultText(output)
          reply(failed ? { status: 'error', error: { message: content } } : { status: 'success', output: content })
        }
        if (this.queue.length) this.flushTools()
      },
      cancel: stop
    })
  }
}

export class WorkBuddy {
  turns = new Set()
  constructor(createClient = (tools, system) => new Acp(tools, system)) {
    this.createClient = createClient
  }

  interrupt(id) {
    for (const turn of this.turns) if (!id || turn.affinity === id) turn.close()
  }

  languageModel(modelId, effort) {
    const doStream = async options => {
      const context = contextFor(options)
      const affinity = options.headers?.['x-session-affinity']
      const lastUser = options.prompt.findLastIndex(m => m.role === 'user')
      const results = options.prompt.slice(lastUser + 1).filter(m => m.role === 'tool')
        .flatMap(parts).filter(p => p.type === 'tool-result')
      for (const turn of this.turns) {
        if (turn.affinity !== affinity || !turn.waiting.size) continue
        const matching = results.some(r => turn.waiting.has(r.toolCallId))
        if (matching && turn.modelId === modelId && turn.effort === effort &&
            turn.contextKey === context.key && options.headers?.['x-session-reset'] !== 'true') {
          return { stream: turn.open(options, results) }
        }
        if (matching || (affinity && context.tools.length)) turn.close()
      }
      const turn = new Turn(this, modelId, effort, options, context)
      return { stream: turn.open(options) }
    }
    return {
      specificationVersion: 'v3', provider: 'workbuddy', modelId, supportedUrls: {}, doStream,
      async doGenerate(options) {
        const { stream } = await doStream(options)
        const content = []
        let finish
        for await (const part of stream) {
          if (part.type === 'text-start' || part.type === 'reasoning-start') content.push({ type: part.type.split('-')[0], text: '' })
          if (part.type === 'text-delta' || part.type === 'reasoning-delta') content.at(-1).text += part.delta
          if (part.type === 'tool-call') content.push(part)
          if (part.type === 'finish') finish = part
        }
        return { content, finishReason: finish.finishReason, usage: finish.usage, warnings: [] }
      }
    }
  }
}
