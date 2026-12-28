import { Acp, discover } from './acp.js'

const client = new Acp()
client.onNotify = method => {
  if (method === '_codebuddy.ai/authUrl') console.log('请在腾讯网页完成登录。')
}
try {
  const models = await discover(client, process.argv.includes('--login'))
  console.log(`WorkBuddy Code 已连接，官方模型 ${models.length} 个：`)
  console.table(models.map(({ modelId, _meta }) => ({
    modelId, context: _meta?.maxInputTokens, images: _meta?.supportsImages,
    efforts: _meta?.effortOptions?.map(item => item.value).join(',')
  })))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  client.close()
}
