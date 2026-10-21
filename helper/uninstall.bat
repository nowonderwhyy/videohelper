@echo off
rem Unregisters the VideoHelper local helper. Only removes VideoHelper's own registry entries.
setlocal
set NAME=com.videohelper.local
for %%K in (
  "HKCU\Software\Google\Chrome\NativeMessagingHosts\%NAME%"
  "HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\%NAME%"
  "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\%NAME%"
  "HKCU\Software\Chromium\NativeMessagingHosts\%NAME%"
) do (
  reg delete %%K /f >nul 2>&1 && echo   removed %%~K
)
echo.
echo VideoHelper helper unregistered. You can delete this folder now if you like.
echo.
pause
