@echo off
rem Menjalankan deploy.ps1 tanpa mengubah execution policy Windows.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy.ps1" %*
