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
    Start-Process node -ArgumentList 'server.mjs' -WorkingDirectory $root -WindowStyle Hidden
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 500
        if (Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue) { break }
    }
}

# 2) Serveo tunnel (skip if an ssh-to-serveo process already runs)
$url = 'https://sonora-sync.serveousercontent.com'
$sshRunning = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'ssh.exe' -and $_.CommandLine -match 'serveo\.net' }
if (-not $sshRunning) {
    $key = Join-Path $env:USERPROFILE '.ssh\sonora_serveo'
    $log = Join-Path $root 'data\tunnel.log'
    Remove-Item $log -Force -ErrorAction SilentlyContinue
    Start-Process ssh -ArgumentList @('-i', $key, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ServerAliveInterval=30', '-R', 'sonora-sync:80:localhost:8787', 'serveo.net') -WorkingDirectory $root -RedirectStandardOutput $log -RedirectStandardError (Join-Path $root 'data\tunnel.err.log') -WindowStyle Hidden
    for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-Path $log) {
            $raw = Get-Content $log -Raw -ErrorAction SilentlyContinue
            if ($raw -match 'https://[A-Za-z0-9.-]+\.serveousercontent\.com') { $url = $Matches[0]; break }
        }
    }
}

Set-Content -Path (Join-Path $root 'data\current-url.txt') -Value $url -Encoding ASCII

# 3) Open the player as an Edge app window
Start-Process 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe' -ArgumentList "--app=$url", '--window-size=1280,800'
