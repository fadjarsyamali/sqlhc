# Salin kode sqlhc dari mesin ini ke server Prod (tanpa internet di Prod).
#
#   .\deploy.ps1            -> salin sungguhan
#   .\deploy.ps1 -DryRun    -> hanya tampilkan apa yang akan disalin
#   .\deploy.ps1 -Target \\server\D$\sqlhc   -> tujuan lain
#
# Yang TIDAK disalin (milik masing-masing mesin): config\credentials.json,
# config\confluence.json, data\servers.json, data\plans, .git, _backup, *.zip, *.log.
# node_modules IKUT disalin karena Prod tidak bisa menjalankan npm install.
# File di Prod tidak pernah dihapus (tidak memakai /MIR).

param(
    [string]$Target = '\\172.18.42.169\C$\sqlhc',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$Source = $PSScriptRoot

if (-not (Test-Path $Target)) {
    Write-Host "Tujuan $Target tidak bisa diakses. Cek share C$ / hak akses / VPN." -ForegroundColor Red
    exit 1
}

if (Get-Command git -ErrorAction SilentlyContinue) {
    $dirty = git -C $Source status --porcelain
    if ($dirty) {
        Write-Host "Peringatan: ada perubahan yang belum di-commit:" -ForegroundColor Yellow
        $dirty | ForEach-Object { Write-Host "  $_" }
    }
    $ver = git -C $Source log -1 --format='%h %s'
    Write-Host "Versi yang dikirim: $ver"
}

$excludeDirs  = @('.git', '_backup', (Join-Path $Source 'data\plans'))
$excludeFiles = @('credentials.json', 'confluence.json', 'servers.json', '*.zip', '*.log', 'deploy.ps1')

$robocopyArgs = @($Source, $Target, '/E', '/R:2', '/W:2', '/NP', '/NDL', '/XD') + $excludeDirs + @('/XF') + $excludeFiles
if ($DryRun) { $robocopyArgs += '/L'; Write-Host "DRY RUN: tidak ada file yang disalin." -ForegroundColor Cyan }

& robocopy @robocopyArgs
$code = $LASTEXITCODE

if ($code -ge 8) {
    Write-Host "Robocopy gagal (kode $code)." -ForegroundColor Red
    exit $code
}

Write-Host ""
Write-Host "Selesai (kode robocopy $code, di bawah 8 berarti sukses)." -ForegroundColor Green
if (-not $DryRun) {
    Write-Host "Restart aplikasi sqlhc di Prod supaya versi baru dipakai."
}
exit 0
