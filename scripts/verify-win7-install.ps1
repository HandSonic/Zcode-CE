# 仅在独立的 GitHub Windows runner 上执行，安装包和用户数据都由本次任务创建。
param(
  [Parameter(Mandatory)][ValidateSet('clean', 'upgrade')][string] $Mode
)
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_OS -ne 'Windows' -or $env:GITHUB_ACTIONS -ne 'true') { throw 'Windows runner required' }

$manifest = Get-Content -LiteralPath '.tmp/win7-release.json' -Raw | ConvertFrom-Json
$installers = @(Get-ChildItem -LiteralPath '.tmp/win7-installers' -Filter '*-win7.exe' -File)
if ($installers.Count -ne 1) { throw 'Expected one Win7 installer' }
$installDir = Join-Path $env:RUNNER_TEMP 'win7-installed'
$exe = Join-Path $installDir 'ZCode-CE.exe'
$asar = Join-Path $installDir 'resources/app.asar'
$profiles = @{}

function Install-Win7Package([string] $path, [string] $stage) {
  Write-Host "Starting $stage ($([IO.Path]::GetFileName($path)))"
  $log = Join-Path $env:RUNNER_TEMP "$stage-installer.log"
  # NSIS 要求 /D 是最后一个参数，目录不能加引号。
  $process = Start-Process -FilePath $path -ArgumentList "/S /LOG=`"$log`" /D=$installDir" -Wait -PassThru
  if ($process.ExitCode -ne 0) {
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 12 }
    throw ('{0} installer failed with {1} (0x{1:X8})' -f $stage, $process.ExitCode)
  }
  if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw "$stage executable is missing" }
  Write-Host "Completed $stage"
}

$settingsDir = Join-Path $env:USERPROFILE '.zcode/v2'
$settings = Join-Path $settingsDir 'setting.json'
if ($Mode -eq 'upgrade') {
  $baseline = $manifest.upgradeFrom
  if (!$baseline) { throw 'Upgrade requires a published baseline' }
  $tag = [Uri]::EscapeDataString($baseline.tag)
  $name = [Uri]::EscapeDataString($baseline.installerName)
  $previous = Join-Path $env:RUNNER_TEMP 'win7-upgrade-base.exe'
  $ProgressPreference = 'SilentlyContinue'
  Invoke-WebRequest -Uri "https://github.com/$env:GITHUB_REPOSITORY/releases/download/$tag/$name" -OutFile $previous -TimeoutSec 300
  if ((Get-FileHash -LiteralPath $previous -Algorithm SHA256).Hash.ToLowerInvariant() -cne $baseline.sha256) { throw 'Baseline installer checksum mismatch' }
  Write-Host "Testing in-place upgrade from $($baseline.tag)"
  Install-Win7Package $previous 'baseline'
  New-Item -ItemType Directory -Path $settingsDir -Force | Out-Null
  if (Test-Path -LiteralPath $settings) { throw 'Expected an isolated runner profile' }
  # 旧版实际保存过的配置包含迁移标记，缺少标记时应用会按上游规则初始化一次。
  $project = Join-Path $env:RUNNER_TEMP 'win7-upgrade-fixture'
  New-Item -ItemType Directory -Path $project | Out-Null
  @{
    recentProjects = @($project)
    messageStreamShowReasoning = $false
    messageStreamShowReasoningMigrationInitialized = $true
    closeToTrayOnWindows = $false
    closeToTrayOnWindowsMigrationInitialized = $true
  } | ConvertTo-Json | Set-Content -LiteralPath $settings
  $profiles[$settings] = (Get-FileHash -LiteralPath $settings -Algorithm SHA256).Hash
  foreach ($root in @((Join-Path $env:APPDATA 'ZCode-CE'), (Join-Path $env:USERPROFILE '.zcode/cli/db'), $installDir)) {
    New-Item -ItemType Directory -Path $root -Force | Out-Null
    $file = Join-Path $root "win7-upgrade-$env:GITHUB_RUN_ID.json"
    @{ source = $baseline.tag } | ConvertTo-Json | Set-Content -LiteralPath $file
    $profiles[$file] = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
  }
}

Install-Win7Package $installers[0].FullName $Mode
foreach ($file in $profiles.Keys) {
  if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -cne $profiles[$file]) { throw "Upgrade changed profile data: $file" }
}
# 同一上游版本的修订包共享版本号，必须证明磁盘上的应用来自这次构建。
if ($env:EXPECTED_ASAR_SHA256 -and (Get-FileHash -LiteralPath $asar -Algorithm SHA256).Hash -cne $env:EXPECTED_ASAR_SHA256) {
  throw 'Installed app.asar does not match the packaged application'
}
$env:ZCODE_WIN7_EXPECTED_VERSION = $manifest.packageVersion
node scripts/run-win7-smoke.mjs "$exe"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
"WIN7_INSTALLED_EXE=$exe" >> $env:GITHUB_ENV

# 固定使用已发布的上游探针，避免旧 tag 没有此脚本，或未来改动降低断言要求。
git restore --source=bc2eb10c6882f76a43efb1094a7595525b2d9ef6 --worktree -- scripts/desktop-startup-smoke.mjs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$env:ZCODE_DESKTOP_HOME_DIR = $env:USERPROFILE
$smokeHome = Join-Path $env:RUNNER_TEMP 'win7-gui'
New-Item -ItemType Directory -Path $smokeHome | Out-Null
node scripts/desktop-startup-smoke.mjs --app-dir "$installDir" --executable "$exe" --data-dir "$smokeHome"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if ($Mode -eq 'upgrade') {
  $saved = Get-Content -LiteralPath $settings -Raw | ConvertFrom-Json
  if ($saved.recentProjects -notcontains $project -or $saved.messageStreamShowReasoning -ne $false -or $saved.closeToTrayOnWindows -ne $false) {
    throw 'Upgraded desktop lost saved preferences'
  }
  Write-Host 'Recent project and preferences preserved after startup'
}
