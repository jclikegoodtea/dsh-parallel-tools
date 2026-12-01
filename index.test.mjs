/**
 * 批次观测与错误记录的行为测试。
 * 用假的 tools 服务驱动真实的 apply()，验证：
 *   1. 成功批次记录 ok=true、failures=0
 *   2. 单条工具失败被正确归到对应 callId
 *   3. 调度器整体抛错被记成 schedulerError
 *   4. 失败不会污染并行分组
 *
 * 用法: node index.test.mjs
 */
import { apply } from './index.js'

let pass = 0
let fail = 0
const failures = []

function check(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) pass += 1
  else {
    fail += 1
    failures.push(`${name}: 期望 ${e}，实际 ${a}`)
  }
}

/** 造一个最小可用的假 ctx + tools。 */
function makeCtx(executeImpl, nativeDefs = {}, options = {}) {
  const cleanups = []
  const routes = new Map()
  const withWebServer = options.withWebServer !== false
  const withConnection = options.withConnection !== false

  // nativeDefs: { 工具名: isConcurrencySafe 函数 }，模拟原生已声明的工具（如 read）
  // 目标工具（pwsh/grep/glob）在真实环境里是没有 isConcurrencySafe 的普通定义，
  // 这里给它们一个最简定义，好让测试观察补丁是否叠加了分类。
  const targetNames = new Set(['pwsh', 'grep', 'glob', 'bash'])
  const tools = {
    executable(name) {
      const fn = nativeDefs[name]
      if (fn !== undefined) return { name, isConcurrencySafe: fn }
      if (targetNames.has(name)) return { name, description: 'target tool' }
      return undefined
    },
    get(name) {
      return tools.executable(name)
    },
    execute: executeImpl,
  }

  // 模拟宿主的认证服务：requestRejection 读这一格，undefined=已认证，401/403=拒绝。
  const connection = {
    rejection: options.rejection ?? (options.unauthorized ? 401 : undefined),
    requestRejection() { return this.rejection },
  }

  const ctx = {
    tools,
    connection,
    logger: { info() {}, warn() {}, error() {} },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    effect(fn, label) {
      const dispose = fn()
      cleanups.push(typeof dispose === 'function' ? dispose : () => {})
      return () => {}
    },
    get(name) {
      if (name === 'webServer') return ctx.webServer
      if (name === 'connection') return withConnection ? connection : undefined
      return undefined
    },
    // 模拟 Cordis 的可选依赖注入：依赖都在才回调，缺一个就不调。
    // withWebServer=false 模拟 headless profile；withConnection=false 模拟没有认证服务。
    inject(names, cb) {
      const wantsWeb = names.includes('webServer')
      const wantsConnection = names.includes('connection')
      if (wantsWeb && !withWebServer) return
      if (wantsConnection && !withConnection) return
      cb({ webServer: ctx.webServer, connection })
    },
    disposeAll() {
      for (const c of cleanups.reverse()) {
        try { c() } catch { /* ignore */ }
      }
    },
    routes,
  }
  return ctx
}

async function fetchRoute(ctx, query = '') {
  const route = ctx.routes.get('/dsh-parallel-tools/api/batches')
  if (!route) throw new Error('路由未注册')
  return route.resource(new Request('http://localhost' + route.path + query))
}

async function readRoute(ctx, query = '') {
  return await (await fetchRoute(ctx, query)).json()
}

// ── 用例 1：全部成功 ──────────────────────────────────────────────
{
  const ctx = makeCtx(async (input) => ({
    results: input.calls.map((c) => ({ callId: c.id, result: { isError: false } })),
    additionalContexts: [],
    concluded: false,
  }))
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [
      { id: 'a', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-ChildItem' }) },
      { id: 'b', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-Date' }) },
    ],
  })
  const data = await readRoute(ctx)
  check('成功批次 failures', data.failureCount, 0)
  check('成功批次 parallelMax', data.batches[0].parallelMax, 2)
  check('成功批次 ok 标记', data.batches[0].calls.map((c) => c.ok), [true, true])
  ctx.disposeAll()
}

