/**
 * dsh-parallel-tools · Client 侧
 *
 * 形态：会话标题右侧一个**常驻小圆点指示灯**，点击弹出气泡看详情。
 *
 *   常驻 —— 插件装上就一直在，没有任务时是静止的绿点（不是消失）
 *   绿点 —— 空闲，无并行也无错误
 *   蓝点 —— 刚发生过并行，闪 4 秒后回绿
 *   红点 —— 有未清除的错误，点开可「清除」回绿
 *
 * 定位：**即时反馈 + 当前排查**，不做历史归档。
 * 历史去 DSH 会话日志里查，这里只留最近若干批用于当下判断。
 *
 * 数据来自 Host 路由 /dsh-parallel-tools/api/batches。
 * 拿不到数据时仍显示一个灰点（表示插件在、但暂时连不上），不整块消失。
 */
window.__ModuleLoader__.load({
  id: 'dsh-parallel-tools',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = '/dsh-parallel-tools/api/batches'
    const POLL_MS = 3000
    /** 并行成功后保持高亮的时长。 */
    const FLASH_MS = 4000

    async function fetchBatches(query = '') {
      try {
        const res = await fetch(API + query, { headers: { accept: 'application/json' } })
        if (!res.ok) return null
        const data = await res.json()
        if (!data || !Array.isArray(data.batches)) return null
        return data
      } catch {
        return null
      }
    }

    const styles = {
      dot: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        padding: '2px 7px',
        borderRadius: 999,
        border: '1px solid var(--dsh-border, #30363d)',
        background: 'transparent',
        cursor: 'pointer',
        lineHeight: 1,
        fontSize: 11,
        color: 'var(--dsh-text-secondary, #8b949e)',
        flex: 'none',
      },
      bulb: {
        width: 7,
        height: 7,
        borderRadius: '50%',
        flex: 'none',
        transition: 'background .2s, box-shadow .2s',
      },
      panel: {
        position: 'absolute',
        top: 30,
        right: 0,
        width: 360,
        maxHeight: 340,
        overflowY: 'auto',
        padding: '10px 12px',
        borderRadius: 10,
        border: '1px solid var(--dsh-border, #30363d)',
        background: 'var(--dsh-surface, #161b22)',
        boxShadow: '0 8px 24px rgba(0,0,0,.35)',
        fontSize: 12,
        lineHeight: 1.55,
        color: 'var(--dsh-text, #c9d1d9)',
        zIndex: 40,
      },
      row: { display: 'flex', alignItems: 'baseline', gap: 6, padding: '3px 0' },
      muted: { opacity: 0.6 },
      err: { color: '#f05a5a' },
      ok: { color: '#3fa9f5' },
      mono: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 11,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      btn: {
        cursor: 'pointer',
        background: 'transparent',
        border: '1px solid var(--dsh-border, #30363d)',
        borderRadius: 6,
        color: 'inherit',
        fontSize: 11,
        padding: '1px 8px',
      },
    }

    /** 单个批次详情。 */
    function BatchView({ batch }) {
      const failed = (batch.failures || 0) > 0 || batch.schedulerError
      const parallelCount = (batch.groups || [])
        .filter((g) => g.parallel)
        .reduce((s, g) => s + g.count, 0)

      const rows = []
      for (const call of batch.calls || []) {
        const isFail = call.ok === false
        rows.push(
          h('div', { key: `c${rows.length}`, style: styles.row },
            h('span', { style: isFail ? styles.err : styles.ok }, isFail ? '✗' : '·'),
            h('span', { style: { flex: 'none' } }, call.name),
            h('span', { style: { ...styles.mono, flex: 1 } }, call.preview || ''),
            h('span', {
              style: { ...styles.muted, fontSize: 10, flex: 'none' },
              title: call.patched
                ? '本插件补的并发分类'
                : call.safe ? '工具原生声明可并行' : '独占执行',
            }, call.safe ? (call.patched ? '补并行' : '并行') : '串行'),
          ),
        )
        if (isFail && call.error) {
          rows.push(
            h('div', {
              key: `e${rows.length}`,
              style: { ...styles.mono, ...styles.err, paddingLeft: 16, whiteSpace: 'normal' },
            }, `${call.error.code || ''} ${call.error.message || ''}`.trim()),
          )
        }
      }

      return h('div', {
        style: { borderTop: '1px solid var(--dsh-border, #30363d)', paddingTop: 6, marginTop: 6 },
      },
        h('div', { style: { ...styles.row, ...styles.muted, fontSize: 11 } },
          h('span', null, new Date(batch.at).toLocaleTimeString()),
          h('span', null, `· ${(batch.calls || []).length} 次调用`),
          h('span', null, `· ${batch.durationMs} ms`),
          parallelCount > 1 ? h('span', { style: styles.ok }, ` · ${parallelCount} 路并行`) : null,
          failed ? h('span', { style: styles.err }, ` · ${batch.failures || 1} 失败`) : null,
        ),
        ...rows,
      )
    }

    /** 会话标题右侧的常驻指示灯。 */
    function Indicator() {
      const [data, setData] = React.useState(null)
      const [reachable, setReachable] = React.useState(true)
      const [open, setOpen] = React.useState(false)
      const [flash, setFlash] = React.useState(false)
      const lastSeenRef = React.useRef(0)
      const rootRef = React.useRef(null)

      const load = React.useCallback(async (query = '') => {
        const next = await fetchBatches(query)
        if (next === null) {
          setReachable(false)
          return null
        }
        setReachable(true)
        setData(next)
        return next
      }, [])

      // 轮询
      React.useEffect(() => {
        let alive = true
        const tick = async () => {
          const next = await fetchBatches()
          if (!alive) return
          if (next === null) {
            setReachable(false)
            return
          }
          setReachable(true)
          setData(next)

          const newestAt = next.batches.length > 0 ? next.batches[0].at : 0
          if (newestAt > lastSeenRef.current) {
            lastSeenRef.current = newestAt
            const b = next.batches[0]
            const hasParallel = (b.groups || []).some((g) => g.parallel && g.count > 1)
            const hasFail = (b.failures || 0) > 0
            if (hasParallel || hasFail) {
              setFlash(true)
              setTimeout(() => { if (alive) setFlash(false) }, FLASH_MS)
            }
          }
        }
        tick()
        const id = setInterval(tick, POLL_MS)
        return () => { alive = false; clearInterval(id) }
      }, [])

      // 点击外部关闭
      React.useEffect(() => {
        if (!open) return
        const onDown = (e) => {
          if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false)
        }
        document.addEventListener('mousedown', onDown)
        return () => document.removeEventListener('mousedown', onDown)
      }, [open])

      const batches = data && Array.isArray(data.batches) ? data.batches : []
      const failureBatches = batches.filter((b) => (b.failures || 0) > 0 || b.schedulerError)
      const hasFailure = failureBatches.length > 0
      const lastParallel = batches.find(
        (b) => (b.groups || []).some((g) => g.parallel && g.count > 1),
      )

      // 灯色：连不上 → 灰；有错 → 红；刚并行 → 蓝；其余 → 绿（常驻）
      let color = '#3fb950'
      let label = '并行'
      if (!reachable) {
        color = '#6e7681'
        label = '并行'
      } else if (hasFailure) {
        color = '#f05a5a'
        label = '出错'
      } else if (lastParallel) {
        color = '#3fa9f5'
      }

      const bulbStyle = { ...styles.bulb, background: color }
      if (flash) {
        bulbStyle.boxShadow = `0 0 0 3px ${hasFailure ? 'rgba(240,90,90,.25)' : 'rgba(63,169,245,.25)'}`
      }

      const showList = hasFailure ? failureBatches : batches

      const handleClear = async () => {
        await load('?clear=errors')
      }

      return h('div', { ref: rootRef, style: { position: 'relative', display: 'inline-flex' } },
        h('button', {
          type: 'button',
          style: styles.dot,
          title: !reachable
            ? '并行调度：暂时连不上插件数据'
            : hasFailure
              ? `并行调度：${failureBatches.length} 批有错误，点击查看或清除`
              : lastParallel
                ? '并行调度：点击查看最近批次'
                : '并行调度：空闲',
          onClick: () => setOpen((v) => !v),
        },
          h('span', { style: bulbStyle }),
          h('span', null, label),
        ),
        open
          ? h('div', { style: styles.panel },
              h('div', { style: { ...styles.row, fontWeight: 600 } },
                h('span', null, '并行调度'),
                h('span', { style: { ...styles.muted, marginLeft: 'auto', fontSize: 11 } },
                  hasFailure ? `${failureBatches.length} 出错 / ${batches.length} 批` : `${batches.length} 批`),
                hasFailure
                  ? h('button', { type: 'button', style: { ...styles.btn, marginLeft: 8 }, onClick: handleClear }, '清除错误')
                  : null,
              ),
              !reachable
                ? h('div', { style: { ...styles.muted, fontSize: 11 } }, '暂时连不上插件数据，稍后自动重试。')
                : batches.length === 0
                  ? h('div', { style: { ...styles.muted, fontSize: 11 } }, '空闲中，还没有工具调用批次。')
                  : h('div', { style: { ...styles.muted, fontSize: 11, marginBottom: 2 } },
                      hasFailure ? '有错误的批次（点右上「清除错误」可回绿，列表可滚动）' : '最近批次（可滚动）'),
              ...showList.map((b, i) => h(BatchView, { key: `b${b.at}-${i}`, batch: b })),
            )
          : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.session.header.utilities', () =>
          ctx.slots.register(
            {
              name: 'conversation.session.header.utilities',
              id: 'parallel-tools-indicator',
              order: 20,
            },
            Indicator,
          ),
        )
      },
    }
  },
})
