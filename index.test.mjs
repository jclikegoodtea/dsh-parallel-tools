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
  /** 记录每次 ctx.inject 申请的依赖清单，用于钉住「插件不再依赖 connection」。 */
  const injectedDeps = []

  // 定义对象按名唯一：`get()` 每次返回**同一个对象**，与 DSH 0.3.0 的 ToolEntries.get 一致
  // （调度器与插件读的是同一份，就地补分类才有效）。
  // nativeDefs: { 工具名: isConcurrencySafe 函数 }，模拟原生已声明的工具（如 read/grep/glob）；
  // 目标工具（默认只有 pwsh）给没有 isConcurrencySafe 的最简定义，好观察插件补上的分类；
  // 其他工具保留未声明状态，用来确认默认不会被本插件补分类。
  const targetNames = new Set(['pwsh', 'grep', 'glob', 'bash'])
  const definitions = new Map()
  for (const name of targetNames) definitions.set(name, { name, description: 'target tool' })
  for (const [name, fn] of Object.entries(nativeDefs)) definitions.set(name, { name, isConcurrencySafe: fn })
  // 模拟 PTC 根：模型可见作用域里只暴露 run_code，查不到 pwsh（即使无 scope 的默认视图能看到）。
  const hiddenForScope = options.hiddenForScope ?? {}

  const tools = {
    get(name, scope) {
      if (scope !== undefined && hiddenForScope[scope]?.includes(name)) return undefined
      return definitions.get(name)
    },
    getAll(scope) {
      return [...definitions.values()].filter(
        (definition) => !(scope !== undefined && hiddenForScope[scope]?.includes(definition.name)),
      )
    },
    register(tool) {
      definitions.set(tool.name, tool)
      return () => definitions.delete(tool.name)
    },
    execute: executeImpl,
  }

  const ctx = {
    tools,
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
      return undefined
    },
    // 模拟 Cordis 的可选依赖注入：依赖都在才回调，缺一个就不调。
    // withWebServer=false 模拟 headless profile。
    inject(names, cb) {
      injectedDeps.push(names)
      const wantsWeb = names.includes('webServer')
      if (wantsWeb && !withWebServer) return
      cb({ webServer: ctx.webServer })
    },
    disposeAll() {
      for (const c of cleanups.reverse()) {
        try { c() } catch { /* ignore */ }
      }
    },
    routes,
    injectedDeps,
    definitions,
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
  check('默认 targets 只有 pwsh', data.targets, ['pwsh'])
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
  ctx.disposeAll()
}

