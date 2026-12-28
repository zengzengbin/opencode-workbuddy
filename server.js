import { Acp, discover } from './acp.js'
import { WorkBuddy } from './model.js'

const id = 'workbuddy'
const methodID = 'workbuddy-cli-login'
const pkg = 'aisdk:workbuddy-acp-ai-provider'
const filter = { providerID: id }

export function catalog(editor, models) {
  editor.update(id, provider => {
    provider.name = 'WorkBuddy'
    provider.integrationID = id
    provider.package = pkg
  })
  for (const { modelId, name, _meta: meta = {} } of models) {
    editor.models.update(id, modelId, model => {
      const efforts = (meta.effortOptions ?? []).map(e => e.value)
      model.modelID = modelId
      model.name = `${name || modelId}${meta.credits ? ` · ${meta.credits}` : ''}`
      model.capabilities = {
        tools: true, input: meta.supportsImages ? ['text', 'image'] : ['text'], output: ['text'],
        reasoning: { supported: !!meta.supportsReasoning, effort: efforts }
      }
      model.variants = efforts.map(effort => ({ id: effort, settings: { effort } }))
      model.limit = { ...model.limit, context: meta.defaultContextWindow || meta.maxInputTokens || 128000,
        output: meta.maxOutputTokens || 16384 }
    })
  }
}

export default {
  id,
  async setup(ctx) {
    const sdk = new WorkBuddy()
    const registrations = []
    let models = []
    let probe
    let disposed = false
    let events

    async function refresh(login = false, onUrl) {
      probe?.close()
      const client = probe = new Acp()
      client.onNotify = (method, params) => {
        if (method === '_codebuddy.ai/authUrl' && params?.authUrl?.startsWith('https://')) onUrl?.(params.authUrl)
      }
      try {
        const result = await discover(client, login)
        if (disposed || client !== probe) throw new Error('WorkBuddy 连接已取消')
        models = result
        await ctx.provider.reload()
      } finally {
        if (client === probe) probe = undefined
        client.close()
      }
    }

    async function authorize() {
      const browser = Promise.withResolvers()
      const callback = refresh(true, browser.resolve).then(() => ({
        type: 'oauth', methodID, access: 'workbuddy-cli', refresh: '', expires: 0
      }))
      const url = await Promise.race([browser.promise, callback.then(() => 'https://www.tencentcloud.com/zh/document/product/1316/84415')])
      return { url, instructions: '请在腾讯网页完成登录。已有 CLI 登录时将自动连接。', mode: 'auto', callback }
    }

    async function listen() {
      while (!disposed) {
        const { value: event, done } = await events.next()
        if (done || disposed) return
        if (event.type === 'session.execution.interrupted' && event.data?.sessionID) {
          sdk.interrupt(event.data.sessionID)
        }
        if (event.type === 'credential.updated' ||
            (['credential.switched', 'integration.connection.updated'].includes(event.type) && event.data?.integrationID === id)) {
          if (!await ctx.integration.connection.active(id)) {
            if (!models.length || probe) continue
            models = []
            sdk.interrupt()
            await ctx.provider.reload()
          } else if (!models.length && !probe) {
            void refresh().catch(report)
          }
        }
      }
    }

    function report(error) {
      if (!disposed) console.warn('[WorkBuddy]', error.message)
    }

    async function cleanup() {
      disposed = true
      probe?.close()
      sdk.interrupt()
      await events?.return?.()
      for (const registration of registrations.reverse()) await registration.dispose()
    }

    try {
      registrations.push(await ctx.integration.transform(draft => {
        draft.update(id, integration => { integration.name = 'WorkBuddy' })
        draft.method.update({ integrationID: id, method: { id: methodID, type: 'oauth',
          label: '腾讯 WorkBuddy Code CLI（国内站）' }, authorize })
      }))
      registrations.push(await ctx.provider.transform(editor => catalog(editor, models)))
      registrations.push(await ctx.aisdk.hook('sdk', async event => {
        if (event.package === pkg || event.package === pkg.slice(6)) event.sdk = sdk
      }, filter))
      registrations.push(await ctx.aisdk.hook('language', async event => {
        event.language = sdk.languageModel(String(event.model.modelID), event.options?.effort)
      }, filter))
      registrations.push(await ctx.session.hook('retry', async input => {
        const message = String(input.error?.message ?? input.error)
        if (/额度|quota exceeded|429|未登录|登录已失效|-3200[03]/i.test(message)) input.decision = { retry: false }
      }, filter))
      events = ctx.event.subscribe()[Symbol.asyncIterator]()
      void listen().catch(report)
      if (await ctx.integration.connection.active(id)) {
        void refresh().catch(report)
      }
      return cleanup
    } catch (error) {
      await cleanup()
      throw error
    }
  }
}