// ── 用例 2：单条工具失败 ──────────────────────────────────────────
{
  const ctx = makeCtx(async (input) => ({
    results: input.calls.map((c) =>
      c.name === 'pwsh'
        ? {
            callId: c.id,
            result: {
              isError: true,
              error: {
                message: 'Command failed: 找不到路径\n第二行不该出现',
                info: { name: 'ShellError', code: 'EXIT_CODE_1' },
              },
            },
          }
        : { callId: c.id, result: { isError: false } },
    ),
    additionalContexts: [],
    concluded: false,
  }))
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [
      { id: 'x', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-Nothing' }) },
      { id: 'y', name: 'grep', arguments: JSON.stringify({ pattern: 'foo' }) },
    ],
  })
  const data = await readRoute(ctx)
  check('失败批次 failures', data.failureCount, 1)
  check('失败条目 ok', data.batches[0].calls[0].ok, false)
  check('失败条目错误码', data.batches[0].calls[0].error.code, 'EXIT_CODE_1')
  check('失败消息只取首行', data.batches[0].calls[0].error.message, 'Command failed: 找不到路径')
  check('成功条目 ok', data.batches[0].calls[1].ok, true)
  ctx.disposeAll()
}

// ── 用例 3：调度器整体抛错 ────────────────────────────────────────
{
  const ctx = makeCtx(async () => {
    throw new Error('scheduler exploded\n堆栈不该出现')
  })
  apply(ctx, {})
  let threw = false
  try {
    await ctx.tools.execute({
      calls: [{ id: 'z', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-Date' }) }],
    })
  } catch {
    threw = true
  }
  check('调度器异常仍然上抛', threw, true)
  const data = await readRoute(ctx)
  check('调度器异常被记录', data.batches[0].schedulerError.message, 'scheduler exploded')
  check('调度器异常计入 failures', data.failureCount, 1)
  ctx.disposeAll()
}

// ── 用例 3b：非零退出码（shell 工具的常见失败形态）──────────────
{
  // pwsh/bash 不把非零退出码当 isError，而是塞进 value.exitCode
  const ctx = makeCtx(async (input) => ({
    results: input.calls.map((c) =>
      c.id === 'bad'
        ? {
            callId: c.id,
            result: {
              isError: false,
              value: { kind: 'foreground', exitCode: 1 },
              content: [{ type: 'text', text: "[stderr]\nGet-Item: 找不到路径 E:\\x\n[exit code: 1]" }],
            },
          }
        : {
            callId: c.id,
            result: { isError: false, value: { kind: 'foreground', exitCode: 0 }, content: [{ type: 'text', text: 'ok' }] },
          },
    ),
    additionalContexts: [],
    concluded: false,
  }))
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [
      { id: 'bad', name: 'pwsh', arguments: JSON.stringify({ command: "Get-Item 'E:\\x'" }) },
      { id: 'good', name: 'pwsh', arguments: JSON.stringify({ command: "Test-Path 'E:\\y'" }) },
    ],
  })
  const data = await readRoute(ctx)
  check('非零退出码计入 failures', data.failureCount, 1)
  check('非零退出码判失败', data.batches[0].calls[0].ok, false)
  check('非零退出码错误码', data.batches[0].calls[0].error.code, 'EXIT_CODE_1')
  check('退出码 0 判成功', data.batches[0].calls[1].ok, true)
  check('非零退出码仍并行分组', data.batches[0].groups, [{ parallel: true, count: 2 }])
  check(
    '错误消息跳过 [stderr] 标记行',
    data.batches[0].calls[0].error.message,
    'Get-Item: 找不到路径 E:\\x',
  )
  ctx.disposeAll()
}

// ── 用例 3c：被中断（signal）也计入失败 ──────────────────────────
{
  const ctx = makeCtx(async (input) => ({
    results: input.calls.map((c) => ({
      callId: c.id,
      result: {
        isError: false,
        value: { kind: 'foreground', exitCode: 1, signal: 'SIGTERM' },
        content: [{ type: 'text', text: 'terminated' }],
      },
    })),
    additionalContexts: [],
    concluded: false,
  }))
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [{ id: 'k', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-Date' }) }],
  })
  const data = await readRoute(ctx)
  check('中断判失败', data.batches[0].calls[0].ok, false)
  check('中断错误名', data.batches[0].calls[0].error.name, 'Interrupted')
  check('中断信号入 code', data.batches[0].calls[0].error.code, 'SIGTERM')
  ctx.disposeAll()
}

