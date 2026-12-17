# Orbyte installer script: downloads the latest Orbyte-Setup.exe from GitHub, checks it against the SHA-256 GitHub
# publishes for that file, and runs it. Use:  irm https://orbyte-pi.vercel.app/install.ps1 | iex
# Read it first if you like: it only talks to api.github.com and github.com, and deletes the download afterwards.
param([switch]$Silent)
$ErrorActionPreference = 'Stop'
if ($env:ORBYTE_INSTALL_SILENT -eq '1') { $Silent = [switch]$true }
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$repo = 'raj742133/Orbyte'
Write-Host 'Orbyte: looking up the latest release...'
$rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/latest" -Headers @{ 'User-Agent' = 'Orbyte-install-script' }
$asset = $rel.assets | Where-Object { $_.name -eq 'Orbyte-Setup.exe' } | Select-Object -First 1
if (-not $asset) { throw 'The latest release has no Orbyte-Setup.exe.' }
if ("$($asset.digest)" -notmatch '^sha256:([0-9a-f]{64})$') { throw 'GitHub lists no SHA-256 for the installer, so it was not downloaded.' }
$expected = $Matches[1]

$out = Join-Path $env:TEMP ("Orbyte-Setup-" + $rel.tag_name + ".exe")
Write-Host "Orbyte: downloading $($rel.tag_name) ($([math]::Round($asset.size / 1MB)) MB)..."
Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $out -UseBasicParsing -Headers @{ 'User-Agent' = 'Orbyte-install-script' }

$got = (Get-FileHash -Path $out -Algorithm SHA256).Hash.ToLower()
if ($got -ne $expected) {
  Remove-Item -Force $out
  throw "The download's SHA-256 ($got) does not match GitHub's ($expected). It was deleted; nothing was installed."
}
Write-Host "Orbyte: SHA-256 matches GitHub's ($expected). Starting the installer..."
if ($Silent) { $p = Start-Process -FilePath $out -ArgumentList '/S' -Wait -PassThru }
else { $p = Start-Process -FilePath $out -Wait -PassThru }
Remove-Item -Force $out -ErrorAction SilentlyContinue
if ($p.ExitCode -eq 0) { Write-Host 'Orbyte: installed. Find it in the Start menu.' } else { Write-Host "Orbyte: the installer ended with code $($p.ExitCode)." }
