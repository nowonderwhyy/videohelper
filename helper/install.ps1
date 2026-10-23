# Registers the VideoHelper local download engine with Chrome, Brave, Edge and Chromium.
# Safe to run again at any time (for example after moving this folder or updating Python).
param(
    [switch]$NonInteractive  # never prompt (used by automated setup)
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$hostName = 'com.videohelper.local'
$extensionId = 'hnejadaodcnkahenemklkdhhimpaeing'

function Write-Step($msg) { Write-Host "  - $msg" }
function Write-Ok($msg) { Write-Host "  [ok] $msg" -ForegroundColor Green }
function Write-Warn($msg) { Write-Host "  [!] $msg" -ForegroundColor Yellow }
function Write-Utf8NoBom($path, $text) {
    [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding $false))
}

Write-Host ''
Write-Host 'VideoHelper - local helper setup' -ForegroundColor Cyan
Write-Host '================================'

# ---- Python with yt-dlp ---------------------------------------------------

function Test-PythonExe($exe) {
    if (-not $exe -or -not (Test-Path $exe)) { return $false }
    try {
        & $exe -c "import sys; assert sys.version_info >= (3, 9)" 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } catch { return $false }
}
function Test-YtDlp($exe) {
    try {
        & $exe -c "import yt_dlp" 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } catch { return $false }
}

$candidates = New-Object System.Collections.Generic.List[string]
$candidates.Add("$env:LOCALAPPDATA\Programs\Python\Python312\python.exe")
try {
    $pyList = & py -0p 2>$null
    foreach ($line in $pyList) {
        if ($line -match '([A-Za-z]:\\[^*]+?python\.exe)') { $candidates.Add($Matches[1].Trim()) }
    }
} catch {}
foreach ($v in '313', '311', '310') { $candidates.Add("$env:LOCALAPPDATA\Programs\Python\Python$v\python.exe") }
try {
    Get-Command python -All -ErrorAction SilentlyContinue | ForEach-Object {
        if ($_.Source -notlike '*WindowsApps*') { $candidates.Add($_.Source) }
    }
} catch {}

$python = $null
$pythonWithoutYtDlp = $null
foreach ($c in ($candidates | Select-Object -Unique)) {
    if (-not (Test-PythonExe $c)) { continue }
    if (Test-YtDlp $c) { $python = (Resolve-Path $c).Path; break }
    if (-not $pythonWithoutYtDlp) { $pythonWithoutYtDlp = (Resolve-Path $c).Path }
}

if (-not $python -and $pythonWithoutYtDlp) {
    Write-Warn "Python found at $pythonWithoutYtDlp but yt-dlp is not installed for it."
    $answer = 'n'
    if (-not $NonInteractive) { $answer = Read-Host '    Install yt-dlp now with pip? [Y/n]' }
    if (-not $NonInteractive -and ($answer -eq '' -or $answer -match '^[Yy]')) {
        & $pythonWithoutYtDlp -m pip install -U yt-dlp
        if (Test-YtDlp $pythonWithoutYtDlp) { $python = $pythonWithoutYtDlp }
    }
}
if (-not $python) {
    Write-Host ''
    Write-Host '  Python 3.9+ with yt-dlp is required.' -ForegroundColor Red
    Write-Host '  Install Python from https://www.python.org/downloads/ then run:  python -m pip install -U yt-dlp'
    Write-Host '  and run this installer again.'
    exit 1
}
$ytdlpVersion = (& $python -m yt_dlp --version 2>$null | Select-Object -First 1)
Write-Ok "Python: $python  (yt-dlp $ytdlpVersion)"

# ---- ffmpeg ------------------------------------------------------------------

$ffmpeg = $null
foreach ($c in @(
        (Get-Command ffmpeg -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source),
        "$env:USERPROFILE\bin\ffmpeg.exe",
        "$env:LOCALAPPDATA\Microsoft\WinGet\Links\ffmpeg.exe",
        'C:\ffmpeg\bin\ffmpeg.exe',
        "$env:ProgramFiles\ffmpeg\bin\ffmpeg.exe")) {
    if ($c -and (Test-Path $c)) { $ffmpeg = (Resolve-Path $c).Path; break }
}
if ($ffmpeg) {
    $ffDir = Split-Path -Parent $ffmpeg
    if (-not (Test-Path (Join-Path $ffDir 'ffprobe.exe'))) { Write-Warn "ffprobe.exe not found next to ffmpeg.exe (re-encode progress will be less precise)." }
    Write-Ok "ffmpeg: $ffmpeg"
} else {
    $ffDir = $null
    Write-Warn 'ffmpeg not found. HLS/DASH merging, audio extraction, previews and live recording need it.'
    Write-Warn 'Install it with:  winget install Gyan.FFmpeg   then run this installer again.'
}

# ---- JavaScript runtime (YouTube) ---------------------------------------------