// ── 用例 4：失败不影响并行分组 ────────────────────────────────────
{
  const ctx = makeCtx(async (input) => ({
    results: input.calls.map((c) => ({
      callId: c.id,
      result: { isError: true, error: { message: 'boom', info: { code: 'E' } } },
    })),
    additionalContexts: [],
    concluded: false,
  }))
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [
      { id: 'p', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-Date' }) },
      { id: 'q', name: 'pwsh', arguments: JSON.stringify({ command: 'Test-Path .' }) },
    ],
  })
  const data = await readRoute(ctx)
  check('两条并行仍同组', data.batches[0].groups, [{ parallel: true, count: 2 }])
  check('两条都失败', data.failureCount, 2)
  ctx.disposeAll()
}

// ── 用例 5：命令预览与分类 ────────────────────────────────────────
{
  const ctx = makeCtx(async (input) => ({
    results: input.calls.map((c) => ({ callId: c.id, result: { isError: false } })),
    additionalContexts: [],
    concluded: false,
  }))
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [
      { id: 'r', name: 'pwsh', arguments: JSON.stringify({ command: "git -C 'E:\\x' status --short" }) },
      { id: 's', name: 'pwsh', arguments: JSON.stringify({ command: 'Remove-Item a.txt' }) },
    ],
  })
  const data = await readRoute(ctx)
  check('只读命令判可并行', data.batches[0].calls[0].safe, true)
  check('写命令判串行', data.batches[0].calls[1].safe, false)
  check('命令预览已记录', data.batches[0].calls[0].preview, "git -C 'E:\\x' status --short")
  ctx.disposeAll()
}

// ── 用例 6：非目标工具按原生声明记录（芊芊 2026-11-12 待核）────────
{
  // read 原生声明 isConcurrencySafe: () => true，面板不该把它画成串行
  const ctx = makeCtx(
    async (input) => ({
      results: input.calls.map((c) => ({ callId: c.id, result: { isError: false } })),
      additionalContexts: [],
      concluded: false,
    }),
    { read: () => true },
  )
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [
      { id: 'p', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-Date' }) },
      { id: 'r1', name: 'read', arguments: JSON.stringify({ file_path: 'a.md' }) },
      { id: 'r2', name: 'read', arguments: JSON.stringify({ file_path: 'b.md' }) },
    ],
  })
  const data = await readRoute(ctx)
  check('read 记录为 safe', data.batches[0].calls[1].safe, true)
  check('read 标记为非补丁', data.batches[0].calls[1].patched, false)
  check('pwsh 标记为补丁', data.batches[0].calls[0].patched, true)
  check('三条都是并行安全', data.batches[0].calls.map((c) => c.safe), [true, true, true])
  check('pwsh+read×2 同属一个并行组', data.batches[0].groups, [{ parallel: true, count: 3 }])
  check('parallelMax=3', data.batches[0].parallelMax, 3)
  ctx.disposeAll()
}

// ── 用例 7：没有任何声明的工具记为串行 ────────────────────────────
{
  const ctx = makeCtx(async (input) => ({
    results: input.calls.map((c) => ({ callId: c.id, result: { isError: false } })),
    additionalContexts: [],
    concluded: false,
  }))
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [{ id: 'u', name: 'some_unknown_tool', arguments: '{}' }],
  })
  const data = await readRoute(ctx)
  check('未知工具无声明判串行', data.batches[0].calls[0].safe, false)
  ctx.disposeAll()
}

