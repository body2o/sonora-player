# Sonora Sync stopper (hidden): stops the local Node server and the Serveo tunnel.
$targets = Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -eq 'node.exe' -and $_.CommandLine -match 'server\.mjs') -or
    ($_.Name -eq 'pinggy.exe') -or
    ($_.Name -eq 'ssh.exe' -and $_.CommandLine -match 'serveo\.net')
}
foreach ($t in $targets) {
    Stop-Process -Id $t.ProcessId -Force -ErrorAction SilentlyContinue
}
