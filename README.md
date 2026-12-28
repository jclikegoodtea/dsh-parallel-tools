# dsh-parallel-tools

让原生执行根（非 PTC）会话里的**只读 `pwsh` 调用真正并行执行**，并把每一批调用的调度结构展示出来。

DSH 的调度器只认工具定义上的 `isConcurrencySafe`：声明了就进并行池，没声明就独占，而且一条独占调用会切断它后面的整组并行。DSH 0.4.0-rc.1 里 `grep`、`glob`、`read`、`read_image` 等已经原生声明并发安全，`pwsh` 仍未声明，所以「多条只读 PowerShell 命令串着跑」不是模型懒，是 `pwsh` 没报并发安全。

本插件只给非 PTC 模式下的 `pwsh` 补上这个声明（只读放行、其余串行）；`grep`、`glob` 等其他工具不再列入默认目标，沿用官方原生声明。会话标题右侧有一个指示灯，点开可以看到每批调了几条、几路并行、哪些失败。

---

## ⚠️ 这是一个猴补丁，请先读这一节

插件没有替换执行器、没有重新注册工具，也没有换掉工具定义对象：它**就地往工具定义上补 `isConcurrencySafe`**。

DSH 0.3.0 与 0.4.0-rc.1 的调度器都这样拿判定：`ToolExecutionPipeline.executionMode()` → `source.get(name, agent, toolStep)` → 当前执行根返回的定义对象，然后读它上面的 `isConcurrencySafe`。所以只要改写同一个对象上的属性，调度器下一次读就看到；`ctx.tools.get(x) === 定义` 这类同一性判断也不受影响（官方多处靠它判断工具是否由自己挂载，换成包装对象会把那些功能静默关掉）。

补分类的时机只有一处：每一批调用进入调度器之前，按该批的 agent scope 解析工具定义并补一次。插件加载时不做无 scope 的全局扫描；PTC 根只暴露 `run_code`，按 scope 查不到 `pwsh`，所以 PTC 会话里不会给 `pwsh` 补分类。

后果是：**DSH 内部实现一旦变动，本插件会静默失效**。

- 症状：并行悄悄变回串行，**不报错、不崩溃、面板照常显示**。
- 原因：调度器不再从定义对象上读 `isConcurrencySafe`（或改从别的入口解析定义）后，补的分类不再进入调度路径。
- 这是设计取舍：宁可失效也不能把写操作塞进并行池，所以任何异常一律降级为串行。

**怎么确认它还在工作：**

1. 看宿主日志有没有这两行：
   - 正常：`parallel-tools: 已为 [pwsh] 补并发分类（只读放行、写操作串行）`
   - 失效：`parallel-tools: 并行能力未生效 —— ctx.tools.get 不可用（DSH 内部实现可能已变）`
2. 点开面板，看调用条目右侧标的是 `补并行`（本插件补的）还是 `并行`（工具原生声明的）。如果只读命令一条都不带 `补并行`，就是没生效。
3. 直接看接口：`curl http://127.0.0.1:<端口>/dsh-parallel-tools/api/batches`，`targets` 为空或批次里 `patched` 全为 false，说明没接上。

升级 DSH 后请按上面三条复查一次。

---

## 安装

在插件页添加，或用命令行：

```powershell
dsh plugin --profile <profile 名> add dsh-parallel-tools
```

本地开发时可以直接指向目录：

```powershell
dsh plugin --profile <profile 名> add D:\path\to\dsh-parallel-tools
```

装完**需要重启 DSH**（Host 侧代码在进程内模块缓存里，热更只对 `client.js` 生效）。

## 配置

插件行 id 为 `parallel-tools`，可选字段：

| 字段 | 默认 | 说明 |
|---|---|---|
| `targets` | `['pwsh']` | 要补并发分类的工具名；`grep`、`glob` 等已有官方原生声明，默认不再列入 |
| `panelStats` | `true` | 是否记录批次并注册面板路由。设为 `false` 只关统计，**并行分类照常生效** |

`panelStats: false` 是留给兼容性排查的：万一某个 DSH 版本的执行签名变了导致统计报错，可以先关掉统计、保住并行。

## 面板

指示灯常驻在会话标题右侧，点一下弹出批次列表（面板可滚动，最多最近 20 批）。

| 灯色 | 含义 |
|---|---|
| 绿点（静止） | 空闲，没有并行也没有错误 |
| 蓝点 + 光晕 4 秒 | 刚发生过真并行，之后回绿 |
| 红点常亮 | 有未清除的失败，点开看是哪条命令 |
| 灰点 | 数据接口暂时不可达，会自动重试 |

每个批次显示时间、调用数、耗时、并行路数、失败数；每条调用显示工具名、命令摘要，以及 `补并行` / `并行` / `串行` 标记。有错误时右上角出现「清除错误」，点一下回绿，**批次与耗时统计保留**，只抹错误痕迹。

失败判定覆盖三种形态：工具自身报错（`isError`）、shell 的非零退出码（在 `result.value.exitCode`，`isError` 仍为 `false`）、被中断（`signal`）。只查 `isError` 会把失败记成成功，这是 `pwsh`/`bash` 的真实行为。

只保留最近 100 批在内存里，**重启即清空**。这个插件只负责「此刻并行得怎么样、刚才那条为什么挂了」；要查历史请看 DSH 的会话日志。

## 安全模型：白名单，失败即串行

判定原则是**默认不安全，只有明确识别为只读才放行**：

- 解析失败、命令过复杂、未知命令 → 串行
- 出现写文件重定向、`Remove-Item`、`git push/commit/reset` 等 → 串行
- 一条命令由多条语句组成时，**每一条**都必须判定为只读，才整体放行
- 判定函数内部抛异常 → 返回 `false`（串行）

放行的例子：

