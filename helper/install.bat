@echo off
rem Double-click to register the VideoHelper local helper with Chrome, Brave and Edge.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
echo.
pause
