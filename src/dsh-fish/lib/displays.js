/**
 * displays.js —— 宿主显器枚举（Desk 底座的 Display 列表）
 *
 * 设计（docs/superpowers/specs/2026-11-27-desk-profiles-design.md §4.3）：
 *   - `[System.Windows.Forms.Screen]::AllScreens`，进程先设 per-monitor-v2 DPI
 *     感知，读到的是物理像素；
 *   - `DeviceName` 作 id（如 `\\.\DISPLAY1`），不另外发明"友好名"——只有主屏
 *     回退成「主屏」，其余就是设备名；
 *   - 结果缓存 5s（用注入的 now 计时）；枚举失败不写缓存，避免一次坏结果
 *     把后面 5s 都钉死；
 *   - 零依赖，只用 node:child_process。
 *
 * `scaleFactor` 用 `MonitorFromPoint` + `Shcore!GetDpiForMonitor` 从每块屏
 * bounds 的中心点取 DPI 再除以 96；取不到就回 1，绝不因此让整次枚举失败。
 */

import { spawn as nodeSpawn } from 'node:child_process'

export const DEFAULT_POWERSHELL_EXE = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
export const DEFAULT_TTL_MS = 5_000

/** PowerShell 侧脚本：DPI 感知 → AllScreens → 中心点 DPI → JSON。 */
export function buildDisplayListScript() {
  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [Console]::OutputEncoding
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DeskDisplayNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT pt, uint dwFlags);
  [DllImport("Shcore.dll")] public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);
  public struct POINT { public int X; public int Y; }
}
"@
try { [DeskDisplayNative]::SetProcessDpiAwarenessContext([IntPtr]-4) | Out-Null } catch { }
Add-Type -AssemblyName System.Windows.Forms
$items = New-Object System.Collections.ArrayList
foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
  $b = $s.Bounds
  $w = $s.WorkingArea
  $scale = 1.0
  try {
    $cx = $b.X + [int][Math]::Floor($b.Width / 2)
    $cy = $b.Y + [int][Math]::Floor($b.Height / 2)
    $pt = New-Object 'DeskDisplayNative+POINT'
    $pt.X = $cx
    $pt.Y = $cy
    $mon = [DeskDisplayNative]::MonitorFromPoint($pt, 2)
    $dpiX = [uint32]0
    $dpiY = [uint32]0
    $hr = [DeskDisplayNative]::GetDpiForMonitor($mon, 0, [ref]$dpiX, [ref]$dpiY)
    if ($hr -eq 0 -and $dpiX -gt 0) { $scale = [Math]::Round($dpiX / 96.0, 3) }
  } catch { $scale = 1.0 }
  [void]$items.Add(@{
    id = [string]$s.DeviceName
    primary = [bool]$s.Primary
    bounds = @{ x = [int]$b.X; y = [int]$b.Y; width = [int]$b.Width; height = [int]$b.Height }
    workArea = @{ x = [int]$w.X; y = [int]$w.Y; width = [int]$w.Width; height = [int]$w.Height }
    scaleFactor = [double]$scale
  })
}
ConvertTo-Json -InputObject @{ ok = $true; displays = @($items) } -Compress -Depth 5
`.trim()
}

/** 解析 PowerShell 最后一行 JSON；前面的警告/空行忽略（与 host-window 一致）。 */
function lastJson(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(lines[i]) } catch { /* 继续往前找 */ }
  }
  return null
}

function normRect(raw) {
  if (!raw || typeof raw !== 'object') return null
  const x = Number(raw.x ?? raw.X)
  const y = Number(raw.y ?? raw.Y)
  const width = Number(raw.width ?? raw.Width)
  const height = Number(raw.height ?? raw.Height)
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return null
  return { x, y, width, height }
}

/**
 * 解析枚举输出为 `{ ok:true, displays }` / `{ ok:false, code }`。
 * 空 `displays` 是合法结果（一块屏都没读到也是事实），不伪造。
 */
export function parseDisplays(stdout) {
  const parsed = lastJson(stdout)
  if (!parsed || typeof parsed !== 'object') return { ok: false, code: 'bad-json' }
  if (parsed.ok === false) return { ok: false, code: String(parsed.code ?? 'enum-failed') }
  const raw = parsed.displays
  if (!Array.isArray(raw)) return { ok: false, code: 'bad-shape' }
  const displays = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const id = String(item.id ?? item.deviceName ?? item.DeviceName ?? '').trim()
    if (!id) continue
    const bounds = normRect(item.bounds ?? item.Bounds)
    if (!bounds) continue
    const workArea = normRect(item.workArea ?? item.WorkingArea) ?? bounds
    const primary = item.primary === true || item.Primary === true
    const scale = Number(item.scaleFactor)
    displays.push({
      id,
      // 设计只要求「友好回退」：主屏叫主屏，其余用设备名，不发明系统显示名查询。
      name: primary ? '主屏' : id,
      primary,
      bounds,
      workArea,
      scaleFactor: Number.isFinite(scale) && scale > 0 ? scale : 1,
    })
  }
  return { ok: true, displays }
}

/**
 * 生产用 exec：WSL interop 调 Windows PowerShell，返回 `{code, stdout, stderr}`。
 * 与 host-window.js 的 createPrintWindow 保持同一启动参数与超时处理。
 */
export function createPowerShellExec({
  spawn = nodeSpawn,
  powershellExe = DEFAULT_POWERSHELL_EXE,
  timeoutMs = 10_000,
  log = () => {},
} = {}) {
  return function exec(script) {
    return new Promise((resolve) => {
      let child
      try {
        child = spawn(powershellExe, [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
        ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (err) {
        resolve({ code: -1, stdout: '', stderr: String(err?.message ?? err) })
        return
      }
      let stdout = ''
      let stderr = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { child.kill('SIGKILL') } catch { /* ignore */ }
        log('[displays] PowerShell 超时')
        resolve({ code: -2, stdout, stderr: `${stderr}\ndisplays: timeout` })
      }, timeoutMs)
      if (typeof timer?.unref === 'function') timer.unref()
      child.stdout?.setEncoding?.('utf8')
      child.stderr?.setEncoding?.('utf8')
      child.stdout?.on?.('data', (d) => { stdout += String(d) })
      child.stderr?.on?.('data', (d) => { stderr += String(d) })
      child.on?.('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ code: -1, stdout, stderr: `${stderr}\n${String(err?.message ?? err)}` })
      })
      child.on?.('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ code: Number(code) ?? -1, stdout, stderr })
      })
    })
  }
}

function enumError(message) {
  const err = new Error(String(message || 'display enumeration failed').slice(0, 200))
  err.code = 'DISPLAY_ENUM_FAILED'
  return err
}

// 缓存按 exec 函数身份隔离：生产共用一个默认 exec，测试各用各的注入函数，
// 既不会互相污染，也不会让跨用例的 now 串味。
const caches = new WeakMap()
let defaultExec = null

function getDefaultExec(opts) {
  if (!defaultExec) defaultExec = createPowerShellExec(opts)
  return defaultExec
}

/**
 * 枚举显示器，返回 `[{id,name,primary,bounds,workArea,scaleFactor}]`。
 * 失败抛 `code: 'DISPLAY_ENUM_FAILED'` 的 Error（路由据此如实回错）；
 * 成功结果按 `now` 缓存 `ttlMs`，失败不写缓存。
 *
 * @param {{exec?: (script:string)=>Promise<{code:number,stdout?:string,stderr?:string}>, now?: ()=>number, ttlMs?: number}} [opts]
 */
export async function listDisplays({ exec, now = Date.now, ttlMs = DEFAULT_TTL_MS, ...execOpts } = {}) {
  const run = typeof exec === 'function' ? exec : getDefaultExec(execOpts)
  const clock = typeof now === 'function' ? now : Date.now
  const at = Number(clock())
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 0 ? Number(ttlMs) : DEFAULT_TTL_MS
  const cached = caches.get(run)
  if (cached && at - cached.at < ttl) return cached.displays

  let r
  try {
    r = await run(buildDisplayListScript())
  } catch (err) {
    throw enumError(err?.message ?? err)
  }
  if (!r || r.code !== 0) {
    const detail = String(r?.stderr ?? '').trim()
    throw enumError(detail ? `powershell exit ${r?.code}: ${detail}` : `powershell exit ${r?.code}`)
  }
  const parsed = parseDisplays(r.stdout)
  if (!parsed.ok) throw enumError(parsed.code)
  caches.set(run, { at, displays: parsed.displays })
  return parsed.displays
}
