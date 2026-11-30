/**
 * pwsh 命令并行安全分类器。
 *
 * 设计原则（白名单）：
 *   1. 默认判定为「不安全」（串行）。只有明确识别为只读、无副作用的命令才放行。
 *   2. 宁可漏放，不可错放 —— 误放一条写命令进并发池，可能造成文件竞争或数据损坏。
 *   3. 任何解析失败、命令过复杂、包含管道到写命令、包含重定向写文件，一律串行。
 *
 * 判定返回 true 表示「该 pwsh 调用可以与其他调用并行执行」。
 */

/** 明确只读、幂等、不触碰文件系统的 cmdlet（小写比较）。 */
const READONLY_CMDLETS = new Set([
  'get-childitem', 'get-item', 'get-content', 'get-itemproperty',
  'get-location', 'get-process', 'get-service', 'get-command',
  'get-help', 'get-member', 'get-date', 'get-host', 'get-variable',
  'get-module', 'get-psdrive', 'get-psprovider', 'get-executionpolicy',
  'test-path', 'test-connection', 'measure-object', 'select-object',
  'sort-object', 'group-object', 'format-table', 'format-list',
  'format-wide', 'format-custom', 'out-string', 'out-host',
  'convertto-json', 'convertfrom-json', 'write-host', 'write-output',
  'write-verbose', 'write-warning', 'write-information',
  'where-object', 'foreach-object', 'compare-object',
  'resolve-path', 'split-path', 'join-path', 'convert-path',
  'get-filehash', 'get-acl', 'get-childitem',
])

/** 明确有副作用、绝不允许并行的 cmdlet。命中即串行。 */
const SIDE_EFFECT_CMDLETS = new Set([
  'set-content', 'add-content', 'clear-content', 'set-item', 'set-itemproperty',
  'remove-item', 'remove-itemproperty', 'move-item', 'copy-item',
  'new-item', 'rename-item', 'copy-item', 'mkdir', 'ni', 'sc', 'ac',
  'ri', 'rm', 'del', 'erase', 'rd', 'rmdir', 'mv', 'move', 'cp', 'copy',
  'out-file', 'tee-object', 'set-acl', 'start-process', 'stop-process',
  'start-service', 'stop-service', 'restart-service', 'set-service',
  'invoke-expression', 'invoke-command', 'invoke-webrequest',
  'invoke-restmethod', 'new-object', 'remove-variable',
  'install-module', 'import-module', 'update-module',
  'enable-psremoting', 'set-executionpolicy', 'register-scheduledtask',
  'unregister-scheduledtask', 'start-scheduledtask', 'stop-scheduledtask',
  'new-itemproperty', 'clear-variable', 'set-variable',
  'exit', 'return', 'throw',
])

/** 已知只读的 git 子命令。 */
const READONLY_GIT = new Set([
  'status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'rev-list',
  'ls-files', 'ls-tree', 'cat-file', 'describe', 'blame', 'shortlog',
  'tag', 'remote', 'config', 'help', '--version', 'version',
])

/** 明确只读的外部命令（可执行文件名，小写，去扩展名）。 */
const READONLY_EXES = new Set([
  'node', 'python', 'python3', 'where', 'where.exe', 'hostname', 'whoami',
  'echo', 'ver', 'type', 'fc', 'find', 'findstr', 'sort', 'dir', 'tree',
  'systeminfo', 'ipconfig', 'tasklist', 'vol', 'chcp', 'set', 'path',
])

/** 若命令结尾是这些，允许把其余部分视为只读。 */
const READ_TRUNCATION_MARKERS = ['| out-null', '> $null', '1> $null', '>$null']

/**
 * 允许「赋值为字面量」后继续判定的无害变量。
 *
 * 这些变量只影响本次进程内的 PowerShell 行为偏好，不写文件、不改环境变量、
 * 不影响其他并发调用看到的文件系统状态，因此赋值本身没有跨调用副作用。
 * 严格白名单：不在此集合里的 `$变量 = ...` 一律按串行处理。
 */