// ── 用例 8：清除错误只抹错误，保留统计 ────────────────────────────
{
  const ctx = makeCtx(async (input) => ({
    results: input.calls.map((c) =>
      c.id === 'bad'
        ? {
            callId: c.id,
            result: {
              isError: false,
              value: { kind: 'foreground', exitCode: 1 },
              content: [{ type: 'text', text: '[stderr]\n炸了' }],
            },
          }
        : { callId: c.id, result: { isError: false, value: { exitCode: 0 }, content: [] } },
    ),
    additionalContexts: [],
    concluded: false,
  }))
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [
      { id: 'bad', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-Item nope' }) },
      { id: 'good', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-Date' }) },
    ],
  })

  const before = await readRoute(ctx)
  check('清除前有错误', before.failureCount, 1)
  check('清除前 ok=false', before.batches[0].calls[0].ok, false)

  const after = await readRoute(ctx, '?clear=errors')
  check('清除后 failureCount=0', after.failureCount, 0)
  check('清除后 ok 恢复为 true', after.batches[0].calls[0].ok, true)
  check('清除后错误明细被抹', after.batches[0].calls[0].error, undefined)
  check('清除后批次仍保留', after.batches.length, 1)
  check('清除后并行统计仍保留', after.batches[0].parallelMax, 2)
  // 桩执行是瞬时的，durationMs 可能正好 0；这里只验字段还在且非负
  check('清除后耗时字段仍保留', typeof after.batches[0].durationMs, 'number')
  ctx.disposeAll()
}

// ── 用例 9：clear=all 清空全部批次 ────────────────────────────────
{
  const ctx = makeCtx(async (input) => ({
    results: input.calls.map((c) => ({ callId: c.id, result: { isError: false } })),
    additionalContexts: [],
    concluded: false,
  }))
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [{ id: 'a', name: 'read', arguments: '{}' }],
  })
  const cleared = await readRoute(ctx, '?clear=all')
  check('clear=all 后无批次', cleared.batches.length, 0)
  ctx.disposeAll()
}

// ── 用例 10：空闲时接口仍返回结构（面板据此显示绿点）────────────
{
  const ctx = makeCtx(async () => ({ results: [], additionalContexts: [], concluded: false }))
  apply(ctx, {})
  const data = await readRoute(ctx)
  check('空闲时 batches 为空数组', data.batches, [])
  check('空闲时 failureCount=0', data.failureCount, 0)
  check('空闲时仍返回 targets', Array.isArray(data.targets), true)
  ctx.disposeAll()
}

// ── 用例 9：同一性回归（P4 核心）────────────────────────────────
// 官方多处用 `ctx.tools.get(...) === 工具对象` 判断工具是否由自己挂载，
// 例如 dsh-tool-skill 用这个前提决定要不要快照 skills。补丁一旦让 get 返回
// 新对象，那些判断恒为 false，功能被静默关掉。
{
  const ctx = makeCtx(async () => ({ results: [], additionalContexts: [], concluded: false }))
  // 模拟官方技能工具：它会在 get 的返回值上做 === 比较
  const skillTool = { name: 'skill', marker: 'original-object' }
  ctx.tools.get = function (name) {
    return name === 'skill' ? skillTool : undefined
  }
  const getBefore = ctx.tools.get
  apply(ctx, {})
  check('get 未被替换（引用保持）', ctx.tools.get === getBefore, true)
  check('get 返回的仍是原对象（同一性成立）', ctx.tools.get('skill', {}) === skillTool, true)
  check('executable 已被替换', ctx.tools.executable !== undefined, true)
  ctx.disposeAll()
}

// ── 用例 10：panelStats=false 只关统计，不关并行 ────────────────
{
  const ctx = makeCtx(async () => ({ results: [], additionalContexts: [], concluded: false }))
  const executeBefore = ctx.tools.execute
  apply(ctx, { panelStats: false })
  check('panelStats=false 时不替换 execute', ctx.tools.execute === executeBefore, true)
  check('panelStats=false 时不注册路由', ctx.routes.has('/dsh-parallel-tools/api/batches'), false)
  // 并行分类仍须生效：pwsh 只读命令拿到 isConcurrencySafe
  const def = ctx.tools.executable('pwsh')
  check('panelStats=false 时 pwsh 仍有并发分类', typeof def?.isConcurrencySafe, 'function')
  check('panelStats=false 时只读 pwsh 判为并行', def.isConcurrencySafe({ command: 'Get-ChildItem' }), true)
  check('panelStats=false 时写操作仍串行', def.isConcurrencySafe({ command: 'Remove-Item -Recurse -Force x' }), false)
  ctx.disposeAll()
}

