# Kirim kode sqlhc dari mesin ini ke C:\sqlhc di server Prod lewat PowerShell Remoting
# (WinRM, port 5985). Tidak memakai share folder dan tidak butuh internet di Prod.
#
#   .\deploy.ps1                      -> kirim ke 172.18.42.169, C:\sqlhc
#   .\deploy.ps1 -DryRun              -> hanya siapkan paket dan tampilkan isinya
#   .\deploy.ps1 -WithNodeModules     -> ikut kirim node_modules (otomatis jika di Prod belum ada)
#   .\deploy.ps1 -Server NAMA-SERVER -Path D:\sqlhc
#
# Yang TIDAK dikirim (milik masing-masing mesin): config\credentials.json,
# config\confluence.json, data\servers.json, data\plans, .git, _backup, *.zip, *.log, *.bundle.
# File di Prod tidak pernah dihapus, hanya ditimpa dengan versi baru.

param(
    [string]$Server = '172.18.42.169',
    [string]$Path = 'C:\sqlhc',
    [switch]$WithNodeModules,
    [switch]$DryRun,
    [pscredential]$Credential
)

$ErrorActionPreference = 'Stop'
$Source = $PSScriptRoot

if (Get-Command git -ErrorAction SilentlyContinue) {
    $dirty = git -C $Source status --porcelain
    if ($dirty) {
        Write-Host "Peringatan: ada perubahan yang belum di-commit:" -ForegroundColor Yellow
        $dirty | ForEach-Object { Write-Host "  $_" }
    }
    Write-Host ("Versi yang dikirim: " + (git -C $Source log -1 --format='%h %s'))
}

# 1. Sambung ke Prod (dilewati saat DryRun)
$session = $null
if (-not $DryRun) {
    $opts = @{ ComputerName = $Server }
    if ($Credential) { $opts.Credential = $Credential }
    try {
        $session = New-PSSession @opts
    } catch {
        Write-Host "Gagal tersambung ke $Server lewat WinRM: $($_.Exception.Message)" -ForegroundColor Red
        Write-Host "Cek: Enable-PSRemoting di Prod, port 5985 terbuka, dan (jika pakai IP) TrustedHosts di mesin ini."
        exit 1
    }
    $hasModules = Invoke-Command -Session $session -ScriptBlock { param($p) Test-Path (Join-Path $p 'node_modules') } -ArgumentList $Path
    if (-not $hasModules -and -not $WithNodeModules) {
        Write-Host "node_modules belum ada di Prod, ikut dikirim." -ForegroundColor Cyan
        $WithNodeModules = $true
    }
}

# 2. Siapkan paket di folder sementara
$stage = Join-Path $env:TEMP ("sqlhc_deploy_" + [guid]::NewGuid().ToString('N'))
$zip = "$stage.zip"
$excludeDirs = @('.git', '_backup', (Join-Path $Source 'data\plans'))
if (-not $WithNodeModules) { $excludeDirs += (Join-Path $Source 'node_modules') }
$excludeFiles = @('credentials.json', 'confluence.json', 'servers.json', '*.zip', '*.log', '*.bundle')

& robocopy $Source $stage /E /R:1 /W:1 /NP /NFL /NDL /NJH /NJS /XD @excludeDirs /XF @excludeFiles | Out-Null
if ($LASTEXITCODE -ge 8) { Write-Host "Gagal menyiapkan paket (robocopy $LASTEXITCODE)." -ForegroundColor Red; exit 1 }

$files = Get-ChildItem $stage -Recurse -File
$sizeMb = [math]::Round((($files | Measure-Object Length -Sum).Sum) / 1MB, 1)
Write-Host "Paket: $($files.Count) file, $sizeMb MB (node_modules: $([bool]$WithNodeModules))"

if ($DryRun) {
    Get-ChildItem $stage -Name | ForEach-Object { Write-Host "  $_" }
    Remove-Item $stage -Recurse -Force
    Write-Host "DRY RUN: tidak ada yang dikirim ke $Server." -ForegroundColor Cyan
    exit 0
}

Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -Force
Remove-Item $stage -Recurse -Force

# 3. Kirim dan ekstrak di Prod
try {
    $remoteZip = Invoke-Command -Session $session -ScriptBlock { Join-Path $env:TEMP 'sqlhc_deploy.zip' }
    Write-Host "Mengirim ke ${Server}:$Path ..."
    Copy-Item -Path $zip -Destination $remoteZip -ToSession $session -Force
    Invoke-Command -Session $session -ScriptBlock {
        param($z, $p)
        if (-not (Test-Path $p)) { New-Item -ItemType Directory -Path $p | Out-Null }
        Expand-Archive -Path $z -DestinationPath $p -Force
        Remove-Item $z -Force
    } -ArgumentList $remoteZip, $Path
} finally {
    Remove-Item $zip -Force -ErrorAction SilentlyContinue
    Remove-PSSession $session
}

Write-Host "Selesai. Restart aplikasi sqlhc di Prod supaya versi baru dipakai." -ForegroundColor Green
