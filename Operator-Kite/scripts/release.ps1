<#
.SYNOPSIS
    Release script for KiteStrategy (Operator-Kite).
.DESCRIPTION
    typecheck + secret scan + tests, version bump, Android release APK, git commit, tag `kite-vX.Y.Z`, push, and a
    GitHub release carrying the APK. It touches only Operator-Kite/ in git, and publishes the release with
    make_latest=false: the repository's "latest release" must stay the QStrategy app's, because installed QStrategy
    apps download updates from releases/latest.

    SIGNING: no release keystore is configured for this app yet, so the APK is signed with the standard debug key that
    `expo prebuild` generates. An app signed with a different key later cannot update over this one (it would have to be
    uninstalled first), so publishing is refused unless you pass -AllowDebugSigned.
.EXAMPLE
    .\scripts\release.ps1 -SkipPublish                  # build a local test APK, no git, no GitHub
    .\scripts\release.ps1 -Bump minor -Notes "..." -AllowDebugSigned
#>

[CmdletBinding()]
param (
    [string]$Version,
    [ValidateSet("patch", "minor", "major")][string]$Bump = "patch",
    [string]$Notes,
    [switch]$SkipTests,
    [switch]$SkipBuild,
    [switch]$Clean,
    [switch]$NoPush,
    [switch]$SkipPublish,
    # Publish the APK that is already built for the version in app.json: no bump, no tests, no rebuild.
    [switch]$PublishOnly,
    [switch]$AllowDebugSigned,
    # Use the Windows certificate store for Gradle's downloads. Needed when the installed JDK cannot verify Google's
    # certificate chain (PKIX errors from dl.google.com); harmless otherwise.
    [switch]$WindowsTrustStore,
    [string]$GitHubToken
)

$ErrorActionPreference = "Stop"
$ProjectRoot = (Resolve-Path "$PSScriptRoot\..").Path
Set-Location $ProjectRoot
$Repo = "athavrani/QStrategy"

Write-Host "== KiteStrategy release ==  ($ProjectRoot)" -ForegroundColor Cyan

if (-not $env:JAVA_HOME -or -not (Test-Path $env:JAVA_HOME)) {
    if (Test-Path "C:\Program Files\Microsoft\jdk-17.0.20.101-hotspot") { $env:JAVA_HOME = "C:\Program Files\Microsoft\jdk-17.0.20.101-hotspot" }
}
if (-not $env:ANDROID_HOME -or -not (Test-Path $env:ANDROID_HOME)) {
    if (Test-Path "C:\Android\Sdk") { $env:ANDROID_HOME = "C:\Android\Sdk" }
}
$env:Path = "$($env:JAVA_HOME)\bin;$($env:ANDROID_HOME)\platform-tools;$($env:Path)"

if (-not $SkipPublish -and -not $AllowDebugSigned) {
    Write-Host "[ERROR] No release keystore is set up for KiteStrategy. Publishing now would ship a debug-signed APK that can never be updated by a properly signed one." -ForegroundColor Red
    Write-Host "        Use -SkipPublish for a local test build, or -AllowDebugSigned to publish anyway." -ForegroundColor Red
    exit 1
}

$current = (node scripts/version-tool.js get) | ConvertFrom-Json
$targetVer = $null
if ($Version) { $targetVer = $Version.Trim().TrimStart("v") }
else {
    $p = $current.version.Split('.') | ForEach-Object { [int]$_ }
    switch ($Bump) { "major" { $targetVer = "{0}.0.0" -f ($p[0] + 1) } "minor" { $targetVer = "{0}.{1}.0" -f $p[0], ($p[1] + 1) } default { $targetVer = "{0}.{1}.{2}" -f $p[0], $p[1], ($p[2] + 1) } }
}
$targetCode = [int]$current.versionCode + 1
if ($PublishOnly) { $targetVer = $current.version; $targetCode = [int]$current.versionCode }
$tag = "kite-v$targetVer"
if (-not $Notes) { $Notes = "KiteStrategy v$targetVer" }
Write-Host ("Current v{0} (build {1})  ->  v{2} (build {3}), tag {4}" -f $current.version, $current.versionCode, $targetVer, $targetCode, $tag) -ForegroundColor Yellow

