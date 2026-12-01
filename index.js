/**
 * dsh-parallel-tools · Host 侧
 *
 * 两个职责：
 *   1. 给官方未声明 `isConcurrencySafe` 的工具补上并发分类（只读放行、写操作串行）。
 *   2. 记录每个工具批次的调度结构，经只读 HTTP 路由暴露给 Client 面板。
 *
 * 机制依据（@deepseek-ai/dsh-tools/lib/pipeline.js）：
 *   - 未声明 isConcurrencySafe → exclusive → 独占屏障，同批后续调用全部等待
 *   - 声明且返回 true → 进入 parallel 池，上限 maxParallelToolCalls（默认 10）
 *   - 一个 exclusive 调用会切断并行组
 *
 * 切入点：ToolExecutionPipeline 构造时缓存 `this.tools = ctx.tools`（同一对象引用），
 * `get()` 调用 `this.tools.executable(name, scope, toolSet)`。因此在 ctx.tools 实例
 * 上遮蔽 `executable`/`get` 即时生效，不替换官方执行器、不重注册工具、
 * 不丢失沙箱与审批语义。
 *
 * 安全约定：任何异常一律降级为「串行」，插件故障绝不把写操作放进并发池。
 */
import { isParallelSafe } from './lib/classify.js'

export const name = 'parallel-tools'
/** 只硬依赖 tools；webServer 走 ctx.inject，缺了只丢面板。 */
export const inject = ['tools']

/** 默认补分类的工具名。 */
const DEFAULT_TARGETS = ['pwsh', 'grep', 'glob']

/** 保留的批次数上限。 */
const MAX_BATCHES = 100

/**
 * 给工具定义叠加并发分类。已有声明的定义保持原样（尊重上游意图）。
 * @param {any} definition
 * @param {string} toolName
 * @param {Set<string>} targets
 */
function classify(definition, toolName, targets) {
  if (!definition || typeof definition !== 'object') return definition
  if (!targets.has(toolName)) return definition
  if (typeof definition.isConcurrencySafe === 'function') return definition

  return {
    ...definition,
    isConcurrencySafe(args) {
      try {
        return isParallelSafe(toolName, args) === true
      } catch {
        return false
      }
    },
  }
}

/**
 * 按 pipeline 的真实语义把一批调用分组。
 * 连续的 parallel 归为一组；每个 exclusive 自成一组，并切断并行段。
 * @param {{name: string, safe: boolean}[]} calls
 */
