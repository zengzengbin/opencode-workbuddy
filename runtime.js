import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// The official CLI stores login state relative to the child process's home.
// Keep it outside the disposable profile and separate from the desktop login.
const root = join(homedir(), '.local', 'share', 'opencode-local', 'workbuddy-runtime')

export function accountEnvironment(account) {
  if (account === 'system') return process.env
  if (account !== 'isolated') throw new Error('未知的 WorkBuddy 登录环境')
  const home = join(root, 'account')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { ...process.env, HOME: home, USERPROFILE: home }
}

function environment(dir, source) {
  const config = join(dir, 'profile')
  const env = {}
  for (const [name, value] of Object.entries(source)) {
    if (/^(?:WORKBUDDY_|CODEBUDDY_|CLAUDE_|ANTHROPIC_|OPENAI_|OPENCODE_|KIRO_|MCP_|GIT_|NODE_OPTIONS$|NODE_PATH$|INIT_CWD$|PWD$|OLDPWD$)/i.test(name)) continue
    env[name] = value
  }
  return {
    ...env, CODEBUDDY_CONFIG_DIR: config, WORKBUDDY_CONFIG_DIR: config,
    CODEBUDDY_PROJECT_CONFIG_DIR: join(dir, 'project'),
    DISABLE_AUTOUPDATER: '1',
    CODEBUDDY_DISABLE_CUSTOM_MODELS_FILE: '1', CODEBUDDY_DISABLE_PROXY_CONFIG_FILE: '1',
    CODEBUDDY_MEMORY_ENABLED: '0', CODEBUDDY_TEAM_MEMORY_ENABLED: '0',
    CODEBUDDY_DISABLE_AUTO_MEMORY: '1', CODEBUDDY_CODE_DISABLE_AUTO_MEMORY: '1',
    CODEBUDDY_DISABLE_PARENT_MEMORY: '1', CODEBUDDY_MEMORY_EXTRACTION_DISABLED: '1',
    CODEBUDDY_MEMORY_RELEVANCE_DISABLED: '1', CODEBUDDY_DISABLE_GIT_PROMPT_CONTEXT: '1',
    CODEBUDDY_DISABLE_SYSTEM_INFO_GIT: '1', CODEBUDDY_GIT_REPO_SCAN_DISABLED: '1',
    CODEBUDDY_DISABLE_HOT_RELOAD: '1', CODEBUDDY_DISABLE_SHELL_SNAPSHOT: '1',
    CODEBUDDY_DISABLE_PLUGIN_INSTALLS: '1', CODEBUDDY_SKIP_BUILTIN_MARKETPLACE: '1',
    CODEBUDDY_PLUGIN_BACKGROUND_MANAGEMENT: '0',
    CODEBUDDY_DISABLE_EXTENDED_PLUGIN_HOOKS: '1', CODEBUDDY_DISABLE_REMOTE_CONTROL: '1',
    CODEBUDDY_DISABLE_WORKFLOWS: '1', CODEBUDDY_DISABLE_CRON: '1',
    CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1', CODEBUDDY_CODE_DISABLE_SESSION_SUMMARY: '1',
    CODEBUDDY_CODE_DISABLE_FILE_CHECKPOINTING: '1', CODEBUDDY_DISABLE_FILE_LOGS: '1',
    CODEBUDDY_DISABLE_TRACE_COLLECTOR: '1'
  }
}

export function runtime(tools, system, source = accountEnvironment('system')) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(root, 'turn-'))
  const cwd = join(dir, 'empty')
  const dispose = () => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  try {
    mkdirSync(cwd, { mode: 0o700 })
    const args = ['--acp', '--tools', tools ? 'DelegateTool' : '', '--strict-mcp-config',
      '--setting-sources', 'none', '--no-session-persistence', '--permission-mode', 'default']
    if (system) {
      // Large instructions must stay out of process arguments and the user message.
      const file = join(dir, 'system.txt')
      writeFileSync(file, system, { mode: 0o600, flag: 'wx' })
      args.push('--system-prompt-file', file)
    } else {
      args.push('--system-prompt', 'OpenCode model connection.')
    }
    if (tools) args.push('--allowedTools', 'DelegateTool')
    return { cwd, env: environment(dir, source), args, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}