```powershell
Get-ChildItem
git status / git log / git diff / git show
git -C <path> status --short
Test-Path、Get-Content、Get-Process
node --version / python --version
Get-ChildItem | Select-Object Name
$ErrorActionPreference='Continue'; Get-ChildItem
```

被拦下的例子：

```powershell
Set-Content / Add-Content / Out-File
Remove-Item / Move-Item / Copy-Item
git add / commit / push / reset / checkout
npm install / pnpm run build
任何 > 文件名 的重定向
$env:PATH = 'x'
$x = 1
```

### 偏好变量例外

`$ErrorActionPreference='Continue'; <只读命令>` 是最常见的写法，但按「以 `$` 开头就串行」的简单规则会被整条打成串行。因此有一个很窄的例外：**变量名在白名单内**（`$ErrorActionPreference`、`$WarningPreference`、`$InformationPreference`、`$ProgressPreference`、`$VerbosePreference`、`$DebugPreference`、`$OutputEncoding`）且**右侧是纯字面量**（字符串、数字、`$null`、`$true`/`$false`）时，该语句视为无副作用。

以下仍然串行：

```powershell
$env:PATH = 'x'                        # 环境变量影响子进程
$x = 1                                 # 不在白名单
$ErrorActionPreference = Get-Date      # 右侧是命令
$ErrorActionPreference = "$env:HOME"   # 双引号内含 $
$ErrorActionPreference = (Get-Item x)  # 子表达式
```

设计取舍：只做白名单 + 只认字面量，不做一般化的赋值分析，**宁可漏放，不可错放**。

## HTTP 接口

面板数据来自一个只读路由（端口跟随 DSH 的 web 服务）：

```
GET /dsh-parallel-tools/api/batches
```

**这个路由要过宿主的浏览器认证。** 路由声明 `auth: 'required'`，准入由 DSH 的 HTTP 载体在派发前完成（Host/Origin 来源围栏 + 浏览器会话 Cookie）：没有有效会话的请求一律 `401`，来源对不上的 `403`，插件自己不做认证、也读不到未准入的请求；`?clear=` 这类会改状态的参数同样受保护。也就是说，只有用 `dsh web` 打印的 URL 打开过页面的浏览器能读到批次，同机其他进程、局域网里的其他设备都读不到、也清不掉。

> **2026-12-13 适配 DSH 0.3.0-rc.1**：DSH 自 0.2.2-rc.2 起移除 `connection.requestRejection`（指南 `v0.2.2-rc.2/connection-page-peer`），认证改由 `webServer.register({ auth })` 承担。旧版在这里发现拿不到 `requestRejection` 就直接放弃注册，面板因此整块不出现；现在插件只依赖 `webServer`。
| 参数 | 作用 |
|---|---|
| （无） | 读取当前快照 |
| `?clear=errors` | 清除错误痕迹：失败计数归零、`ok` 复位、抹掉 `error` 明细；批次与耗时保留 |
| `?clear=all` | 清空全部批次 |

返回结构（新 → 旧）：

```jsonc
{
  "targets": ["pwsh"],
  "failureCount": 0,
  "batches": [{
    "at": 1794424927301,
    "durationMs": 801,
    "parallelMax": 2,
    "failures": 0,
    "groups": [{ "parallel": true, "count": 2 }],
    "calls": [{
      "callId": "...",
      "name": "pwsh",
      "safe": true,              // 调度器实际会不会并行
      "patched": true,           // true = 本插件补的分类；false = 工具原生声明
      "preview": "Get-Date",     // 命令首行摘要，≤120 字
      "ok": true,
      "error": { "name": "NonZeroExit", "code": "EXIT_CODE_1", "message": "..." }
    }]
  }]
}
```

`safe` 反映调度器的实际判定：目标 `pwsh` 用本插件补上的白名单判定，其他工具（以及已带原生声明的工具）直接读定义对象上的 `isConcurrencySafe`。

清除操作走查询参数而不是 POST，是因为宿主的 `resource` 路由只接受 `GET`/`HEAD`。

## 兼容性

| 项 | 范围 |
|---|---|
| DSH | `^0.3.0-rc.1 \|\| ^0.4.0-rc.1`（`package.json` 的 `engines.dsh`，0.3.x 与 0.4.0-rc.1；0.2.x 请用 0.1.2）。2026-12-29 已对照 0.4.0-rc.1 源码并实机验证 `codex-lite` 下只读 `pwsh` 仍可并行；PTC 模式不补 `pwsh` |
| 环境 | 只要 Host 侧有 `tools` 服务即可；没有 `webServer` 的 headless 环境照样并行，只是没有面板 |
| 平台 | 补分类只针对 PowerShell 的 `pwsh`，Windows 上实测；`grep`、`glob` 等由官方原生声明 |

## 已知限制

- **猴补丁**：见开头那节，DSH 升级后请复查是否仍然生效。
- 改 `index.js` / `lib/classify.js` 后**必须重启 DSH**；改 `client.js` 刷新页面即可（HMR）。
- 面板最多显示最近 20 批，内存里留 100 批，重启清空，不落盘。
- 只对原生执行根（如 `codex-lite`、`standard`）的 `pwsh` 生效；PTC（`run_code`）根下不补 `pwsh`，其程序内部的调用编排也不处理。
- 含 `Start-Sleep`、`Invoke-WebRequest` 这类命令一律按串行处理，这是刻意保守。
- 只对 `targets` 里列出的工具生效；其他工具保持官方行为。

## 开发与测试

```powershell
node lib/classify.test.mjs   # 只读判定：104 项
node index.test.mjs          # 批次记录、目标范围、PTC 隔离、面板路由与认证：75 项
```

两套都是零依赖的 `node:test` 风格脚本，直接跑。

## 许可

MIT
