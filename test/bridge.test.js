import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Acp, discover, officialModels } from '../acp.js'
import { WorkBuddy, prepare } from '../model.js'
import { accountEnvironment, runtime } from '../runtime.js'
import plugin, { catalog } from '../server.js'

const model = { modelId: 'hy4.1-flash', name: 'Hy4.1 flash', _meta: {
  supportsImages: true, supportsReasoning: true, defaultContextWindow: 300000,
  maxInputTokens: 960000, effortOptions: [{ value: 'high' }], credits: 'x0.00 credits'
} }
const session = { sessionId: 'acp', models: { availableModels: [
  model, { modelId: 'custom-local:workbuddy/step-5' }, { modelId: 'other/model' }
] } }
const tools = [{ type: 'function', name: 'sample', inputSchema: { type: 'object' } }]
const user = { role: 'user', content: [{ type: 'text', text: 'test' }] }
const options = { prompt: [user], tools, headers: { 'x-session-affinity': 'a' } }
const result = (id, value) => ({ role: 'tool', content: [
  { type: 'tool-result', toolCallId: id, toolName: 'sample', output: { type: 'text', value } }
] })

function fixture(handler) {
  const clients = []
  const sdk = new WorkBuddy((hasTools, system) => {
    const finished = Promise.withResolvers()
    const client = {
      calls: [], finished, hasTools, system,
      initialize: async () => ({ delegateToolsSupport: true }),
      newSession: async () => session,
      request: async (method, params) => {
        client.calls.push({ method, params })
        if (method !== 'session/prompt') return {}
        handler(client)
        return finished.promise
      },
      chunk: (text, sessionUpdate = 'agent_message_chunk') => client.onNotify('session/update',
        { sessionId: 'acp', update: { sessionUpdate, content: { type: 'text', text } } }),
      close: () => { client.closed = true; finished.reject(new Error('closed')) }
    }
    finished.promise.catch(() => {})
    clients.push(client)
    return client
  })
  return { sdk, clients, lm: sdk.languageModel(model.modelId, 'high') }
}

test('only official models, context budget, effort and credit label', () => {
  const models = officialModels(session)
  assert.deepEqual(models, [model])
  const data = {}
  catalog({ update: () => {}, models: { update: (id, name, edit) => edit(data) } }, models)
  assert.equal(data.limit.context, 300000)
  assert.deepEqual(data.variants[0], { id: 'high', settings: { effort: 'high' } })
  assert.match(data.name, /x0\.00/)
  assert.ok(data.capabilities.input.includes('image'))
})

test('discovery never reauthenticates when already logged in or over quota', async () => {
  const client = { initialize: async () => {}, newSession: async () => session }
  assert.deepEqual(await discover(client, true), [model])
  client.newSession = async () => { throw Object.assign(new Error('429'), { code: -32003 }) }
  await assert.rejects(discover(client, true), /429/)
})

test('permission, filesystem and unknown RPC requests are denied', () => {
  const replies = []
  const receive = Acp.prototype.receive.bind({ send: msg => replies.push(msg) })
  receive({ id: 1, method: 'session/request_permission' })
  receive({ id: 2, method: 'fs/write_text_file' })
  assert.equal(replies[0].result.outcome.outcome, 'cancelled')
  assert.equal(replies[1].error.code, -32601)
})

test('only one handoff to a registered delegate in the active session is allowed', () => {
  const replies = []
  const receive = Acp.prototype.receive.bind({
    sessionId: 'session', delegateNames: new Set(['sample']), send: msg => replies.push(msg)
  })
  const once = { kind: 'allow_once', optionId: 'once' }
  const always = { kind: 'allow_always', optionId: 'forever' }
  function ask(name, toolId, extra = {}, sessionId = 'session', choices = [always, once]) {
    receive({ id: 1, method: 'session/request_permission', params: {
      sessionId, options: choices, toolCall: {
        _meta: { 'codebuddy.ai/toolName': name, ...extra }, rawInput: { toolId }
      }
    } })
    return replies.pop().result.outcome
  }
  assert.deepEqual(ask('DelegateTool', 'sample'), { outcome: 'selected', optionId: 'once' })
  for (const args of [['Bash', 'sample'], ['DelegateTool', 'other'], ['DelegateTool', 'sample', {}, 'foreign'],
    ['DelegateTool', 'sample', { 'codebuddy.ai/runtimeSecurity': true }], ['DelegateTool', 'sample', {}, 'session', [always]]]) {
    assert.equal(ask(...args).outcome, 'cancelled')
  }
})

