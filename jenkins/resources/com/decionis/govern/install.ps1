# Installs the pinned govern for governRun on a Windows x64 agent, and writes
# the executable's path as the last line of output.
#
# The zip runs only when three SHA-256 values agree: the one the library pins
# (GOVERN_SUM_WINDOWS_X64), the one the release's SHA256SUMS lists, and the
# downloaded bytes'. A verified zip is kept under GOVERN_HOME and checked
# against the pin again, then unpacked fresh, on every later run.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Fail([string] $message) { throw "governRun: $message" }

$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
if ($arch -ne 'AMD64') { Fail "no govern archive for Windows on $arch" }
$target = 'windows-x64'
$pinned = "$env:GOVERN_SUM_WINDOWS_X64".ToLowerInvariant()
if ($pinned -notmatch '^[0-9a-f]{64}$') { Fail "govern $env:GOVERN_PIN_VERSION pins no archive for $target; refusing to run an unpinned binary" }
if (-not "$env:GOVERN_PIN_BASE".StartsWith('https://')) { Fail 'the release download base must be https' }

# Windows PowerShell 5 defaults to older TLS.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$name = "govern-$env:GOVERN_PIN_VERSION-$target"
$archive = "$name.zip"
$store = Join-Path $env:GOVERN_HOME (Join-Path $env:GOVERN_PIN_VERSION $target)
New-Item -ItemType Directory -Force -Path $store | Out-Null
$zip = Join-Path $store $archive

function Get-Sha256([string] $path) { (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant() }

if ((Test-Path -LiteralPath $zip) -and ((Get-Sha256 $zip) -eq $pinned)) {
  [Console]::Error.WriteLine("govern $env:GOVERN_PIN_VERSION for ${target}: kept archive matches the pinned SHA-256 $pinned")
} else {
  Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $zip
  $url = "$env:GOVERN_PIN_BASE/$env:GOVERN_PIN_TAG"
  $part = "$zip.part"
  $sums = Join-Path $store 'SHA256SUMS'
  [Console]::Error.WriteLine("Downloading $archive from release $env:GOVERN_PIN_TAG")
  Invoke-WebRequest -UseBasicParsing -Uri "$url/$archive" -OutFile $part
  Invoke-WebRequest -UseBasicParsing -Uri "$url/SHA256SUMS" -OutFile $sums
  $pattern = '^([0-9a-fA-F]{64}) [ *]?' + [regex]::Escape($archive) + '$'
  $listed = @(Get-Content -LiteralPath $sums | ForEach-Object { if ($_.Trim() -match $pattern) { $Matches[1].ToLowerInvariant() } } | Sort-Object -Unique)
  if ($listed.Count -eq 0) { Fail "the release's SHA256SUMS does not list $archive; refusing to run it" }
  if ($listed.Count -gt 1) { Fail "the release's SHA256SUMS lists $archive twice with different sums" }
  if ($listed[0] -ne $pinned) { Fail "the release's SHA256SUMS lists $($listed[0]) for $archive, but governRun pins $pinned; refusing to run it" }
  $actual = Get-Sha256 $part
  if ($actual -ne $pinned) { Fail "checksum mismatch for $archive (expected $pinned, got $actual); refusing to run it" }
  Move-Item -Force -LiteralPath $part -Destination $zip
  [Console]::Error.WriteLine("Verified SHA-256 $actual against the pinned sum and the release's SHA256SUMS")
}

# Unpacked fresh each time from the verified zip, never reused. Earlier runs'
# copies are removed once they're an hour old (one still running stays).
Get-ChildItem -LiteralPath $store -Directory -Filter 'run.*' -ErrorAction SilentlyContinue |
  Where-Object { $_.LastWriteTime -lt (Get-Date).AddHours(-1) } |
  ForEach-Object { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $_.FullName }
$work = Join-Path $store ('run.' + [guid]::NewGuid().ToString('N'))
Expand-Archive -LiteralPath $zip -DestinationPath $work -Force
$exe = Join-Path $work (Join-Path $name 'govern.exe')
if (-not (Test-Path -LiteralPath $exe)) { Fail 'the archive did not contain govern.exe' }
Write-Output $exe
