# Measures the release app: binary size, cold start, headless peak memory, and
# idle CPU / working set / private bytes of the real (minimized) window.
# Usage, from the t3-native root after `cargo build -p t3-native-app --release`:
#   powershell -ExecutionPolicy Bypass -File crates/app/scripts/measure.ps1
param(
    [string]$Exe = "target\release\t3-native-app.exe",
    [int]$IdleSeconds = 30
)
$ErrorActionPreference = "Stop"
$exePath = (Resolve-Path $Exe).Path
"binary_bytes=" + (Get-Item $exePath).Length

# Cold start: a fresh process renders one frame and writes one PNG.
$coldPng = Join-Path $env:TEMP "t3native-cold.png"
$sw = [System.Diagnostics.Stopwatch]::StartNew()
& $exePath --snap $coldPng --frames 1 --theme dark | Out-Null
$sw.Stop()
"cold_start_ms=" + [math]::Round($sw.Elapsed.TotalMilliseconds, 1)

# Headless peak working set / private bytes while the script drives the UI.
$outDir = Join-Path $env:TEMP "t3native-frames"
Remove-Item -Recurse -Force $outDir -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $outDir | Out-Null
$p = Start-Process -FilePath $exePath -ArgumentList @(
    "--script", "crates/app/scripts/flow.json",
    "--out", $outDir, "--every", "5", "--theme", "dark"
) -PassThru
$peakWs = 0; $peakPriv = 0
while (-not $p.HasExited) {
    $p.Refresh()
    if ($p.WorkingSet64 -gt $peakWs) { $peakWs = $p.WorkingSet64 }
    if ($p.PrivateMemorySize64 -gt $peakPriv) { $peakPriv = $p.PrivateMemorySize64 }
    Start-Sleep -Milliseconds 100
}
"headless_peak_working_set_mb=" + [math]::Round($peakWs / 1MB, 1)
"headless_peak_private_mb=" + [math]::Round($peakPriv / 1MB, 1)

# The real window, opened once, minimized without focus, measured, closed.
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Win {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
$p = Start-Process -FilePath $exePath -PassThru
for ($i = 0; $i -lt 100 -and $p.MainWindowHandle -eq [IntPtr]::Zero; $i++) {
    Start-Sleep -Milliseconds 100
    $p.Refresh()
}
if ($p.MainWindowHandle -eq [IntPtr]::Zero) { throw "the app opened no window" }
[Win]::ShowWindow($p.MainWindowHandle, 6) | Out-Null   # SW_MINIMIZE
Start-Sleep -Seconds 5
$p.Refresh()
$settledWs = $p.WorkingSet64
$settledPriv = $p.PrivateMemorySize64
$cpu0 = $p.TotalProcessorTime.TotalSeconds
Start-Sleep -Seconds $IdleSeconds
$p.Refresh()
$cpu1 = $p.TotalProcessorTime.TotalSeconds
$cores = [Environment]::ProcessorCount
"window_working_set_settle_mb=" + [math]::Round($settledWs / 1MB, 1)
"window_private_settle_mb=" + [math]::Round($settledPriv / 1MB, 1)
"window_working_set_mb=" + [math]::Round($p.WorkingSet64 / 1MB, 1)
"window_private_mb=" + [math]::Round($p.PrivateMemorySize64 / 1MB, 1)
"idle_cpu_pct_over_${IdleSeconds}s=" + [math]::Round((($cpu1 - $cpu0) / ($IdleSeconds * $cores)) * 100, 3)
if (-not $p.HasExited) { $p.Kill(); $p.WaitForExit() }