function groupCalls(calls) {
  const groups = []
  let open = null
  for (let i = 0; i < calls.length; i += 1) {
    const call = calls[i]
    if (call.safe) {
      if (!open) {
        open = { parallel: true, from: i, calls: [] }
        groups.push(open)
      }
      open.calls.push(call)
    } else {
      open = null
      groups.push({ parallel: false, from: i, calls: [call] })
    }
  }
  return groups
}

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config = {}) {
  const configured = Array.isArray(config.targets) && config.targets.length > 0
    ? config.targets.map((s) => String(s))
    : DEFAULT_TARGETS
  const targets = new Set(configured)
  const panelStats = config.panelStats !== false

  /** @type {{at: number, durationMs: number, calls: any[], groups: any[], parallelMax: number}[]} */
  const batches = []

  // ── 1. 并发分类 ────────────────────────────────────────────────
  // 只覆盖 `executable`：ToolExecutionPipeline 构造时缓存 this.tools = ctx.tools，
  // 其 get()/resolveExecution() 只调 `this.tools.executable(...)`，那是唯一的分类入口。
  // 不能覆盖 `tools.get`：官方多处用 `ctx.tools.get(...) === 某工具对象` 做同一性判断
  // （dsh-tool-skill 的 skills 快照、dsh-tool-subagent 的可见性、subagent-control 的提示），
  // 返回新对象会让那些判断恒为 false，功能被静默关掉。
  const tools = ctx.tools
  if (!tools || typeof tools.executable !== 'function') {
    ctx.logger?.warn?.('parallel-tools: 并行能力未生效 —— ctx.tools.executable 不可用（DSH 内部实现可能已变）')
    return
  }

  const originalExecutable = tools.executable
  /** 未经我们分类的原始取法，供批次统计如实反映原生声明。 */
  const originalGet = typeof tools.get === 'function' ? tools.get : undefined

  tools.executable = function patchedExecutable(toolName, scope, toolSet) {
    const definition = originalExecutable.call(this, toolName, scope, toolSet)
    return classify(definition, toolName, targets)
  }

  ctx.effect(() => () => {
    tools.executable = originalExecutable
  }, 'parallel-tools: restore tool resolution')

  /**
   * 记录用的判定：这个工具这一次调用到底能不能并行。
   *
   * 与「我们补分类」不同——这里要如实反映**调度器实际会怎么判**：
   *   - 目标工具（pwsh/grep/glob）：用我们的白名单判定
   *   - 其他工具（read/edit/subagent…）：问它自己的原生 isConcurrencySafe
   *
   * 早先只判目标工具，把原生已声明并发安全的 read 记成 safe:false，
   * 面板显示与真实调度不符（芊芊 2026-11-12 指出，已核实）。
   *
   * @param {string} toolName
   * @param {unknown} parsed
   * @param {any} scope
   * @param {any} toolSet
   * @returns {boolean}
   */
  const resolveSafe = (toolName, parsed, scope, toolSet) => {
    try {
      if (targets.has(toolName)) return isParallelSafe(toolName, parsed) === true

      // 非目标工具：查原生声明（用未被我们遮蔽过的原始取法定definition）
      const definition = (originalGet ?? originalExecutable).call(tools, toolName, scope, toolSet)
      if (typeof definition?.isConcurrencySafe !== 'function') return false
      return definition.isConcurrencySafe(parsed) === true
    } catch {
      // 任何异常一律按「不能并行」——与调度器的 fail-closed 一致
      return false
    }
  }

  // ── 2. 批次观测 ────────────────────────────────────────────────
  // 只服务面板指示灯，与并发分类无关。独立开关是为了：万一 execute 的调用
  // 签名变了，可以只关统计、保住并行。
  if (panelStats && typeof tools.execute === 'function') {
    const originalExecute = tools.execute

    /**
     * 落一条批次记录。成功与失败都要留痕：失败时记下哪条调用出错、错误码与首行消息。
     * @param {number} startedAt
     * @param {{name: string, safe: boolean, preview?: string, callId?: string}[]} observed
     * @param {any} outcome ToolBatchResult（正常返回时）
     * @param {any} thrown 调度器异常（异常路径）
     */
    const recordBatch = (startedAt, observed, outcome, thrown) => {
      if (observed.length === 0) return

      // 把 results 里的失败回填到对应调用上（按 callId 对位）
      const byCallId = new Map()
      if (outcome && Array.isArray(outcome.results)) {
        for (const entry of outcome.results) {
          if (entry && entry.callId !== undefined) byCallId.set(String(entry.callId), entry.result)
        }
      }

      let failures = 0
      for (const call of observed) {
        const result = call.callId !== undefined ? byCallId.get(call.callId) : undefined
        if (!result) {
          // 有结果集但没匹配上，保守认为未知而非失败
          if (outcome) call.ok = undefined
          continue
        }

        // 失败有两种形态，必须都认：
        //  1. 工具自身报错 → result.isError === true
        //  2. shell 类工具（pwsh/bash）把非零退出码当「正常返回值」处理，
        //     错误信息在 result.value.exitCode，isError 仍为 false。
        const explicitError = result.isError === true
        const exitCode = result.value?.exitCode
        const nonZeroExit = typeof exitCode === 'number' && exitCode !== 0
        // 被中断（signal）也算失败
        const signalled = typeof result.value?.signal === 'string' && result.value.signal.length > 0

        if (!explicitError && !nonZeroExit && !signalled) {
          call.ok = true
          continue
        }

        failures += 1
        call.ok = false

        if (explicitError) {
          const info = result.error?.info
          call.error = {
            name: typeof info?.name === 'string' ? info.name : 'ToolError',
            code: typeof info?.code === 'string' ? info.code : undefined,
            message: typeof result.error?.message === 'string'
              ? result.error.message.split('\n')[0].slice(0, 200)
              : undefined,
          }
        } else {
          // 非零退出码：从渲染文本里捞第一条有信息量的行。
          // 输出常以 [stderr] / [stdout] / [exit code: N] 这类标记开头，要跳过。
          const noise = /^\[?(stderr|stdout|exit code|warn|error)\]?\s*/i
          let message
          const blocks = Array.isArray(result.content) ? result.content : []
          for (const block of blocks) {
            if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
            for (const rawLine of block.text.split('\n')) {
              const line = rawLine.trim()
              if (!line) continue
              if (/^\[(stderr|stdout|exit code|warn)\]$/i.test(line)) continue
              const cleaned = line.replace(noise, '').trim()
              if (!cleaned) continue
              if (/^\[exit code: \d+\]$/i.test(cleaned)) continue
              message = cleaned.slice(0, 200)
              break
            }
            if (message) break
          }
          call.error = {
            name: signalled ? 'Interrupted' : 'NonZeroExit',
            code: signalled ? String(result.value.signal) : `EXIT_CODE_${exitCode}`,
            message,
          }
        }
      }

      if (thrown) {
        failures = Math.max(failures, 1)
      }

      const groups = groupCalls(observed)
      const parallelMax = groups.reduce(
        (max, g) => (g.parallel ? Math.max(max, g.calls.length) : max),
        0,
      )

      const record = {
        at: startedAt,
        durationMs: Date.now() - startedAt,
        calls: observed,
        groups: groups.map((g) => ({ parallel: g.parallel, count: g.calls.length })),
        parallelMax,
        failures,
      }

      if (thrown) {
        record.schedulerError = {
          name: thrown?.name ?? 'Error',
          message: typeof thrown?.message === 'string'
            ? thrown.message.split('\n')[0].slice(0, 200)
            : String(thrown).slice(0, 200),
        }
      }

      batches.push(record)
      while (batches.length > MAX_BATCHES) batches.shift()
    }

    tools.execute = async function patchedExecute(input) {
      const calls = Array.isArray(input?.calls) ? input.calls : []
      const startedAt = Date.now()
      const scope = input?.agent
      const toolSet = input?.toolSet

      const observed = calls.map((call) => {
        // arguments 可能是 JSON 字符串，也可能已是对象（不同调用路径不同）
        let parsed
        try {
          if (typeof call.arguments === 'string') {
            parsed = call.arguments ? JSON.parse(call.arguments) : {}
          } else if (call.arguments && typeof call.arguments === 'object') {
            parsed = call.arguments
          } else {
            parsed = {}
          }
        } catch {
          parsed = undefined
        }
        const name = String(call.name ?? '?')
        // 如实反映调度器判定：目标工具走白名单，其他工具问原生声明
        const safe = resolveSafe(name, parsed, scope, toolSet)
        const patched = targets.has(name)
        // 只保留命令首行摘要，便于核对分类依据；不落完整输出
        let preview
        if (parsed && typeof parsed === 'object') {
          const c = parsed.command ?? parsed.pattern ?? parsed.path
          if (typeof c === 'string') preview = c.split('\n')[0].slice(0, 120)
        }
        return {
          callId: call.id !== undefined ? String(call.id) : undefined,
          name,
          safe,
          // patched=true 表示这层并发安全是我们补的，false 表示工具原生就有（或原生就没有）
          patched,
          preview,
        }
      })

      try {
        const outcome = await originalExecute.call(this, input)
        recordBatch(startedAt, observed, outcome, undefined)
        return outcome
      } catch (error) {
        // 调度器本身失败（非单个工具失败）也要留下痕迹
        recordBatch(startedAt, observed, undefined, error)
        throw error
      }
    }

    ctx.effect(() => () => { tools.execute = originalExecute }, 'parallel-tools: restore execute')
  }

  // ── 3. 只读路由，供 Client 面板拉取 ─────────────────────────────
  // resource 路由只吃 GET/HEAD（宿主实测：其他方法一律 405），
  // 所以「清除」也走 GET + 查询参数，而不是 POST。
  // webServer 是可选的：没有它（如 headless profile）只丢面板，并行分类照常生效。
  if (panelStats && typeof ctx.inject === 'function') {
    // 面板数据能暴露「你敲过哪些命令」，所以必须过宿主的浏览器认证：
    // 认证入口就是客户端连接服务在 /api 上用的那一套（Host/Origin 围栏 + 会话 Cookie），
    // 没通过的一律 401/403，避免同机其他进程或局域网客户端读走命令摘要、或把诊断清空。
    ctx.inject(['webServer', 'connection'], (http) => {
      const webServer = http.webServer
      const connection = http.connection
      if (webServer === undefined || typeof webServer.register !== 'function') {
        ctx.logger?.warn?.('parallel-tools: webServer 不可用，面板数据路由未注册（并行分类仍生效）')
        return
      }
      if (connection === undefined || typeof connection.requestRejection !== 'function') {
        // 没有认证能力就宁可不提供面板，也不裸奔一个可读可清的诊断接口。
        ctx.logger?.warn?.('parallel-tools: connection 认证服务不可用，面板数据路由不注册（并行分类仍生效）')
        return
      }
      ctx.effect(() => webServer.register({
        kind: 'exact',
        path: '/dsh-parallel-tools/api/batches',
        resource: async (request) => {
          const rejection = connection.requestRejection(request)
          if (rejection !== undefined) {
            return new Response(rejection === 403 ? 'forbidden' : 'unauthorized', {
              status: rejection,
              headers: {
                'content-type': 'text/plain; charset=utf-8',
                'cache-control': 'no-store',
              },
            })
          }

          let clear = 'none'
          try {
            const url = new URL(request.url, 'http://localhost')
            clear = url.searchParams.get('clear') ?? 'none'
          } catch {
            clear = 'none'
          }

          if (clear === 'errors') {
            // 只清掉失败痕迹：把有失败的批次的 failures 归零、错误明细抹掉，
            // 但保留批次本身（并行耗时统计不受影响，主人要的「正常刷新统计」）。
            for (const batch of batches) {
              if ((batch.failures ?? 0) === 0 && !batch.schedulerError) continue
              batch.failures = 0
              delete batch.schedulerError
              for (const call of batch.calls ?? []) {
                if (call.ok === false) call.ok = true
                if (call.error) delete call.error
              }
            }
          } else if (clear === 'all') {
            batches.length = 0
          }

          const recent = batches.slice(-20).reverse()
          const failureCount = recent.reduce((sum, b) => sum + (b.failures ?? 0), 0)
          const payload = {
            targets: configured,
            failureCount,
            // 无数据也照常返回：面板据此渲染「静止的绿点」，而不是整块消失
            batches: recent,
          }
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            },
          })
        },
      }), 'parallel-tools: batches route')
      ctx.logger?.info?.('parallel-tools: 批次路由已注册 /dsh-parallel-tools/api/batches（需宿主浏览器认证）')
    })
  } else if (!panelStats) {
    ctx.logger?.info?.('parallel-tools: panelStats=false，跳过批次统计与面板路由（并行分类照常生效）')
  }

  ctx.logger?.info?.(
    `parallel-tools: 已为 [${configured.join(', ')}] 补并发分类（只读放行、写操作串行）`,
  )
}
