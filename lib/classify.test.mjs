/**
 * 分类器单元测试。直接 node 运行，无第三方依赖。
 * 用法: node lib/classify.test.mjs
 */
import { isPwshCommandParallelSafe } from './classify.js'

let pass = 0
let fail = 0
const failures = []

/**
 * @param {string} name
 * @param {boolean} actual
 * @param {boolean} expected
 */
function check(name, actual, expected) {
  if (actual === expected) {
    pass += 1
  } else {
    fail += 1
    failures.push(`${name}: 期望 ${expected}，实际 ${actual}`)
  }
}

/** 应当放行（并行） */
const PARALLEL_CASES = [
  'Get-ChildItem',
  'Get-ChildItem -Path . -Recurse',
  'Get-ChildItem C:\\Users',
  'git status',
  'git log --oneline -10',
  'git diff HEAD',
  "git rev-parse --abbrev-ref HEAD",
  'git show HEAD:README.md',
  'git branch -a',
  'git ls-files',
  'git -C E:\\DSH_Whales status --short',
  'git -C E:\\DSH_Whales log --oneline -1',
  'git -C "E:\\DSH_Whales" status',
  'git --no-pager diff',
  'git status --short',
  'Test-Path E:\\DSH_Whales',
  'Get-Content package.json',
  'Get-Content package.json -Raw',
  'Get-Process node',
  'Get-Date',
  'whoami',
  'hostname',
  'node --version',
  'python --version',
  'Get-ChildItem | Select-Object Name',
  'Get-ChildItem | Where-Object { $_.Name -like "*.md" }',
  'Get-Content a.txt | Sort-Object',
  'Write-Host "hello"',
  '"直接字符串输出"',
  'Get-ChildItem; Get-Date',
  'Get-Location; whoami',
  'Get-ChildItem > $null',
  'Get-ChildItem | Out-Null',
  'Microsoft.PowerShell.Management\\Get-ChildItem',
  'Get-Command git',
  'Resolve-Path .',
  'Get-FileHash README.md',
  // 偏好变量赋字面量 + 只读命令（2026-11-25 新增：原先一律被判串行）
  "$ErrorActionPreference='Continue'; Get-ChildItem",
  '$ErrorActionPreference = "Continue"; Test-Path E:\\DSH_Whales',
  "$ErrorActionPreference='Continue'; git status",
  "$WarningPreference='SilentlyContinue'; Get-Date",
  "$ProgressPreference='SilentlyContinue'; node --version",
  "$ErrorActionPreference='Continue'; Get-ChildItem; Get-Date",
]

/** 应当串行（不安全） */
const SERIAL_CASES = [
  '',
  '   ',
  'Set-Content a.txt hello',
  'Add-Content a.txt hello',
  'Remove-Item a.txt',
  'Remove-Item -Recurse -Force E:\\temp',
  'New-Item -ItemType Directory test',
  'Copy-Item a b',
  'Move-Item a b',
  'Rename-Item a b',
  'Out-File a.txt',
  'echo hi > out.txt',
  'echo hi >> out.txt',
  'Get-Content a.txt > b.txt',
  'Get-Content a.txt | Out-File b.txt',
  'git add .',
  'git commit -m "x"',
  'git push',
  'git checkout main',
  'git reset --hard',
  'git clean -fd',
  'git stash',
  'npm install',
  'npm run build',
  'pnpm install',
  'pnpm run dev',
  'Start-Process notepad',
  'Stop-Process -Name node',
  'Invoke-Expression "rm -rf /"',
  '$env:PATH = "x"',
  '$x = 1',
  'Set-Item -Path Env:X -Value 1',
  'mkdir newdir',
  'rm file.txt',
  'del file.txt',
  'Get-ChildItem; Remove-Item a.txt',
  'Get-Date; git commit -m x',
  'exit',
  'throw "x"',
  'Get-ChildItem 2>&1 | Out-File a.txt',
  'Set-Location C:\\',
  'Push-Location C:\\',
  'Pop-Location',
  'Copy-Item; Get-Date',
  'Get-ChildItem | Set-Content out.txt',
  'Install-Module Pester',
  'git tag -a v1 -m "x"',
  'git -C E:\\DSH_Whales commit -m "x"',
  'git -C E:\\DSH_Whales reset --hard',
  'git -C E:\\DSH_Whales push',
  'type a.txt > b.txt',
  // 偏好变量白名单的负例（2026-11-25）
  "$ErrorActionPreference = Get-Date",
  '$ErrorActionPreference = "$env:HOME"',
  "$ErrorActionPreference='Continue'; Set-Content a.txt hi",
  "$ErrorActionPreference='Continue'; Remove-Item a.txt",
  "$UnknownPreference='Continue'; Get-ChildItem",
  '$ErrorActionPreference = (Get-Item x)',
  "$ErrorActionPreference='Continue'; git commit -m x",
]

for (const c of PARALLEL_CASES) check(`并行「${c}」`, isPwshCommandParallelSafe(c), true)
for (const c of SERIAL_CASES) check(`串行「${c}」`, isPwshCommandParallelSafe(c), false)

// 非字符串输入
check('串行「null」', isPwshCommandParallelSafe(null), false)
check('串行「undefined」', isPwshCommandParallelSafe(undefined), false)
check('串行「数字」', isPwshCommandParallelSafe(123), false)

console.log(`\n通过 ${pass} / ${pass + fail}`)
if (fail > 0) {
  console.log('\n失败项：')
  for (const f of failures) console.log('  ✗ ' + f)
  process.exitCode = 1
} else {
  console.log('全部通过 ✓')
}
