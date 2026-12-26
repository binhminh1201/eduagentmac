param(
  [string]$Serial = "",
  [string]$AdbPath = ""
)
$ErrorActionPreference = "Stop"

if (-not $AdbPath) {
  $found = (Get-Command adb -ErrorAction SilentlyContinue)
  if ($found) { $AdbPath = $found.Source }
}
if (-not $AdbPath -or -not (Test-Path $AdbPath)) {
  throw "adb.exe not found. Pass -AdbPath <path-to-adb.exe>."
}

$adbArgs = @()
if ($Serial) { $adbArgs += @("-s", $Serial) }
function Invoke-Adb([string[]]$cmd) { & $AdbPath @adbArgs @cmd }

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$stage = Join-Path $env:TEMP "teacher-pet-cp-stage"
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Path "$stage\static" -Force | Out-Null

Copy-Item "$root\app.py","$root\config.py","$root\db.py","$root\tutor.py","$root\requirements.txt","$root\termux-setup.sh" $stage
Copy-Item "$root\static\*" "$stage\static\" -Recurse

$sh = (Get-Content "$stage\termux-setup.sh" -Raw) -replace "`r`n", "`n"
[IO.File]::WriteAllText("$stage\termux-setup.sh", $sh, (New-Object System.Text.UTF8Encoding $false))

$installSh = @'
#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
LOG="/sdcard/Download/teacher-pet-cp/setup.log"
exec > >(tee "$LOG") 2>&1
SRC="/sdcard/Download/teacher-pet-cp"
DST="$HOME/teacher-pet-cp"
mkdir -p "$DST/static" "$DST/data"
cp -f "$SRC/app.py" "$SRC/config.py" "$SRC/db.py" "$SRC/tutor.py" "$SRC/requirements.txt" "$SRC/termux-setup.sh" "$DST/"
cp -rf "$SRC/static/"* "$DST/static/"
chmod +x "$DST/termux-setup.sh"
bash "$DST/termux-setup.sh"
'@ -replace "`r`n", "`n"
[IO.File]::WriteAllText("$stage\install.sh", $installSh, (New-Object System.Text.UTF8Encoding $false))

Write-Host "[1/3] Whitelisting Termux background + storage permissions..."
Invoke-Adb @("shell", "dumpsys deviceidle whitelist +com.termux")
Invoke-Adb @("shell", "cmd appops set com.termux RUN_IN_BACKGROUND allow")
Invoke-Adb @("shell", "cmd appops set com.termux RUN_ANY_IN_BACKGROUND allow")
Invoke-Adb @("shell", "cmd appops set com.termux WAKE_LOCK allow")
Invoke-Adb @("shell", "pm grant com.termux android.permission.READ_EXTERNAL_STORAGE 2>/dev/null || true")
Invoke-Adb @("shell", "pm grant com.termux android.permission.WRITE_EXTERNAL_STORAGE 2>/dev/null || true")
Invoke-Adb @("shell", "appops set --uid com.termux MANAGE_EXTERNAL_STORAGE allow 2>/dev/null || true")
Invoke-Adb @("shell", "appops set com.termux MANAGE_EXTERNAL_STORAGE allow 2>/dev/null || true")
Invoke-Adb @("shell", "settings put global settings_enable_monitor_phantom_procs false 2>/dev/null || true")
Invoke-Adb @("shell", "device_config put activity_manager max_phantom_processes 2147483647 2>/dev/null || true")

Write-Host "[2/3] Pushing Control Plane to /sdcard/Download/teacher-pet-cp/ ..."
Invoke-Adb @("shell", "rm -rf /sdcard/Download/teacher-pet-cp && mkdir -p /sdcard/Download/teacher-pet-cp")
Invoke-Adb @("push", "$stage/.", "/sdcard/Download/teacher-pet-cp/")

Write-Host "[3/3] Restarting Termux and launching install.sh ..."
Invoke-Adb @("shell", "am force-stop com.termux")
Start-Sleep -Milliseconds 800
Invoke-Adb @("shell", "am start -n com.termux/.app.TermuxActivity")
Start-Sleep -Seconds 2
Invoke-Adb @("shell", "input text 'bash%s/sdcard/Download/teacher-pet-cp/install.sh'")
Invoke-Adb @("shell", "input keyevent 66")
Write-Host "Launched! Check /sdcard/Download/teacher-pet-cp/setup.log on device."
