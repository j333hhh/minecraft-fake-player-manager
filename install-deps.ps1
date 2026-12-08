# =============================================================================
# install-deps.ps1 — minecraft-fake-player-manager (mfpm) Windows 依赖安装脚本
#
# 用法（在源码目录打开 PowerShell）：
#   powershell -ExecutionPolicy Bypass -File .\install-deps.ps1
#   powershell -ExecutionPolicy Bypass -File .\install-deps.ps1 -InstallNode
#   powershell -ExecutionPolicy Bypass -File .\install-deps.ps1 -Production
# =============================================================================
param(
    [switch]$InstallNode,
    [switch]$Production,
    [string]$Dir = ""
)

$ErrorActionPreference = "Stop"
function Ok($m)   { Write-Host "[OK]   $m" -ForegroundColor Green }
function Warn($m) { Write-Host "[WARN] $m" -ForegroundColor Yellow }
function Err($m)  { Write-Host "[ERR]  $m" -ForegroundColor Red }
function Info($m) { Write-Host "[..]   $m" -ForegroundColor DarkGray }

if ($Dir -eq "") { $Dir = Split-Path -Parent $MyInvocation.MyCommand.Path }
if (-not (Test-Path $Dir)) { Err "目录不存在: $Dir"; exit 1 }
Set-Location $Dir
if (-not (Test-Path "package.json")) { Err "当前目录没有 package.json: $Dir"; exit 1 }
Info "项目目录: $Dir"

# ---- 检查 Node ----
$nodeOk = $false
try {
    $ver = (node -v) 2>$null
    if ($ver) {
        $major = [int]($ver.TrimStart('v').Split('.')[0])
        if ($major -ge 18) { Ok "Node.js $ver (>=18)"; $nodeOk = $true }
        else { Warn "Node.js 版本过低: $ver（需要 >=18）" }
    }
} catch { Warn "未找到 Node.js" }

if (-not $nodeOk) {
    Err "需要 Node.js >=18 与 npm。"
    Write-Host "  安装方式：winget install OpenJS.NodeJS.LTS   或从 https://nodejs.org/zh-cn 下载 LTS"
    if ($InstallNode) {
        Info "尝试通过 winget 安装 Node.js ..."
        try {
            winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
            Warn "如已安装完成，请关闭并重新打开终端后再次运行本脚本。"
        } catch { Err "winget 安装失败，请手动安装。" }
    }
    exit 1
}

# ---- npm ----
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Err "未找到 npm（通常随 Node 一起安装）"; exit 1 }
Ok "npm 版本: $(npm -v)"

# ---- 安装依赖 ----
$args = @()
if ($Production) { $args += "--omit=dev" }

if (Test-Path "package-lock.json") {
    Info "检测到 package-lock.json，执行 npm ci ..."
    npm ci @args
    if ($LASTEXITCODE -ne 0) {
        Warn "npm ci 失败，回退 npm install ..."
        npm install @args
        if ($LASTEXITCODE -ne 0) { Err "依赖安装失败"; exit 2 }
    }
} else {
    Info "执行 npm install ..."
    npm install @args
    if ($LASTEXITCODE -ne 0) { Err "依赖安装失败"; exit 2 }
}
Ok "依赖安装完成"

# ---- 校验 ----
$missing = @()
foreach ($d in @("express","mineflayer","minecraft-data","socket.io","adm-zip")) {
    if (-not (Test-Path "node_modules\$d")) { $missing += $d }
}
if ($missing.Count -gt 0) { Warn "以下依赖似乎未安装: $($missing -join ', ')" } else { Ok "关键运行依赖已就位" }
if (-not $Production -and (Test-Path "node_modules\electron")) { Ok "electron 已就位（npm run electron 启动桌面版）" }
if (-not $Production -and (Test-Path "node_modules\electron-builder")) { Ok "electron-builder 已就位（npm run dist:win 打包安装包）" }

Write-Host ""
Ok "全部完成。后续步骤："
Write-Host "  • npm start           以网页/服务方式运行（http://localhost:3000）"
Write-Host "  • npm run electron    以桌面窗口运行"
Write-Host "  • npm run dist:win    打包 Windows 安装包（产物在 dist\）"
Write-Host "  模组需 JDK21 + Gradle 编译，见 mod.7z。"
exit 0