// ── 用例 11：没有 webServer 时并行照常生效 ──────────────────────
{
  const ctx = makeCtx(
    async () => ({ results: [], additionalContexts: [], concluded: false }),
    {},
    { withWebServer: false },
  )
  apply(ctx, {})
  check('无 webServer 时不注册路由', ctx.routes.has('/dsh-parallel-tools/api/batches'), false)
  const def = ctx.tools.executable('grep')
  check('无 webServer 时 grep 仍有并发分类', typeof def?.isConcurrencySafe, 'function')
  ctx.disposeAll()
}

// ── 用例 12：还原干净（get 与 execute 都要复原）─────────────────
{
  const ctx = makeCtx(async () => ({ results: [], additionalContexts: [], concluded: false }))
  const executableBefore = ctx.tools.executable
  const executeBefore = ctx.tools.execute
  apply(ctx, {})
  ctx.disposeAll()
  check('dispose 后 executable 复原', ctx.tools.executable === executableBefore, true)
  check('dispose 后 execute 复原', ctx.tools.execute === executeBefore, true)
}

// ── 用例 13：未认证的客户端读不到批次（命令摘要也不再泄露）────────
{
  const ctx = makeCtx(
    async (input) => ({
      results: input.calls.map((c) => ({ callId: c.id, result: { isError: false } })),
      additionalContexts: [],
      concluded: false,
    }),
    {},
    { unauthorized: true },
  )
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [{ id: 'a', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-Secret-Thing' }) }],
  })
  const res = await fetchRoute(ctx)
  const text = await res.text()
  check('未认证读取状态码 401', res.status, 401)
  check('未认证响应体不含命令摘要', text.includes('Get-Secret-Thing'), false)
  check('未认证响应体不含 batches 字段', text.includes('"batches"'), false)
  check('未认证时 cache-control 为 no-store', res.headers.get('cache-control'), 'no-store')
  ctx.disposeAll()
}

// ── 用例 14：未认证的客户端清不掉诊断 ──────────────────────────
{
  const ctx = makeCtx(async (input) => ({
    results: input.calls.map((c) => ({
      callId: c.id,
      result: { isError: true, content: [{ type: 'text', text: 'boom' }] },
    })),
    additionalContexts: [],
    concluded: false,
  }))
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [{ id: 'a', name: 'pwsh', arguments: JSON.stringify({ command: 'bad-command' }) }],
  })
  const before = (await readRoute(ctx)).failureCount
  check('清空前确有失败记录', before > 0, true)

  ctx.connection.rejection = 401
  const denied = await fetchRoute(ctx, '?clear=errors')
  check('未认证清除被拒', denied.status, 401)

  ctx.connection.rejection = undefined
  const after = (await readRoute(ctx)).failureCount
  check('未认证的 clear=errors 未生效', after, before)
  ctx.disposeAll()
}

// ── 用例 15：Host/Origin 围栏失败给 403 ────────────────────────
{
  const ctx = makeCtx(
    async () => ({ results: [], additionalContexts: [], concluded: false }),
    {},
    { rejection: 403 },
  )
  apply(ctx, {})
  const res = await fetchRoute(ctx)
  const text = await res.text()
  check('围栏拒绝状态码 403', res.status, 403)
  check('围栏拒绝返回 forbidden', text, 'forbidden')
  ctx.disposeAll()
}

// ── 用例 16：没有认证服务时宁可不注册路由 ──────────────────────
{
  const ctx = makeCtx(
    async () => ({ results: [], additionalContexts: [], concluded: false }),
    {},
    { withConnection: false },
  )
  apply(ctx, {})
  check('无 connection 时不注册路由', ctx.routes.has('/dsh-parallel-tools/api/batches'), false)
  const def = ctx.tools.executable('pwsh')
  check('无 connection 时 pwsh 仍有并发分类', typeof def?.isConcurrencySafe, 'function')
  ctx.disposeAll()
}

console.log(`\n通过 ${pass} / ${pass + fail}`)
if (fail > 0) {
  console.log('\n失败项：')
  for (const f of failures) console.log('  ✗ ' + f)
  process.exitCode = 1
} else {
  console.log('全部通过 ✓')
}
