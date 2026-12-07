@echo off
rem Dipanggil oleh scheduled task "sqlhc" (lihat service.ps1). Jangan dijalankan manual.
rem Menjalankan server di semua IP (HOST=0.0.0.0) dan menyalakan ulang otomatis kalau node berhenti.
cd /d "%~dp0"
set HOST=0.0.0.0
if not exist logs mkdir logs
set NODE=%~1
if "%NODE%"=="" set NODE=node
:loop
echo [%date% %time%] start>> logs\sqlhc.log
"%NODE%" server.js >> logs\sqlhc.log 2>&1
echo [%date% %time%] node berhenti (exit %errorlevel%), start ulang dalam 10 detik>> logs\sqlhc.log
timeout /t 10 /nobreak > nul
goto loop