function Find-Tool($name, $extra) {
    $c = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
    if ($c -and (Test-Path $c)) { return (Resolve-Path $c).Path }
    foreach ($e in $extra) { if ($e -and (Test-Path $e)) { return (Resolve-Path $e).Path } }
    return $null
}
$deno = Find-Tool 'deno' @("$env:USERPROFILE\.deno\bin\deno.exe")
$node = Find-Tool 'node' @("$env:ProgramFiles\nodejs\node.exe")
$bun = Find-Tool 'bun' @("$env:USERPROFILE\.bun\bin\bun.exe")
if ($deno -or $node -or $bun) {
    Write-Ok ("JavaScript runtime for YouTube: " + (@($deno, $node, $bun) | Where-Object { $_ } | Select-Object -First 1))
} else {
    Write-Warn 'No JavaScript runtime (deno/node/bun) found. YouTube downloads may fail. Install Node.js or Deno.'
}

# ---- aria2c (optional: faster downloads over several connections) -------------

$aria2c = Find-Tool 'aria2c' @(
    "$env:LOCALAPPDATA\Microsoft\WinGet\Links\aria2c.exe",
    (Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\aria2.aria2_*\*\aria2c.exe" -ErrorAction SilentlyContinue | Select-Object -Last 1 -ExpandProperty FullName),
    "$env:USERPROFILE\scoop\shims\aria2c.exe",
    "$env:ProgramData\chocolatey\bin\aria2c.exe",
    "$env:USERPROFILE\bin\aria2c.exe")
if ($aria2c) {
    Write-Ok "aria2c (faster downloads): $aria2c"
} else {
    Write-Step 'aria2c not found (optional). For faster downloads run:  winget install aria2.aria2'
}

# ---- Write config, launcher and manifest -------------------------------------

$config = [ordered]@{
    python     = $python
    ffmpeg_dir = $ffDir
    node       = $node
    deno       = $deno
    bun        = $bun
    aria2c     = $aria2c
}
Write-Utf8NoBom (Join-Path $here 'config.json') ($config | ConvertTo-Json)

$hostScript = Join-Path $here 'videohelper_host.py'
if (-not (Test-Path $hostScript)) { throw "videohelper_host.py is missing from $here" }

$batPath = Join-Path $here 'videohelper_host.bat'
$bat = "@echo off`r`n`"$python`" -u `"%~dp0videohelper_host.py`" %*`r`n"
$oem = [System.Text.Encoding]::GetEncoding([System.Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)
[System.IO.File]::WriteAllText($batPath, $bat, $oem)

$manifestPath = Join-Path $here "$hostName.json"
$manifest = [ordered]@{
    name            = $hostName
    description     = 'VideoHelper local download engine (yt-dlp + ffmpeg)'
    path            = $batPath
    type            = 'stdio'
    allowed_origins = @("chrome-extension://$extensionId/")
}
Write-Utf8NoBom $manifestPath ($manifest | ConvertTo-Json)
Write-Ok "Host manifest: $manifestPath"

# ---- Register with browsers ----------------------------------------------------

$browsers = [ordered]@{
    'Google Chrome' = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts'
    'Brave'         = 'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts'
    'Microsoft Edge'= 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts'
    'Chromium'      = 'HKCU:\Software\Chromium\NativeMessagingHosts'
}
foreach ($b in $browsers.GetEnumerator()) {
    $key = Join-Path $b.Value $hostName
    New-Item -Path $key -Force | Out-Null
    Set-Item -Path $key -Value $manifestPath
    Write-Ok "Registered for $($b.Key)"
}

# ---- Self test -------------------------------------------------------------------

Write-Step 'Testing the helper...'
try {
    # Talk to the host exactly like the browser does (framed JSON over the .bat's stdio).
    # Done in Python because .NET Framework pipes can prepend a byte-order mark.
    $selfTest = @'
import json, struct, subprocess, sys
p = subprocess.Popen(['cmd.exe', '/d', '/c', sys.argv[1]], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                     creationflags=0x08000000)
req = json.dumps(dict(id=1, cmd='hello')).encode()
p.stdin.write(struct.pack('<I', len(req)) + req); p.stdin.flush()
n = struct.unpack('<I', p.stdout.read(4))[0]
data = p.stdout.read(n)
p.stdin.close(); p.wait(timeout=15)
sys.stdout.write(data.decode('utf-8'))
'@
    # Run from a temp file: Windows PowerShell mangles quotes in inline native arguments.
    $testFile = Join-Path ([System.IO.Path]::GetTempPath()) 'videohelper_selftest.py'
    Write-Utf8NoBom $testFile $selfTest
    try { $json = & $python $testFile $batPath } finally { Remove-Item $testFile -ErrorAction SilentlyContinue }
    $resp = ($json -join "`n") | ConvertFrom-Json
    if ($resp.ok) {
        Write-Ok ("Helper answered: host $($resp.result.host_version), yt-dlp $($resp.result.ytdlp_version), ffmpeg $($resp.result.ffmpeg_version)")
        Write-Ok ("Default download folder: $($resp.result.default_download_dir)")
    } else {
        Write-Warn "Helper answered with an error: $($resp.error)"
    }
} catch {
    Write-Warn "Self test failed: $_"
}

Write-Host ''
Write-Host 'Done. Reload the VideoHelper extension (or restart the browser) to connect.' -ForegroundColor Cyan
Write-Host "Logs: $env:LOCALAPPDATA\VideoHelper\host.log"
Write-Host ''