// ── 用例 9b：补分类就地写在定义对象上，不换对象 ─────────────────
// 0.3.0 的调度器读的是「注册时那个定义对象」，所以补丁必须是同一对象上的属性，
// 否则 executionMode() 读不到，面板也会把 safe 记反。
{
  const ctx = makeCtx(async (input) => ({
    results: input.calls.map((c) => ({ callId: c.id, result: { isError: false } })),
    additionalContexts: [],
    concluded: false,
  }))
  const pwshBefore = ctx.tools.get('pwsh')
  apply(ctx, {})
  check('加载时不做无 scope 扫描', pwshBefore.isConcurrencySafe, undefined)
  await ctx.tools.execute({
    calls: [{ id: 'p', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-ChildItem' }) }],
  })
  const pwshAfter = ctx.tools.get('pwsh')
  check('定义对象未被替换（同一性成立）', pwshAfter === pwshBefore, true)
  check('定义上补到了 isConcurrencySafe', typeof pwshAfter.isConcurrencySafe, 'function')
  check('只读命令判并行', pwshAfter.isConcurrencySafe({ command: 'Get-ChildItem' }), true)
  check('写命令判串行', pwshAfter.isConcurrencySafe({ command: 'Remove-Item -Recurse -Force x' }), false)
  ctx.disposeAll()
}

// ── 用例 9c：原生已声明的工具不覆盖 ────────────────────────────
{
  const ctx = makeCtx(
    async () => ({ results: [], additionalContexts: [], concluded: false }),
    { pwsh: () => false },
  )
  const original = ctx.tools.get('pwsh').isConcurrencySafe
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [{ id: 'p', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-ChildItem' }) }],
  })
  check('原生声明未被覆盖', ctx.tools.get('pwsh').isConcurrencySafe === original, true)
  ctx.disposeAll()
}

// ── 用例 10：panelStats=false 只关面板与统计，不关并行 ──────────
{
  const ctx = makeCtx(async () => ({ results: [], additionalContexts: [], concluded: false }))
  apply(ctx, { panelStats: false })
  check('panelStats=false 时不注册路由', ctx.routes.has('/dsh-parallel-tools/api/batches'), false)
  await ctx.tools.execute({
    calls: [{ id: 'p', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-ChildItem' }) }],
  })
  // 并行分类仍须生效：pwsh 只读命令拿到 isConcurrencySafe
  const def = ctx.tools.get('pwsh')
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
  await ctx.tools.execute({
    calls: [{ id: 'p', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-ChildItem' }) }],
  })
  const def = ctx.tools.get('pwsh')
  check('无 webServer 时 pwsh 仍有并发分类', typeof def?.isConcurrencySafe, 'function')
  ctx.disposeAll()
}

// ── 用例 12：还原干净（execute 复原、补的分类摘掉）──────────────
{
  const ctx = makeCtx(async () => ({ results: [], additionalContexts: [], concluded: false }))
  const executeBefore = ctx.tools.execute
  apply(ctx, {})
  check('apply 后 execute 已替换', ctx.tools.execute !== executeBefore, true)
  await ctx.tools.execute({
    calls: [{ id: 'p', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-ChildItem' }) }],
  })
  ctx.disposeAll()
  check('dispose 后 execute 复原', ctx.tools.execute === executeBefore, true)
  check('dispose 后补的分类被摘掉', ctx.tools.get('pwsh').isConcurrencySafe, undefined)
}

// ── 用例 13：路由把准入交给宿主，自己声明 auth: 'required' ─────
// DSH 0.2.2-rc.2 起移除 `connection.requestRejection`，认证改由 `webServer.register`
// 的 `auth` 承担（升级指南 v0.2.2-rc.2/connection-page-peer）。这条路由能读命令摘要、
// 能清诊断，必须保持「需认证」，不能回退成 anonymous。
{
  const ctx = makeCtx(
    async (input) => ({
      results: input.calls.map((c) => ({ callId: c.id, result: { isError: false } })),
      additionalContexts: [],
      concluded: false,
    }),
  )
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [{ id: 'a', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-Secret-Thing' }) }],
  })
  const route = ctx.routes.get('/dsh-parallel-tools/api/batches')
  check('路由声明 auth=required', route.auth, 'required')
  check('路由只注册 resource', typeof route.resource, 'function')
  check('路由不注册可写 handler', route.handler, undefined)
  const res = await fetchRoute(ctx)
  check('已准入的读取返回 200', res.status, 200)
  check('读取响应 cache-control 为 no-store', res.headers.get('cache-control'), 'no-store')
  ctx.disposeAll()
}

// ── 用例 14：插件只申请 webServer，不再依赖 connection ─────────
{
  const ctx = makeCtx(async () => ({ results: [], additionalContexts: [], concluded: false }))
  apply(ctx, {})
  check('注入依赖只有 webServer', JSON.stringify(ctx.injectedDeps), JSON.stringify([['webServer']]))
  ctx.disposeAll()
}

// ── 用例 15：没有 connection 服务的 Host 上路由照样注册 ─────────
// 准入完全归宿主：没有 authorization 监听器时 `required` 由宿主返回 503，
// 插件不该替宿主判断，也不该因此把面板整个关掉。
{
  const ctx = makeCtx(async () => ({ results: [], additionalContexts: [], concluded: false }))
  apply(ctx, {})
  check('未接 connection 时路由仍注册', ctx.routes.has('/dsh-parallel-tools/api/batches'), true)
  check('未接 connection 时批次读取仍可用', (await readRoute(ctx)).batches, [])
  ctx.disposeAll()
}

// ── 用例 16：其他工具即使未原生声明，也不在默认目标内被补分类 ───
{
  const ctx = makeCtx(async (input) => ({
    results: input.calls.map((c) => ({ callId: c.id, result: { isError: false } })),
    additionalContexts: [],
    concluded: false,
  }))
  apply(ctx, {})
  await ctx.tools.execute({
    calls: [
      { id: 'p', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-Date' }) },
      { id: 'g', name: 'grep', arguments: JSON.stringify({ pattern: 'x' }) },
      { id: 'l', name: 'glob', arguments: JSON.stringify({ pattern: '*.md' }) },
      { id: 'b', name: 'bash', arguments: JSON.stringify({ command: 'ls' }) },
    ],
  })
  check('默认只补 pwsh', ctx.tools.get('pwsh').isConcurrencySafe?.({ command: 'Get-Date' }), true)
  check('grep 不被补分类', ctx.tools.get('grep').isConcurrencySafe, undefined)
  check('glob 不被补分类', ctx.tools.get('glob').isConcurrencySafe, undefined)
  check('bash 不被补分类', ctx.tools.get('bash').isConcurrencySafe, undefined)
  ctx.disposeAll()
}

// ── 用例 17：PTC 作用域下不补 pwsh（只按 agent scope 解析到的目标补）──
{
  const ctx = makeCtx(
    async (input) => ({
      results: input.calls.map((c) => ({ callId: c.id, result: { isError: false } })),
      additionalContexts: [],
      concluded: false,
    }),
    {},
    { hiddenForScope: { 'ptc-agent': ['pwsh'] } },
  )
  apply(ctx, {})
  await ctx.tools.execute({
    agent: 'ptc-agent',
    calls: [
      { id: 'rc', name: 'run_code', arguments: '{}' },
      { id: 'p', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-Date' }) },
    ],
  })
  check('PTC 作用域查不到 pwsh', ctx.tools.get('pwsh', 'ptc-agent'), undefined)
  check('PTC 批次不补 pwsh 分类', ctx.tools.get('pwsh').isConcurrencySafe, undefined)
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
