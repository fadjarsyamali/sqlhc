<#
  Menjalankan sqlhc sebagai "service": scheduled task bernama sqlhc yang jalan
  saat Windows start (akun SYSTEM), tanpa perlu login dan tanpa jendela cmd.
  Tidak butuh internet atau tool tambahan (cocok untuk Prod).

  Jalankan di PowerShell "Run as Administrator", dari C:\sqlhc:
    .\service.ps1 -Install     # pasang + buka firewall TCP 3000 + start
    .\service.ps1 -Restart     # setelah deploy versi baru
    .\service.ps1 -Stop
    .\service.ps1 -Start
    .\service.ps1 -Status      # default
    .\service.ps1 -Uninstall

  Log: C:\sqlhc\logs\sqlhc.log
#>
[CmdletBinding(DefaultParameterSetName = 'Status')]
param(
    [Parameter(ParameterSetName = 'Install')][switch]$Install,
    [Parameter(ParameterSetName = 'Uninstall')][switch]$Uninstall,
    [Parameter(ParameterSetName = 'Start')][switch]$Start,
    [Parameter(ParameterSetName = 'Stop')][switch]$Stop,
    [Parameter(ParameterSetName = 'Restart')][switch]$Restart,
    [Parameter(ParameterSetName = 'Status')][switch]$Status,
    [int]$Port = 3000
)

$ErrorActionPreference = 'Stop'
$TaskName = 'sqlhc'
$Root = $PSScriptRoot
$Runner = Join-Path $Root 'run-service.cmd'

function Test-Admin {
    $id = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    $id.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Stop-SqlhcNode {
    # Hentikan task (cmd loop) lalu proses node server.js milik folder ini.
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    }
    $procs = Get-CimInstance Win32_Process -Filter "Name='cmd.exe' OR Name='node.exe'"
    $loops = @($procs | Where-Object { $_.Name -eq 'cmd.exe' -and $_.CommandLine -like '*run-service.cmd*' })
    $nodes = @($procs | Where-Object { $_.Name -eq 'node.exe' -and $loops.ProcessId -contains $_.ParentProcessId })
    foreach ($p in ($loops + $nodes)) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop } catch {} }
    Start-Sleep -Seconds 1
}

function Show-Status {
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $t) { Write-Host "Service sqlhc belum dipasang. Jalankan: .\service.ps1 -Install" -ForegroundColor Yellow; return }
    $listen = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object LocalPort -eq $Port
    Write-Host ("Task    : {0} ({1})" -f $t.TaskName, $t.State)
    if ($listen) {
        $addr = ($listen | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" }) -join ', '
        Write-Host "Listen  : $addr" -ForegroundColor Green
    } else {
        Write-Host "Listen  : port $Port belum terbuka (lihat logs\sqlhc.log)" -ForegroundColor Yellow
    }
    $log = Join-Path $Root 'logs\sqlhc.log'
    if (Test-Path $log) { Write-Host "Log terakhir:"; Get-Content $log -Tail 5 | ForEach-Object { Write-Host "  $_" } }
}

if ($PSCmdlet.ParameterSetName -ne 'Status' -and -not (Test-Admin)) {
    Write-Host 'Jalankan PowerShell sebagai Administrator.' -ForegroundColor Red; exit 1
}

switch ($PSCmdlet.ParameterSetName) {
    'Install' {
        $node = (Get-Command node -ErrorAction SilentlyContinue).Source
        if (-not $node) { Write-Host 'node.exe tidak ditemukan di PATH. Install Node.js dulu.' -ForegroundColor Red; exit 1 }
        if (-not (Test-Path (Join-Path $Root 'node_modules'))) { Write-Host 'Folder node_modules belum ada (deploy dengan -WithNodeModules atau npm install).' -ForegroundColor Red; exit 1 }

        Stop-SqlhcNode
        $action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"`"$Runner`" `"$node`"`"" -WorkingDirectory $Root
        $trigger = New-ScheduledTaskTrigger -AtStartup
        $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
            -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
            -MultipleInstances IgnoreNew -StartWhenAvailable
        Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal `
            -Settings $settings -Description 'SQL Server Health Check (C:\sqlhc), port 3000 di semua IP' -Force | Out-Null

        if (-not (Get-NetFirewallRule -DisplayName "sqlhc TCP $Port" -ErrorAction SilentlyContinue)) {
            New-NetFirewallRule -DisplayName "sqlhc TCP $Port" -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow | Out-Null
            Write-Host "Firewall: inbound TCP $Port dibuka."
        }

        Start-ScheduledTask -TaskName $TaskName
        Start-Sleep -Seconds 4
        Write-Host "Service sqlhc terpasang dan jalan otomatis setiap Windows start." -ForegroundColor Green
        Show-Status
    }
    'Uninstall' {
        Stop-SqlhcNode
        if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
            Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        }
        Get-NetFirewallRule -DisplayName "sqlhc TCP *" -ErrorAction SilentlyContinue | Remove-NetFirewallRule
        Write-Host 'Service sqlhc dihapus.'
    }
    'Start'   { Start-ScheduledTask -TaskName $TaskName; Start-Sleep -Seconds 4; Show-Status }
    'Stop'    { Stop-SqlhcNode; Write-Host 'sqlhc dihentikan.'; Show-Status }
    'Restart' { Stop-SqlhcNode; Start-ScheduledTask -TaskName $TaskName; Start-Sleep -Seconds 4; Show-Status }
    default   { Show-Status }
}
