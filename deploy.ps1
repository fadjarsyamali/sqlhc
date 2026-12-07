# Siapkan versi baru sqlhc untuk server Prod.
#
# Mode default (PC kantor tidak bisa konek langsung ke Prod):
#   .\deploy.ps1                    -> buat C:\sqlhc\sqlhc_deploy.zip (hanya kode)
#   .\deploy.ps1 -WithNodeModules   -> zip ikut berisi node_modules (untuk pertama kali)
#   Lalu copy-paste SATU file zip itu ke Prod (misal lewat Remote Desktop),
#   klik kanan > Extract All > tujuan C:\sqlhc, centang timpa file. Restart aplikasi.
#
# Mode langsung (hanya jika WinRM ke Prod bisa):
#   .\deploy.ps1 -Remote [-Server 172.18.42.169] [-Path C:\sqlhc]
#
#   -DryRun  -> hanya tampilkan isi paket
#
# Yang TIDAK pernah ikut (milik masing-masing mesin): config\credentials.json,
# config\confluence.json, data\servers.json, data\plans, .git, _backup, *.zip, *.log, *.bundle.
# Jadi extract di Prod aman: config dan data di sana tidak tertimpa, dan tidak ada file yang dihapus.

param(
    [switch]$Remote,
    [string]$Server = '172.18.42.169',
    [string]$Path = 'C:\sqlhc',
    [switch]$WithNodeModules,
    [switch]$DryRun,
    [pscredential]$Credential
)

$ErrorActionPreference = 'Stop'
$Source = $PSScriptRoot
$OutZip = Join-Path $Source 'sqlhc_deploy.zip'

if (Get-Command git -ErrorAction SilentlyContinue) {
    $dirty = git -C $Source status --porcelain
    if ($dirty) {
        Write-Host "Peringatan: ada perubahan yang belum di-commit:" -ForegroundColor Yellow
        $dirty | ForEach-Object { Write-Host "  $_" }
    }
    Write-Host ("Versi: " + (git -C $Source log -1 --format='%h %s'))
}

# 1. Mode langsung: sambung ke Prod dulu
$session = $null
if ($Remote -and -not $DryRun) {
    $opts = @{ ComputerName = $Server }
    if ($Credential) { $opts.Credential = $Credential }
    try {
        $session = New-PSSession @opts
    } catch {
        Write-Host "Gagal tersambung ke $Server lewat WinRM: $($_.Exception.Message)" -ForegroundColor Red
        Write-Host "Pakai mode default saja: .\deploy.ps1 (buat zip, lalu copy-paste ke Prod)."
        exit 1
    }
    $hasModules = Invoke-Command -Session $session -ScriptBlock { param($p) Test-Path (Join-Path $p 'node_modules') } -ArgumentList $Path
    if (-not $hasModules) { Write-Host "node_modules belum ada di Prod, ikut dikirim." -ForegroundColor Cyan; $WithNodeModules = $true }
}

# 2. Siapkan paket
$stage = Join-Path $env:TEMP ("sqlhc_deploy_" + [guid]::NewGuid().ToString('N'))
$excludeDirs = @('.git', '_backup', (Join-Path $Source 'data\plans'), (Join-Path $Source 'logs'))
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
    Write-Host "DRY RUN: tidak ada zip yang dibuat atau dikirim." -ForegroundColor Cyan
    exit 0
}

if (Test-Path $OutZip) { Remove-Item $OutZip -Force }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $OutZip
Remove-Item $stage -Recurse -Force

if (-not $Remote) {
    $zipMb = [math]::Round((Get-Item $OutZip).Length / 1MB, 1)
    Write-Host ""
    Write-Host "Siap: $OutZip ($zipMb MB)" -ForegroundColor Green
    Write-Host "Langkah di Prod: paste zip ini, klik kanan > Extract All > tujuan $Path, timpa file yang ada, lalu restart aplikasi."
    exit 0
}

# 3. Mode langsung: kirim dan ekstrak di Prod
try {
    $remoteZip = Invoke-Command -Session $session -ScriptBlock { Join-Path $env:TEMP 'sqlhc_deploy.zip' }
    Write-Host "Mengirim ke ${Server}:$Path ..."
    Copy-Item -Path $OutZip -Destination $remoteZip -ToSession $session -Force
    Invoke-Command -Session $session -ScriptBlock {
        param($z, $p)
        if (-not (Test-Path $p)) { New-Item -ItemType Directory -Path $p | Out-Null }
        Expand-Archive -Path $z -DestinationPath $p -Force
        Remove-Item $z -Force
    } -ArgumentList $remoteZip, $Path
} finally {
    Remove-PSSession $session
}
Write-Host "Selesai. Restart aplikasi sqlhc di Prod supaya versi baru dipakai." -ForegroundColor Green
