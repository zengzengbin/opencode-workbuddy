import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { runtime } from './runtime.js'

const cli = fileURLToPath(new URL('./node_modules/@tencent-ai/codebuddy-code/bin/codebuddy', import.meta.url))
const node = process.platform === 'win32' ? join(process.env.ProgramFiles, 'nodejs', 'node.exe') : 'node'
export const authError = 'WorkBuddy CLI 未登录或登录已失效。请在 OpenCode 的 /connect 中连接 WorkBuddy。'

export function officialModels(session) {
  return (session.models?.availableModels ?? []).filter(m =>
    /^[a-z0-9][a-z0-9._-]*$/i.test(m.modelId) && !/^custom(?:-|$)/i.test(m.modelId)
  )
}

export class Acp {
  seq = 0
  pending = new Map()
  closed = false
  constructor(tools = false, system = '') {
    const { cwd, env, args, dispose } = runtime(tools, system)
    this.cwd = cwd
    try {
      this.child = spawn(node, [cli, ...args], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    } catch (error) {
      dispose()
      throw error
    }
    this.child.once('close', () => {
      try { dispose() } catch { console.warn('[WorkBuddy] 临时目录清理失败', cwd) }
    })
    this.child.on('error', () => this.close(new Error('无法启动 WorkBuddy Code，请检查 Node.js 和 CLI 安装。')))
    this.child.on('exit', code => this.close(new Error(`WorkBuddy Code 进程退出 (${code})`)))
    this.child.stdin.on('error', () => this.close())
    const lines = createInterface({ input: this.child.stdout })
    lines.on('line', line => {
      let message
      try { message = JSON.parse(line) } catch { return }
      if (message?.jsonrpc !== '2.0' || this.closed) return
      try { this.receive(message) } catch (error) { this.close(error) }
    })
  }

  send(message) {
    if (!this.closed) this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }

  request(method, params, timeout = 30000) {
    if (this.closed) return Promise.reject(new Error('WorkBuddy Code 已关闭'))
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(new Error(`WorkBuddy ${method} 超时`)), timeout)
      this.pending.set(id, { resolve, reject, timer })
      this.send({ id, method, params })
    })
  }

  receive({ method, params, id, error, result }) {
    if (!method) {
      const item = this.pending.get(id)
      if (!item) return
      clearTimeout(item.timer)
      this.pending.delete(id)
      if (!error) return item.resolve(result)
      const message = error.code === -32000 ? authError :
        `WorkBuddy ACP (${error.code}): ${String(error.message).split('\n')[0].slice(0, 300)}`
      return item.reject(Object.assign(new Error(message), { code: error.code }))
    }
    if (id == null) return this.onNotify?.(method, params)
    if (method === '_codebuddy.ai/delegateTool' && this.onTool) {
      return this.onTool(params, output => this.send({ id, result: output }))
    }
    if (method === 'session/request_permission') {
      const call = params?.toolCall
      const meta = call?._meta
      // Permit one handoff only. Native tools, policy prompts and persistent
      // grants must not inherit the OpenCode tool bridge's transport approval.
      const transport = this.sessionId && params?.sessionId === this.sessionId &&
        meta?.['codebuddy.ai/toolName'] === 'DelegateTool' && Object.keys(meta).length === 1 &&
        this.delegateNames?.has(call.rawInput?.toolId)
      const once = transport && params.options?.find(o => o.kind === 'allow_once')
      const outcome = once?.optionId ? { outcome: 'selected', optionId: once.optionId } : { outcome: 'cancelled' }
      return this.send({ id, result: { outcome } })
    }
    this.send({ id, error: { code: -32601, message: 'Unsupported client method' } })
  }

  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'opencode-workbuddy', version: '0.2.0' }
    })
    if (result.protocolVersion !== 1) throw new Error('WorkBuddy ACP 版本不兼容')
    return result.agentCapabilities
  }

  async newSession() {
    const result = await this.request('session/new', { cwd: this.cwd, mcpServers: [] })
    this.sessionId = result.sessionId
    return result
  }

  close(error = new Error('WorkBuddy ACP 连接已结束')) {
    if (this.closed) return
    this.closed = true
    for (const item of this.pending.values()) {
      clearTimeout(item.timer)
      item.reject(error)
    }
    this.pending.clear()
    this.child.stdin.end()
    this.child.kill()
  }
}

export async function discover(client, login = false) {
  await client.initialize()
  let session
  try {
    session = await client.newSession()
  } catch (error) {
    if (!login || error.code !== -32000) throw error
    // authenticate forces a logout on an authenticated connection. Only use it after auth_required.
    await client.request('authenticate', { methodId: 'internal' }, 240000)
    session = await client.newSession()
  }
  const models = officialModels(session)
  if (!models.length) throw new Error('腾讯 CLI 未返回可用的官方模型')
  return models
}