const HARMLESS_ASSIGN_VARS = new Set([
  'erroractionpreference',
  'warningpreference',
  'informationpreference',
  'progresspreference',
  'verbosepreference',
  'debugpreference',
  'outputencoding',
])

/**
 * 判断一条以 `$` 开头的语句是否属于「无害的偏好变量赋值为字面量」。
 *
 * 只接受「赋值为纯字面量」的形态（字符串 / 数字 / 布尔 / $null），例如：
 *   $ErrorActionPreference = 'Continue'
 *   $ErrorActionPreference = "Stop"
 *   $ProgressPreference = $null
 *
 * 显式拒绝：
 *   - `$env:X = ...`（改环境变量，影响子进程）
 *   - 任何 `$(...)` / 反引号 / 命令替换
 *   - 右侧含分号后的第二条语句（splitStatements 已切开，此处再兜一层）
 *   - 变量名不在白名单
 *
 * @param {string} statement 单条语句（已由 splitStatements 切分，且整体已转小写）
 * @returns {boolean}
 */
function isHarmlessPreferenceAssignment(statement) {
  const m = /^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/s.exec(statement.trim())
  if (!m) return false

  const name = m[1].toLowerCase()
  if (!HARMLESS_ASSIGN_VARS.has(name)) return false

  const value = m[2].trim()

  // 右侧必须是单个纯字面量
  if (/^'[^']*'$/.test(value)) return true          // 单引号字符串
  if (/^"[^"$`]*"$/.test(value)) return true         // 双引号，且不含 $ / 反引号
  if (/^-?\d+(\.\d+)?$/.test(value)) return true     // 数字
  if (/^\$null$/i.test(value)) return true           // $null
  if (/^\$(true|false)$/i.test(value)) return true   // $true / $false

  return false
}

/** 危险的写操作迹象：出现即串行。 */
const WRITE_PATTERNS = [
  /\bRemove-Item\b/i, /\bSet-Content\b/i, /\bAdd-Content\b/i, /\bOut-File\b/i,
  /\bNew-Item\b/i, /\bCopy-Item\b/i, /\bMove-Item\b/i, /\bRename-Item\b/i,
  /\bStart-Process\b/i, /\bStop-Process\b/i, /\bInvoke-Expression\b/i,
  /\bgit\s+(?:add|commit|push|pull|merge|rebase|reset|checkout|switch|clean|stash|restore|tag\s+-[ad])\b/i,
  /\b(?:npm|pnpm|yarn)\s+(?:install|add|remove|uninstall|publish|run\s+build)\b/i,
  /\bpnpm\s+run\b/i,
  />\s*(?!\$null\b|nul\b|&1\b)[^\s|]+/i,   // 重定向写文件（排除 > $null / >nul / >&1）
  /\bsudo\b/i, /\brm\s+-rf?\b/i, /\bmv\b/i, /\bcp\b/i,
]

/**
 * 把命令按「非引号内的 ; 换行 |」切成粗略的语句片段。
 * 不追求完整 shell 语法解析：只用于判定，不用于执行。
 * @param {string} command
 * @returns {string[]}
 */
function splitStatements(command) {
  const out = []
  let buf = ''
  let quote = null
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote) {
      buf += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      buf += ch
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '|') {
      if (buf.trim()) out.push(buf.trim())
      buf = ''
      continue
    }
    buf += ch
  }
  if (buf.trim()) out.push(buf.trim())
  return out
}

/**
 * 从一条语句里取出首 token（命令名），去掉参数与标志。
 * @param {string} statement
 * @returns {string}
 */
function firstToken(statement) {
  const trimmed = statement.trim().replace(/^&\s*/, '').replace(/^\.\s+/, '')
  const m = trimmed.match(/^["']?([^\s"']+)["']?/)
  return m ? m[1].toLowerCase() : ''
}

/** git 全局选项：这些标志后面跟一个值（路径 / 键值对），解析子命令时要跳过。 */
const GIT_VALUE_FLAGS = new Set([
  '-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path',
  '--config-env', '-p', '--paginate',
])

/**
 * 从 git 语句中取出真正的子命令，正确跳过吃值的全局选项。
 * 例：git -C /repo status --short → status
 * @param {string[]} tokens 已按空白切分的语句 token（不含 git 本身）
 * @returns {string | undefined}
 */
function gitSubcommand(tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token.startsWith('-')) {
      // 吃值标志：跳过它的值
      if (GIT_VALUE_FLAGS.has(token)) {
        i += 1
        continue
      }
      continue
    }
    return token
  }
  return undefined
}

/**
 * 判断一条完整的 pwsh 命令是否可以安全并行。
 * @param {unknown} command
 * @returns {boolean}
 */
export function isPwshCommandParallelSafe(command) {
  if (typeof command !== 'string') return false
  const text = command.trim()
  if (text === '') return false

  // 整体危险迹象 → 直接串行
  for (const re of WRITE_PATTERNS) {
    if (re.test(text)) return false
  }

  // 去掉纯输出抑制后缀再判断（这些不影响副作用）
  let core = text.toLowerCase()
  for (const marker of READ_TRUNCATION_MARKERS) {
    core = core.split(marker).join('')
  }

  const statements = splitStatements(core)
  if (statements.length === 0) return false

  // 每一条语句都必须判定为只读，才整体放行
  for (const statement of statements) {
    // 纯字符串字面量语句（如 'hello'）不产生任何副作用，直接放行
    if (/^["'][\s\S]*["']$/.test(statement.trim())) continue

    const head = firstToken(statement)
    if (!head) return false

    // 环境变量赋值形式：$env:X = '...' → 有副作用，串行
    if (/^\$env:/.test(head) || /^\$[a-z_]/i.test(head)) {
      // 例外：白名单内的偏好变量赋纯字面量，本身无跨调用副作用，继续判定其余部分
      if (isHarmlessPreferenceAssignment(statement)) continue
      return false
    }

    // 命中明确副作用 cmdlet / 别名
    if (SIDE_EFFECT_CMDLETS.has(head)) return false

    // 全限定 cmdlet 名：Microsoft.PowerShell.Management\Get-ChildItem
    const bare = head.includes('\\') ? head.split('\\').pop() : head

    if (READONLY_CMDLETS.has(bare) || READONLY_CMDLETS.has(head)) continue

    // git 细分子命令
    if (bare === 'git' || bare === 'git.exe') {
      const tokens = statement.trim().split(/\s+/).slice(1)
      const sub = gitSubcommand(tokens)
      if (sub && READONLY_GIT.has(sub.toLowerCase())) continue
      return false
    }

    // 已知只读外部命令
    const exeBare = bare.replace(/\.(exe|cmd|bat)$/i, '')
    if (READONLY_EXES.has(bare) || READONLY_EXES.has(exeBare)) continue

    // 其余一律串行
    return false
  }

  return true
}

/**
 * 判断一次工具调用是否可以并行。供 ToolDefinition.isConcurrencySafe 使用。
 * @param {string} toolName
 * @param {unknown} args
 * @returns {boolean}
 */
export function isParallelSafe(toolName, args) {
  if (args === null || typeof args !== 'object') return false
  const a = /** @type {Record<string, unknown>} */ (args)

  switch (toolName) {
    case 'pwsh': {
      const cmd = a.command
      const cmds = Array.isArray(a.commands) ? a.commands : undefined
      if (typeof cmd === 'string') return isPwshCommandParallelSafe(cmd)
      if (cmds) {
        return cmds.length > 0 && cmds.every((c) => isPwshCommandParallelSafe(c))
      }
      return false
    }
    case 'grep': {
      // grep 内置 ripgrep，纯读取，但若给了 path 且含写意图也无需担心；恒定只读
      return true
    }
    case 'glob':
      return true
    default:
      return false
  }
}