test('tool round trip reuses one prompt; streaming and reasoning stay separate', async () => {
  const { sdk, clients, lm } = fixture(c => {
    c.chunk('thinking', 'agent_thought_chunk')
    c.onTool({ toolId: 'unknown' }, r => assert.equal(r.status, 'error'))
    c.onTool({ toolId: 'sample', input: { n: 7 } }, r => {
      assert.equal(r.status, 'success')
      c.chunk(r.output)
      c.finished.resolve({ stopReason: 'end_turn', usage: { outputTokens: 3 } })
    })
  })
  const first = await lm.doGenerate(options)
  assert.equal(first.finishReason.unified, 'tool-calls')
  assert.equal(first.content[0].type, 'reasoning')
  const call = first.content[1]
  assert.deepEqual(JSON.parse(call.input), { n: 7 })
  const next = await lm.doGenerate({ ...options, prompt: [user, result(call.toolCallId, 'peach-928')] })
  assert.equal(next.content[0].text, 'peach-928')
  assert.equal(next.usage.outputTokens.total, 3)
  assert.equal(clients.length, 1)
  assert.deepEqual(clients[0].calls.map(c => c.method), ['session/set_model', 'session/set_config_option',
    '_codebuddy.ai/delegateToolsChanged', 'session/prompt'])
  assert.equal(sdk.turns.size, 0)
})

test('interruption and fresh instructions close suspended turns without crossing sessions', async () => {
  const { sdk, clients, lm } = fixture(c => c.onTool({ toolId: 'sample' }, () => assert.fail('late result')))
  const first = await lm.doGenerate(options)
  await lm.doGenerate({ ...options, headers: { 'x-session-affinity': 'b' } })
  await lm.doGenerate({ ...options, prompt: [user, result(first.content[0].toolCallId, 'old'), user] })
  assert.ok(clients[0].closed)
  assert.equal(clients[1].closed, undefined)
  sdk.interrupt('a')
  assert.equal(sdk.turns.size, 1)
  sdk.interrupt('b')
  assert.ok(clients.every(c => c.closed))
})

test('history pairs parallel tool results by ID; latest image stays binary', () => {
  const { history, blocks } = prepare([user,
    { role: 'assistant', content: ['1', '2'].map(id => ({
      type: 'tool-call', toolName: 'sample', toolCallId: id, input: { id }
    })) }, result('2', 'second'), result('1', 'first'),
    { role: 'user', content: [{ type: 'file', mediaType: 'image/png', data: new Uint8Array([1, 2]) }] }
  ], [])
  assert.equal(history[1].arguments.input.id, '2')
  assert.equal(history[2].output, 'second')
  assert.equal(blocks[0].data, 'AQI=')
})

test('abort and quota failures do not leave CLI sessions behind', async () => {
  const { sdk, lm } = fixture(c => c.finished.reject(new Error('429 额度已耗尽')))
  await assert.rejects(lm.doGenerate(options), /额度已耗尽/)
  await assert.rejects(lm.doGenerate({ ...options, abortSignal: AbortSignal.abort() }), /abort/i)
  assert.equal(sdk.turns.size, 0)
})

test('OpenCode hooks are scoped to WorkBuddy and suppress quota retries', async () => {
  const hooks = {}
  const register = () => ({ dispose: async () => {} })
  function hook(key, handler, filter) {
    assert.equal(filter.providerID, 'workbuddy')
    hooks[key] = handler
    return register()
  }
  const cleanup = await plugin.setup({
    integration: { list: async () => ({ location: { directory: '/project' } }), transform: register,
      connection: { active: async () => false } },
    provider: { transform: register }, session: { hook }, aisdk: { hook },
    event: { subscribe: async function* () {} }
  })
  const input = { error: new Error('额度已耗尽') }
  await hooks.retry(input)
  assert.equal(input.decision.retry, false)
  const event = { package: 'aisdk:workbuddy-acp-ai-provider', model: { modelID: model.modelId } }
  await hooks.sdk(event)
  await hooks.language(event)
  assert.equal(event.language.modelId, model.modelId)
  await cleanup()
})

