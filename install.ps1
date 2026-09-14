#Requires -Version 5.1
<#
.SYNOPSIS
  Install arness on Windows.
.EXAMPLE
  irm https://raw.githubusercontent.com/mariobgsp/arness/master/install.ps1 | iex
#>
param(
  [string]$Version = $env:ARNESS_VERSION,
  [string]$InstallDir = $env:ARNESS_INSTALL_DIR,
  [string]$BinDir = $env:ARNESS_BIN_DIR
)

$ErrorActionPreference = "Stop"
$Repo = "mariobgsp/arness"

if ([string]::IsNullOrEmpty($InstallDir)) {
  $InstallDir = Join-Path $env:LOCALAPPDATA "arness"
}
$BinDirDefault = Join-Path ([Environment]::GetFolderPath("MyDocuments")) "arness\bin"
if ([string]::IsNullOrEmpty($BinDir)) { $BinDir = $BinDirDefault }

switch ($env:PROCESSOR_ARCHITECTURE) {
  "AMD64" { $Triple = "windows-x64" }
  "ARM64" { $Triple = "windows-arm64" }
  default { Write-Error "arness: unsupported architecture: $env:PROCESSOR_ARCHITECTURE"; exit 1 }
}

if ([string]::IsNullOrEmpty($Version)) {
  $Url = "https://github.com/$Repo/releases/latest/download/arness-$Triple.zip"
} else {
  $Url = "https://github.com/$Repo/releases/download/$Version/arness-$Triple.zip"
}

Write-Host "arness: installing for $Triple..."
$Tmp = Join-Path ([IO.Path]::GetTempPath()) ("arness-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $Tmp | Out-Null
try {
  $Zip = Join-Path $Tmp "arness.zip"
  Invoke-WebRequest -Uri $Url -OutFile $Zip
  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
  Expand-Archive -Path $Zip -DestinationPath $Tmp -Force
  Copy-Item (Join-Path $Tmp "arness.exe") (Join-Path $InstallDir "arness.exe") -Force
  Copy-Item (Join-Path $Tmp "assets") (Join-Path $InstallDir "assets") -Recurse -Force
  # Shim so `arness` resolves from anywhere without touching machine PATH.
  $Shim = Join-Path $BinDir "arness.cmd"
  "@echo off`r`n`"$InstallDir\arness.exe`" %*" | Set-Content -Path $Shim -Encoding Ascii

  Write-Host "arness: installed to $InstallDir\arness.exe (shim at $Shim)"
  & (Join-Path $InstallDir "arness.exe") --version

  $OnPath = ($env:PATH -split ";") -contains $BinDir
  if (-not $OnPath) {
    [Environment]::SetEnvironmentVariable("PATH", "$env:PATH;$BinDir", "User")
    Write-Host "arness: added $BinDir to your user PATH (restart the terminal to use it)"
  }
} finally {
  Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue
}