if (-not $SkipTests -and -not $PublishOnly) {
    npm run typecheck;                                      if ($LASTEXITCODE -ne 0) { Write-Host "[ERROR] Typecheck failed" -ForegroundColor Red; exit 1 }
    npm run scan:secrets -- --strict;                       if ($LASTEXITCODE -ne 0) { Write-Host "[ERROR] Secret scan failed" -ForegroundColor Red; exit 1 }
    npm run test:coverage;                                  if ($LASTEXITCODE -ne 0) { Write-Host "[ERROR] Tests failed" -ForegroundColor Red; exit 1 }
    Write-Host "[OK] typecheck, secret scan and tests passed" -ForegroundColor Green
}

if (-not $PublishOnly) {
    if ($Version) { node scripts/version-tool.js set $targetVer $Notes | Out-Null } else { node scripts/version-tool.js bump $Bump $Notes | Out-Null }
    Write-Host "[OK] app.json and package.json updated" -ForegroundColor Green
}

$versionedApk = "KiteStrategy v$targetVer.apk"
if (-not $SkipBuild -and -not $PublishOnly) {
    if (-not (Test-Path "android\gradlew.bat")) {
        Write-Host "-> Generating the Android project (expo prebuild)..." -ForegroundColor Cyan
        npx expo prebuild --platform android --no-install
        if ($LASTEXITCODE -ne 0) { Write-Host "[ERROR] expo prebuild failed" -ForegroundColor Red; exit 1 }
    }
    # This machine's JDK cannot verify the certificate of services.gradle.org, so use a local Gradle distribution when
    # one is present (the QStrategy app is set up the same way). The android/ folder is generated, so this is re-applied.
    $localGradle = "C:\Android\gradle-8.8-bin.zip"
    $wrapperProps = "android\gradle\wrapper\gradle-wrapper.properties"
    if ((Test-Path $localGradle) -and (Test-Path $wrapperProps)) {
        $props = Get-Content $wrapperProps -Raw
        if ($props -match "gradle-8\.8-") {
            $props = $props -replace "distributionUrl=.*", "distributionUrl=file\:///C:/Android/gradle-8.8-bin.zip" -replace "validateDistributionUrl=.*", "validateDistributionUrl=false"
            if ($props -notmatch "validateDistributionUrl") { $props += "`nvalidateDistributionUrl=false`n" }
            Set-Content $wrapperProps $props -NoNewline
            Write-Host "[OK] Gradle wrapper uses the local distribution $localGradle" -ForegroundColor Green
        }
    }
    # The android/ folder is generated once and then reused, so its native version would stay at whatever it was first
    # generated with. The installed app reads its version from the native manifest, so it must follow app.json.
    $gradleFile = "android\app\build.gradle"
    $gradleText = Get-Content $gradleFile -Raw
    $gradleText = $gradleText -replace 'versionCode\s+\d+', "versionCode $targetCode" -replace 'versionName\s+"[^"]*"', "versionName `"$targetVer`""
    Set-Content $gradleFile $gradleText -NoNewline
    Write-Host "[OK] android/app/build.gradle set to v$targetVer (build $targetCode)" -ForegroundColor Green
    Push-Location android
    try {
        Remove-Item -Force -ErrorAction SilentlyContinue "app/build/intermediates/assets/release/app.config"
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue "app/build/generated/assets/expo-constants"
        # createExpoConfig declares no inputs, so Gradle keeps its old output (the previous version) unless it is removed.
        # In this project the task and its outputs live inside node_modules/expo-constants.
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue "..\node_modules\expo-constants\android\build\generated\assets\expo-constants"
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue "..\node_modules\expo-constants\android\build\intermediates\library_assets"
        if ($Clean) { .\gradlew.bat clean }
        # The build cache can restore an old app.config (it does not key on app.json), which would ship the previous version
        $gradleArgs = @("assembleRelease", "--no-build-cache", "-Dorg.gradle.internal.http.socketTimeout=120000", "-Dorg.gradle.internal.http.connectionTimeout=60000")
        if ($WindowsTrustStore) { $gradleArgs += "-Dorg.gradle.jvmargs=-Xmx4g -Djavax.net.ssl.trustStore=NUL -Djavax.net.ssl.trustStoreType=Windows-ROOT" }
        .\gradlew.bat @gradleArgs
        if ($LASTEXITCODE -ne 0) { Write-Host "[ERROR] Gradle build failed" -ForegroundColor Red; exit 1 }
    } finally { Pop-Location }

    $sourceApk = "android\app\build\outputs\apk\release\app-release.apk"
    if (-not (Test-Path $sourceApk)) { Write-Host "[ERROR] APK not found at $sourceApk" -ForegroundColor Red; exit 1 }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::OpenRead((Resolve-Path $sourceApk).Path)
    try {
        $reader = New-Object System.IO.StreamReader($zip.GetEntry("assets/app.config").Open())
        $cfg = $reader.ReadToEnd() | ConvertFrom-Json; $reader.Close()
    } finally { $zip.Dispose() }
    if ("{0}|{1}" -f $cfg.version, $cfg.android.versionCode -ne ("{0}|{1}" -f $targetVer, $targetCode)) {
        Write-Host ("[ERROR] APK embeds v{0} (build {1}), expected v{2} (build {3})" -f $cfg.version, $cfg.android.versionCode, $targetVer, $targetCode) -ForegroundColor Red
        exit 1
    }
    # The version the phone reports comes from the native manifest, not from the bundled app.json
    $aapt = Get-ChildItem "$($env:ANDROID_HOME)\build-tools" -Recurse -Filter aapt.exe -ErrorAction SilentlyContinue | Sort-Object FullName | Select-Object -Last 1
    if ($aapt) {
        $badging = (& $aapt.FullName dump badging $sourceApk | Select-String "^package:").Line
        if ($badging -notmatch "versionCode='$targetCode'" -or $badging -notmatch "versionName='$([regex]::Escape($targetVer))'") {
            Write-Host "[ERROR] The APK's native version is wrong. Expected v$targetVer (build $targetCode), got: $badging" -ForegroundColor Red
            exit 1
        }
        Write-Host "[OK] APK native version is v$targetVer (build $targetCode)" -ForegroundColor Green
    } else {
        Write-Host "[WARN] aapt not found; the APK's native version was not verified" -ForegroundColor Yellow
    }
    Copy-Item $sourceApk "KiteStrategy.apk" -Force
    Copy-Item $sourceApk $versionedApk -Force
    Write-Host ("[OK] APK embeds v{0} (build {1}): {2} ({3} MB)" -f $targetVer, $targetCode, $versionedApk, [math]::Round((Get-Item $versionedApk).Length / 1MB, 1)) -ForegroundColor Green
}

if ($PublishOnly) {
    if (-not ((Test-Path "KiteStrategy.apk") -and (Test-Path $versionedApk))) { Write-Host "[ERROR] -PublishOnly needs KiteStrategy.apk and $versionedApk, built by an earlier run" -ForegroundColor Red; exit 1 }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::OpenRead((Resolve-Path "KiteStrategy.apk").Path)
    try { $reader = New-Object System.IO.StreamReader($zip.GetEntry("assets/app.config").Open()); $cfg = $reader.ReadToEnd() | ConvertFrom-Json; $reader.Close() } finally { $zip.Dispose() }
    if (("{0}|{1}" -f $cfg.version, $cfg.android.versionCode) -ne ("{0}|{1}" -f $targetVer, $targetCode)) { Write-Host ("[ERROR] The built APK is v{0} (build {1}) but app.json says v{2} (build {3})" -f $cfg.version, $cfg.android.versionCode, $targetVer, $targetCode) -ForegroundColor Red; exit 1 }
    Write-Host ("[OK] Publishing the existing build: v{0} (build {1})" -f $targetVer, $targetCode) -ForegroundColor Green
}

if ($SkipPublish) {
    Write-Host "[DONE] -SkipPublish: nothing was committed, tagged, pushed or published." -ForegroundColor Green
    exit 0
}

git add -A -- .
git commit -m "release: KiteStrategy v$targetVer" -- .
git tag -a $tag -m "KiteStrategy v${targetVer}: $Notes"
Write-Host "[OK] committed and tagged $tag" -ForegroundColor Green

function Invoke-GitPush([string[]]$PushArgs) {
    for ($try = 1; $try -le 4; $try++) {
        git push @PushArgs
        if ($LASTEXITCODE -eq 0) { return }
        Write-Host ("[WARN] git push {0} failed (attempt {1} of 4)" -f ($PushArgs -join ' '), $try) -ForegroundColor Yellow
        Start-Sleep -Seconds (4 * $try)
    }
    Write-Host "[ERROR] git push failed. The commit and tag exist locally; push them before publishing." -ForegroundColor Red
    exit 1
}
if ($NoPush) { Write-Host "[DONE] -NoPush: committed and tagged locally only." -ForegroundColor Yellow; exit 0 }
Invoke-GitPush @("origin", "main")
Invoke-GitPush @("origin", $tag, "--force")

$token = if ($GitHubToken) { $GitHubToken } elseif ($env:GITHUB_TOKEN) { $env:GITHUB_TOKEN } elseif ($env:GH_TOKEN) { $env:GH_TOKEN } else {
    $creds = "protocol=https`nhost=github.com`n" | git credential fill 2>$null
    $line = $creds | Where-Object { $_ -like "password=*" } | Select-Object -First 1
    if ($line) { $line.Substring(9) } else { $null }
}
if (-not $token) { Write-Host "[ERROR] No GitHub token available; the tag is pushed but no release was created." -ForegroundColor Red; exit 1 }

$headers = @{ Authorization = "Bearer $token"; Accept = "application/vnd.github+json"; "User-Agent" = "KiteStrategy-Release" }
$payload = @{
    tag_name = $tag; name = "KiteStrategy v$targetVer"; body = $Notes; draft = $false
    prerelease = ([version]$targetVer).Major -lt 1
    make_latest = "false"   # keep QStrategy's release as the repository's "latest"
} | ConvertTo-Json
$release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases" -Method Post -Headers $headers -Body $payload
Write-Host "[OK] release created: $($release.html_url)" -ForegroundColor Green

foreach ($asset in @("KiteStrategy.apk", $versionedApk)) {
    $uploadUrl = $release.upload_url -replace '\{\?name,label\}', ("?name=" + [uri]::EscapeDataString($asset))
    $out = & curl.exe -s -S --retry 3 --retry-delay 3 -X POST -H "Authorization: Bearer $token" -H "Content-Type: application/vnd.android.package-archive" --data-binary "@$asset" $uploadUrl
    $res = $null; try { $res = $out | ConvertFrom-Json } catch { }
    if ($res.state -ne "uploaded") { Write-Host "[ERROR] upload of '$asset' did not complete: $out" -ForegroundColor Red; exit 1 }
    Write-Host "[OK] uploaded $($res.name)" -ForegroundColor Green
}

# The repository's latest release must still be QStrategy's
$latest = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "User-Agent" = "KiteStrategy-Release" }
if ($latest.tag_name -like "kite-v*") { Write-Host "[ERROR] A Kite release became the repository's latest release. QStrategy's update link is now broken; mark the previous QStrategy release as latest." -ForegroundColor Red; exit 1 }
Write-Host ("[OK] latest release is still {0} (QStrategy updates are unaffected)" -f $latest.tag_name) -ForegroundColor Green