test('unique profile, no inherited rules, plugins, memory, credentials or project environment', () => {
  const privateText = 'private host instructions\n'.repeat(3000)
  const a = runtime(true, privateText, {
    HOME: 'account', WORKBUDDY_CONFIG_DIR: 'desktop', CODEBUDDY_API_KEY: 'key',
    CLAUDE_CODE_PLUGIN_DIRS: 'hooks', OPENCODE_CONFIG: 'host', NODE_OPTIONS: 'options',
    CODEBUDDY_SESSION_SKILL_DIRS: 'extra', PWD: 'project'
  })
  const b = runtime(false, '', accountEnvironment('isolated'))
  try {
    assert.notEqual(a.env.CODEBUDDY_CONFIG_DIR, b.env.CODEBUDDY_CONFIG_DIR)
    assert.equal(b.env.HOME, b.env.USERPROFILE)
    assert.notEqual(b.env.USERPROFILE, process.env.USERPROFILE)
    assert.ok(!b.env.HOME.startsWith(dirname(b.cwd)))
    assert.equal(a.env.CODEBUDDY_CONFIG_DIR, a.env.WORKBUDDY_CONFIG_DIR)
    assert.equal(a.env.CODEBUDDY_PLUGIN_BACKGROUND_MANAGEMENT, '0')
    assert.equal(a.env.CODEBUDDY_DISABLE_PARENT_MEMORY, '1')
    assert.equal(a.env.CODEBUDDY_DISABLE_AUTO_MEMORY, '1')
    assert.equal(a.env.CODEBUDDY_MEMORY_ENABLED, '0')
    for (const key of ['CODEBUDDY_API_KEY', 'CLAUDE_CODE_PLUGIN_DIRS', 'OPENCODE_CONFIG', 'NODE_OPTIONS', 'CODEBUDDY_SESSION_SKILL_DIRS', 'PWD']) {
      assert.equal(a.env[key], undefined)
    }
    assert.equal(a.env.HOME, 'account')
    assert.deepEqual(readdirSync(a.cwd), [])
    assert.ok(a.args.includes('--strict-mcp-config'))
    assert.equal(a.args[a.args.indexOf('--setting-sources') + 1], 'none')
    assert.equal(a.args[a.args.indexOf('--tools') + 1], 'DelegateTool')
    assert.equal(b.args[b.args.indexOf('--tools') + 1], '')
    assert.ok(!a.args.join(' ').includes('private host'))
    assert.equal(readFileSync(a.args[a.args.indexOf('--system-prompt-file') + 1], 'utf8'), privateText)
  } finally {
    a.dispose()
    b.dispose()
  }
  assert.ok(!existsSync(dirname(a.cwd)))
  assert.ok(!existsSync(dirname(b.cwd)))
})

test('default login follows the original CLI account with a disposable settings profile', () => {
  const current = runtime(false)
  try {
    assert.equal(current.env.USERPROFILE, process.env.USERPROFILE)
    assert.equal(current.env.HOME, process.env.HOME)
    assert.notEqual(current.env.CODEBUDDY_CONFIG_DIR, process.env.CODEBUDDY_CONFIG_DIR)
    assert.notEqual(current.env.USERPROFILE, accountEnvironment('isolated').USERPROFILE)
  } finally {
    current.dispose()
  }
})

test('host rules appear once in system instructions; user slash text never invokes CLI commands', async () => {
  const { lm, clients } = fixture(c => c.finished.resolve({ stopReason: 'end_turn' }))
  const rule = { role: 'system', content: 'OpenCode host rules' }
  await lm.doGenerate({ ...options, prompt: [rule, rule, { role: 'user', content: '/login' }],
    tools: [...tools, ...tools] })
  const c = clients[0]
  assert.equal(c.system.split(rule.content).length, 2)
  const blocks = c.calls.at(-1).params.prompt
  assert.deepEqual(blocks, [{ type: 'text', text: 'User message:\n/login' }])
  assert.equal(c.calls.find(x => x.method.endsWith('delegateToolsChanged')).params.tools.length, 1)
})

test('tool revocation or changed rules cannot resume an older ACP turn', async () => {
  const { lm, clients } = fixture(c => {
    if (c.hasTools) c.onTool({ toolId: 'sample' }, () => assert.fail('revoked tool'))
    else c.finished.resolve({ stopReason: 'end_turn' })
  })
  const first = await lm.doGenerate(options)
  await lm.doGenerate({ ...options, toolChoice: { type: 'none' }, prompt: [
    { role: 'system', content: 'updated rules' }, user, result(first.content[0].toolCallId, 'done')
  ] })
  assert.equal(clients.length, 2)
  assert.ok(clients[0].closed)
  assert.equal(clients[1].system, 'updated rules')
  assert.ok(!clients[1].calls.some(c => c.method.endsWith('delegateToolsChanged')))
})
