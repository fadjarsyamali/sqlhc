<#
  Menjalankan sqlhc sebagai Windows service lewat NSSM (terlihat di services.msc
  dengan nama "sqlhc"). Startup Automatic, akun LocalSystem, listen di semua IP
  (HOST=0.0.0.0), NSSM menyalakan ulang node kalau berhenti. Tidak butuh internet.

  Jalankan di PowerShell "Run as Administrator", dari C:\sqlhc:
    powershell -ExecutionPolicy Bypass -File .\service.ps1 -Install
    powershell -ExecutionPolicy Bypass -File .\service.ps1 -Restart     # setelah deploy versi baru
    ... -Stop | -Start | -Status (default) | -Uninstall

  Lokasi NSSM default C:\nssm\win64\nssm.exe (ubah dengan -Nssm).
  Log: C:\sqlhc\logs\sqlhc.log (dirotasi otomatis per 10 MB).
#>
[CmdletBinding(DefaultParameterSetName = 'Status')]
param(
    [Parameter(ParameterSetName = 'Install')][switch]$Install,
    [Parameter(ParameterSetName = 'Uninstall')][switch]$Uninstall,
    [Parameter(ParameterSetName = 'Start')][switch]$Start,
    [Parameter(ParameterSetName = 'Stop')][switch]$Stop,
    [Parameter(ParameterSetName = 'Restart')][switch]$Restart,
    [Parameter(ParameterSetName = 'Status')][switch]$Status,
    [string]$Nssm = 'C:\nssm\win64\nssm.exe',
    [int]$Port = 3000
)

$ErrorActionPreference = 'Stop'
$Name = 'sqlhc'
$Root = $PSScriptRoot
$LogDir = Join-Path $Root 'logs'
$Log = Join-Path $LogDir 'sqlhc.log'

function Test-Admin {
    $id = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    $id.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Invoke-Nssm {
    & $Nssm @args | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "nssm $($args -join ' ') gagal (exit $LASTEXITCODE)" }
}

