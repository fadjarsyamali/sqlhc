@echo off
rem Menjalankan service.ps1 tanpa mengubah execution policy Windows. Contoh: service.cmd -Restart
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0service.ps1" %*
