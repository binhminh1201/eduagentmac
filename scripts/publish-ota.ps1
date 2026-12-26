param(
  [string]$Version = "",
  [string]$Notes = "",
  [string]$MinFullVersion = "0.2.3",
  [string]$ServerUrl = "",
  [string]$AdminKey = "",
  [switch]$NoUpload
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$PkgPath = Join-Path $Root "package.json"
$Pkg = Get-Content $PkgPath -Raw -Encoding UTF8 | ConvertFrom-Json

if (-not $Version) { $Version = [string]$Pkg.version }
if (-not $ServerUrl) {
  $AuthJsPath = Join-Path $Root "src\auth.js"
  if (Test-Path $AuthJsPath) {
    $AuthJsRaw = Get-Content $AuthJsPath -Raw -Encoding UTF8
    if ($AuthJsRaw -match 'DEFAULT_SERVER_URL\s*=\s*"([^"]+)"') {
      $ServerUrl = $Matches[1]
    }
  }
}
$ServerUrl = $ServerUrl.TrimEnd("/")

if (-not $AdminKey) {
  $KeyFile = Join-Path $Root "control-plane\data\.admin_key"
  if (Test-Path $KeyFile) { $AdminKey = (Get-Content $KeyFile -Raw).Trim() }
}

$AsarBin = Join-Path $Root "node_modules\.bin\asar.cmd"
if (-not (Test-Path $AsarBin)) {
  throw "Không tìm thấy asar.cmd tại $AsarBin. Chạy npm install trước."
}

$StageRoot = Join-Path $env:TEMP "teacher-pet-ota-build-$Version"
$AppSrcStage = Join-Path $StageRoot "app-src"
$PatchStage = Join-Path $StageRoot "patch"
if (Test-Path $StageRoot) { Remove-Item -Recurse -Force $StageRoot }
New-Item -ItemType Directory -Path "$AppSrcStage\src", "$PatchStage\workspace-seed\.assistant\lib" -Force | Out-Null

# 1. Stage app.asar contents (package.json + src/** excluding voice_worker.py & __pycache__)
$PkgCopy = Get-Content $PkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$PkgCopy.version = $Version
[IO.File]::WriteAllText((Join-Path $AppSrcStage "package.json"), ($PkgCopy | ConvertTo-Json -Depth 12), (New-Object System.Text.UTF8Encoding $false))

Copy-Item -Path (Join-Path $Root "src\*") -Destination (Join-Path $AppSrcStage "src") -Recurse -Force
Get-ChildItem -Path (Join-Path $AppSrcStage "src") -Recurse -Directory -Filter "__pycache__" | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -Path (Join-Path $AppSrcStage "src\voice_worker.py") -Force -ErrorAction SilentlyContinue
Remove-Item -Path (Join-Path $AppSrcStage "src\screen_worker.py") -Force -ErrorAction SilentlyContinue

$AsarOut = Join-Path $PatchStage "app.asar"
& $AsarBin pack $AppSrcStage $AsarOut
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $AsarOut)) {
  throw "Đóng gói app.asar thất bại."
}

# 2. Add voice_worker.py, screen_worker.py + system workspace files (NEVER user_state.yaml / ui_config.json / auth.dat)
Copy-Item -LiteralPath (Join-Path $Root "src\voice_worker.py") -Destination (Join-Path $PatchStage "voice_worker.py") -Force
if (Test-Path (Join-Path $Root "src\screen_worker.py")) {
  Copy-Item -LiteralPath (Join-Path $Root "src\screen_worker.py") -Destination (Join-Path $PatchStage "screen_worker.py") -Force
}
Copy-Item -LiteralPath (Join-Path $Root "workspace\AGENTS.md") -Destination (Join-Path $PatchStage "workspace-seed\AGENTS.md") -Force
Copy-Item -LiteralPath (Join-Path $Root "workspace\.assistant\sky_actions.json") -Destination (Join-Path $PatchStage "workspace-seed\.assistant\sky_actions.json") -Force
Copy-Item -LiteralPath (Join-Path $Root "workspace\.assistant\lib\primary_office_kit.py") -Destination (Join-Path $PatchStage "workspace-seed\.assistant\lib\primary_office_kit.py") -Force
Copy-Item -LiteralPath (Join-Path $Root "workspace\.assistant\lib\pii_guard.py") -Destination (Join-Path $PatchStage "workspace-seed\.assistant\lib\pii_guard.py") -Force

# 3. Create lightweight OTA zip (~250 KB) into control-plane/data/updates/
$OutDir = Join-Path $Root "control-plane\data\updates"
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$ZipName = "teacher-pet-patch-$Version.zip"
$ZipPath = Join-Path $OutDir $ZipName
if (Test-Path $ZipPath) { Remove-Item -LiteralPath $ZipPath -Force }
Compress-Archive -Path "$PatchStage\*" -DestinationPath $ZipPath -CompressionLevel Optimal -Force

$Sha256 = (Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256).Hash.ToLower()
$SizeBytes = (Get-Item -LiteralPath $ZipPath).Length
$SizeKb = [math]::Round($SizeBytes / 1KB, 1)

$Manifest = [ordered]@{
  version          = $Version
  filename         = $ZipName
  download_path    = "/v1/updates/download/$ZipName"
  sha256           = $Sha256
  size             = $SizeBytes
  min_full_version = $MinFullVersion
  notes            = $Notes
  published_at     = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
}
[IO.File]::WriteAllText((Join-Path $OutDir "latest.json"), ($Manifest | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding $false))

Write-Host "[OTA] Built: $ZipPath ($SizeKb KB)"
Write-Host "[OTA] SHA256: $Sha256"

# 4. Push directly to live Control Plane (unless -NoUpload)
if (-not $NoUpload -and $ServerUrl -and $AdminKey) {
  $qVer = [uri]::EscapeDataString($Version)
  $qMin = [uri]::EscapeDataString($MinFullVersion)
  $qNotes = [uri]::EscapeDataString($Notes)
  $UploadUrl = "$ServerUrl/admin/api/updates/publish?version=$qVer&min_full_version=$qMin&notes=$qNotes"
  Write-Host "[OTA] Uploading to $ServerUrl ..."
  $Bytes = [IO.File]::ReadAllBytes($ZipPath)
  $Headers = @{
    "X-Admin-Key"                = $AdminKey
    "ngrok-skip-browser-warning" = "1"
    "Content-Type"               = "application/zip"
  }
  $Resp = Invoke-RestMethod -Uri $UploadUrl -Method Post -Headers $Headers -Body $Bytes -TimeoutSec 30
  Write-Host "[OTA] Live on server: v$($Resp.version) ($($Resp.size) bytes)"
} elseif (-not $NoUpload) {
  Write-Host "[OTA] Saved locally only (pass -ServerUrl and -AdminKey to upload remotely)."
}

Remove-Item -Recurse -Force $StageRoot -ErrorAction SilentlyContinue