function Show-Status {
    $svc = Get-Service -Name $Name -ErrorAction SilentlyContinue
    if (-not $svc) { Write-Host "Service sqlhc belum dipasang. Jalankan: .\service.ps1 -Install" -ForegroundColor Yellow; return }
    Write-Host ("Service : {0} ({1}, startup {2})" -f $svc.Name, $svc.Status, $svc.StartType)
    $listen = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object LocalPort -eq $Port
    if ($listen) {
        Write-Host ("Listen  : " + (($listen | ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" }) -join ', ')) -ForegroundColor Green
    } else {
        Write-Host "Listen  : port $Port belum terbuka (lihat $Log)" -ForegroundColor Yellow
    }
    if (Test-Path $Log) { Write-Host 'Log terakhir:'; Get-Content $Log -Tail 5 | ForEach-Object { Write-Host "  $_" } }
}

function Wait-Status([string]$want) {
    for ($i = 0; $i -lt 20; $i++) {
        $s = (Get-Service -Name $Name -ErrorAction SilentlyContinue).Status
        if ("$s" -eq $want) { return }
        Start-Sleep -Milliseconds 500
    }
}

if ($PSCmdlet.ParameterSetName -ne 'Status' -and -not (Test-Admin)) {
    Write-Host 'Jalankan PowerShell sebagai Administrator.' -ForegroundColor Red; exit 1
}
if ($PSCmdlet.ParameterSetName -in 'Install', 'Uninstall' -and -not (Test-Path $Nssm)) {
    Write-Host "nssm.exe tidak ditemukan di $Nssm (pakai -Nssm <path>)." -ForegroundColor Red; exit 1
}

switch ($PSCmdlet.ParameterSetName) {
    'Install' {
        $node = (Get-Command node -ErrorAction SilentlyContinue).Source
        if (-not $node) { Write-Host 'node.exe tidak ditemukan di PATH. Install Node.js dulu.' -ForegroundColor Red; exit 1 }
        if (-not (Test-Path (Join-Path $Root 'node_modules'))) { Write-Host 'Folder node_modules belum ada (deploy dengan -WithNodeModules atau npm install).' -ForegroundColor Red; exit 1 }
        if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory $LogDir | Out-Null }

        # Bersihkan versi lama (scheduled task sqlhc dari service.ps1 sebelumnya).
        if (Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue) {
            Stop-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskName $Name -Confirm:$false
            Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object { $_.CommandLine -like '*run-service.cmd*' } |
                ForEach-Object { Get-CimInstance Win32_Process -Filter "ParentProcessId=$($_.ProcessId)" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
            Write-Host 'Scheduled task sqlhc lama dihapus.'
        }

        if (Get-Service -Name $Name -ErrorAction SilentlyContinue) { Stop-Service -Name $Name -Force -ErrorAction SilentlyContinue }
        # node lain (npm run start:lan, sisa scheduled task) yang masih memegang port akan membuat service gagal start.
        Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
            $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue
            if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $p.Id -Force; Write-Host "node lama (PID $($p.Id)) di port $Port dihentikan." }
            elseif ($p) { Write-Host "Port $Port dipakai $($p.ProcessName) (PID $($p.Id)); hentikan dulu." -ForegroundColor Red; exit 1 }
        }
        Start-Sleep -Seconds 1

        if (Get-Service -Name $Name -ErrorAction SilentlyContinue) {
            Invoke-Nssm set $Name Application $node
            Invoke-Nssm set $Name AppParameters server.js
        } else {
            Invoke-Nssm install $Name $node server.js
        }
        Invoke-Nssm set $Name AppDirectory $Root
        Invoke-Nssm set $Name AppEnvironmentExtra "HOST=0.0.0.0" "PORT=$Port"
        Invoke-Nssm set $Name DisplayName 'SQL Server Health Check (sqlhc)'
        Invoke-Nssm set $Name Description "SQL Server Health Check dari $Root, port $Port di semua IP."
        Invoke-Nssm set $Name Start SERVICE_AUTO_START
        Invoke-Nssm set $Name ObjectName LocalSystem
        Invoke-Nssm set $Name AppExit Default Restart
        Invoke-Nssm set $Name AppRestartDelay 5000
        Invoke-Nssm set $Name AppStdout $Log
        Invoke-Nssm set $Name AppStderr $Log
        Invoke-Nssm set $Name AppRotateFiles 1
        Invoke-Nssm set $Name AppRotateOnline 1
        Invoke-Nssm set $Name AppRotateBytes 10485760

        if (-not (Get-NetFirewallRule -DisplayName "sqlhc TCP $Port" -ErrorAction SilentlyContinue)) {
            New-NetFirewallRule -DisplayName "sqlhc TCP $Port" -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow | Out-Null
            Write-Host "Firewall: inbound TCP $Port dibuka."
        }

        Start-Service -Name $Name
        Wait-Status 'Running'; Start-Sleep -Seconds 2
        Write-Host 'Service sqlhc terpasang (lihat services.msc), startup Automatic.' -ForegroundColor Green
        Show-Status
    }
    'Uninstall' {
        if (Get-Service -Name $Name -ErrorAction SilentlyContinue) {
            Stop-Service -Name $Name -Force -ErrorAction SilentlyContinue
            Invoke-Nssm remove $Name confirm
        }
        Get-NetFirewallRule -DisplayName 'sqlhc TCP *' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
        Write-Host 'Service sqlhc dihapus.'
    }
    'Start'   { Start-Service -Name $Name; Wait-Status 'Running'; Start-Sleep -Seconds 2; Show-Status }
    'Stop'    { Stop-Service -Name $Name -Force; Show-Status }
    'Restart' { Restart-Service -Name $Name -Force; Wait-Status 'Running'; Start-Sleep -Seconds 2; Show-Status }
    default   { Show-Status }
}
