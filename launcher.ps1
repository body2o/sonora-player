# Sonora Sync launcher (hidden): starts the local Node server + Serveo tunnel
# (registered SSH key -> stable sonora-sync.serveousercontent.com URL), then
# opens the player as an Edge app window. Double-click the Desktop shortcut.
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root
$ErrorActionPreference = 'SilentlyContinue'
New-Item -ItemType Directory -Force -Path (Join-Path $root 'data') | Out-Null

# 1) Local server (skip if already listening on 8787)
if (-not (Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue)) {
    $env:PORT = '8787'
    Start-Process node -ArgumentList 'server.mjs' -WorkingDirectory $root -RedirectStandardOutput (Join-Path $root 'data\server.log') -RedirectStandardError (Join-Path $root 'data\server.err.log') -WindowStyle Hidden
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 500
        if (Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue) { break }
    }
}

# 2) Serveo tunnel (skip if an ssh-to-serveo process already runs)
# 2) Pinggy tunnel via the bundled CLI (skip if a pinggy process already runs).
#    Anonymous free tunnels expire after ~60 minutes; the URL is random per
#    run, so we capture it from the CLI log and reuse it for the shortcuts.
$url = $null
$pinggyRunning = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'pinggy.exe' }
if ($pinggyRunning) {
    $saved = Get-Content (Join-Path $root 'data\current-url.txt') -Raw -ErrorAction SilentlyContinue
    if ($saved) { $url = $saved.Trim() }
}
if (-not $url) {
    $pinggyExe = Join-Path $root 'tools\pinggy.exe'
    $log = Join-Path $root 'data\pinggy.log'
    Remove-Item $log -Force -ErrorAction SilentlyContinue
    Start-Process $pinggyExe -ArgumentList @('-l', '8787') -WorkingDirectory $root -RedirectStandardOutput $log -RedirectStandardError (Join-Path $root 'data\pinggy.err.log') -WindowStyle Hidden
    for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-Path $log) {
            $raw = Get-Content $log -Raw -ErrorAction SilentlyContinue
            if ($raw -match 'https://[A-Za-z0-9.-]+\.run\.pinggy-free\.link') { $url = $Matches[0]; break }
            if ($raw -match 'https://[A-Za-z0-9.-]+\.free\.pinggy\.net') { $url = $Matches[0] }
        }
    }
}
if (-not $url) { $url = 'http://127.0.0.1:8787' }

Set-Content -Path (Join-Path $root 'data\current-url.txt') -Value $url -Encoding ASCII

# Keep the friend-ready shortcuts in dist/ pointing at the current URL
try {
    $distDir = Join-Path $root 'dist'
    New-Item -ItemType Directory -Force -Path $distDir | Out-Null
    Copy-Item (Join-Path $root 'sonora.ico') (Join-Path $distDir 'sonora.ico') -Force
    $wsh = New-Object -ComObject WScript.Shell
    $s = $wsh.CreateShortcut((Join-Path $distDir 'Sonora Sync.lnk'))
    $s.TargetPath = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
    $s.Arguments = "--app=$url --window-size=1280,800"
    $s.IconLocation = 'sonora.ico,0'
    $s.Description = 'Sonora Sync'
    $s.Save()
    Set-Content -Path (Join-Path $distDir 'Sonora Sync.url') -Value "[InternetShortcut]`r`nURL=$url`r`n" -Encoding ASCII
} catch {}

# 3) Open the player as an Edge app window
Start-Process 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe' -ArgumentList "--app=$url", '--window-size=1280,800'
