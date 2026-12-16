# kimchictl installer for Windows — downloads the latest (or pinned) prebuilt
# binary from GitHub Releases, verifies its SHA-256, installs it to a per-user
# bin dir, adds it to the user PATH, and configures the SSH integration.
#
#   irm https://github.com/getkimchi/kimchictl/releases/latest/download/install.ps1 | iex
#
# (This script ships as a release asset, so it always matches the binaries it
# downloads. Pin a version with:
#   $env:VERSION = "0.0.31"
#   irm https://github.com/getkimchi/kimchictl/releases/download/0.0.31/install.ps1 | iex)
#
# Works with Windows PowerShell 5.1 (built into Windows 10+) and PowerShell 7+.
#
# Honored env vars:
#   VERSION                 pin a release (e.g. "0.0.31"); default: latest
#   KIMCHICTL_INSTALL       bin dir; default: %LOCALAPPDATA%\Programs\kimchictl
#   KIMCHICTL_NO_SSH_SETUP  if set, skip the post-install SSH integration step

$ErrorActionPreference = "Stop"
# IWR progress bars make downloads crawl on Windows PowerShell 5.1.
$ProgressPreference = "SilentlyContinue"

# Windows PowerShell 5.1 may default to older TLS; GitHub requires TLS 1.2+.
try {
	[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

$Repo = "getkimchi/kimchictl"
$BinName = "kimchictl.exe"
$Asset = "kimchictl-windows-x64.exe" # the only Windows asset shipped today

function Log($msg) {
	Write-Host $msg
}

function Fail($msg) {
	Write-Host "x $msg" -ForegroundColor Red
	exit 1
}

# --- arch --------------------------------------------------------------------
if ([Environment]::Is64BitOperatingSystem -ne $true) {
	Fail "only 64-bit Windows is supported (asset: $Asset)"
}
if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") {
	Log "  note: ARM64 Windows detected — installing the x64 build (runs under emulation)"
}

# --- resolve version ---------------------------------------------------------
if ($env:VERSION) {
	$base = "https://github.com/$Repo/releases/download/$($env:VERSION)"
	$label = "v$($env:VERSION)"
} else {
	$base = "https://github.com/$Repo/releases/latest/download"
	$label = "latest"
}

# --- resolve bin dir ---------------------------------------------------------
$binDir = if ($env:KIMCHICTL_INSTALL) {
	$env:KIMCHICTL_INSTALL
} else {
	Join-Path $env:LOCALAPPDATA "Programs\kimchictl"
}

# --- download + verify -------------------------------------------------------
$tmpDir = Join-Path ([IO.Path]::GetTempPath()) ("kimchictl-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

$target = Join-Path $binDir $BinName

try {
	Log "> downloading $Asset ($label)"
	$exePath = Join-Path $tmpDir $Asset
	Invoke-WebRequest -Uri "$base/$Asset" -OutFile $exePath -UseBasicParsing

	$checksumsPath = Join-Path $tmpDir "checksums.txt"
	Invoke-WebRequest -Uri "$base/checksums.txt" -OutFile $checksumsPath -UseBasicParsing
	$line = Get-Content $checksumsPath | Where-Object { $_.TrimEnd() -like "* $Asset" } | Select-Object -First 1
	$expected = ($line -split "\s+")[0]
	$actual = (Get-FileHash -Algorithm SHA256 -Path $exePath).Hash.ToLowerInvariant()
	if (-not $expected) {
		Log "  note: no checksum entry for $Asset in checksums.txt — skipping verification"
	} elseif ($actual -ne $expected.ToLowerInvariant()) {
		Fail "checksum mismatch for $Asset (expected $expected, got $actual)"
	}

	# --- install -------------------------------------------------------------
	New-Item -ItemType Directory -Path $binDir -Force | Out-Null
	try {
		Move-Item -Force -Path $exePath -Destination $target
	} catch {
		Fail "could not write $target — is kimchictl currently running? Close it and retry."
	}
	Log "> installed kimchictl to $target"

	# --- PATH ----------------------------------------------------------------
	$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
	$parts = @()
	if ($userPath) {
		$parts = @($userPath -split ";" | Where-Object { $_ })
	}
	if ($parts -notcontains $binDir) {
		[Environment]::SetEnvironmentVariable("Path", (($parts + @($binDir)) -join ";"), "User")
		if (@($env:Path -split ";") -notcontains $binDir) {
			$env:Path = "$env:Path;$binDir"
		}
		Log "> added $binDir to your user PATH (restart your terminal to pick it up)"
	}

	# --- SSH integration -----------------------------------------------------
	if ($env:KIMCHICTL_NO_SSH_SETUP) {
		Log "  skipped SSH integration (KIMCHICTL_NO_SSH_SETUP)"
	} else {
		& $target ssh setup *> $null
		if ($LASTEXITCODE -eq 0) {
			Log "> SSH integration configured (undo: kimchictl ssh setup --uninstall)"
		} else {
			Log "  note: run 'kimchictl ssh setup' after installation to finish SSH integration"
		}
	}
} finally {
	Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue
}

Log ""
Log "Next: kimchictl login"
Log "Then: kimchictl workspace create"
