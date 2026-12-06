param([switch]$Mock, [ValidateSet('auto','off')][string]$EchoControl='auto', [ValidateSet('off','local','deepseek')][string]$Memory='off')
$ErrorActionPreference='Stop'
$venvPython = Join-Path $PSScriptRoot 'gateway/.venv/Scripts/python.exe'
$memoryArgs = @()
if ($Memory -ne 'off') {
    if ($Mock) { throw '记忆模式需要 MOSS 语音会话，请去掉 -Mock。' }
    $workspace = Split-Path $PSScriptRoot -Parent
    $core = if ($env:QI_MEM_ROOT) { $env:QI_MEM_ROOT } else { Join-Path $workspace 'qi-memory-core' }
    $venvPython = if ($env:QI_MEM_PYTHON) { $env:QI_MEM_PYTHON } else { Join-Path $workspace '.qi-memory-runtime/Scripts/python.exe' }
    if (!(Test-Path -LiteralPath $venvPython) -or !(Test-Path -LiteralPath (Join-Path $core 'agentic_memory/roam_memory_system.py'))) {
        throw '请按 README 的个人记忆章节安装 Qi Mem 并配置 QI_MEM_ROOT、QI_MEM_PYTHON。'
    }
    $previousRoot = $env:QI_MEM_ROOT
    $memoryArgs = @('--memory', $Memory)
}
if (!(Test-Path -LiteralPath $venvPython)) {
    python -m venv (Join-Path $PSScriptRoot 'gateway/.venv')
    if ($LASTEXITCODE -ne 0) { throw 'Python 3.11 或更新版本未安装或不在 PATH 中。' }
}
& $venvPython -c "import importlib.util,sys; sys.exit(0 if all(importlib.util.find_spec(x) for x in ['websockets','serial','numpy']) else 1)"
if ($LASTEXITCODE -ne 0) {
    & $venvPython -m pip install -r (Join-Path $PSScriptRoot 'gateway/requirements.txt')
    if ($LASTEXITCODE -ne 0) { throw '安装依赖失败，请检查网络后重试。' }
}
if (!$Mock -and !$env:MOSS_API_KEY) {
    $secureKey = Read-Host '输入 MOSS API Key（输入隐藏，仅本次进程使用）' -AsSecureString
    $env:MOSS_API_KEY = [System.Net.NetworkCredential]::new('', $secureKey).Password
    $addedKey = $true
}
try {
    if ($Memory -ne 'off') { $env:QI_MEM_ROOT = $core }
    if ($Memory -eq 'deepseek' -and !$env:DEEPSEEK_API_KEY) {
        $dsKey = Read-Host '输入 DeepSeek API Key（隐藏，仅本次进程使用）' -AsSecureString
        $env:DEEPSEEK_API_KEY = [System.Net.NetworkCredential]::new('', $dsKey).Password
        $addedDsKey = $true
    }
    if ($Mock) { & $venvPython (Join-Path $PSScriptRoot 'gateway/server.py') --mock --echo-control $EchoControl }
    else { & $venvPython (Join-Path $PSScriptRoot 'gateway/server.py') --echo-control $EchoControl @memoryArgs }
} finally {
    if ($Memory -ne 'off') { $env:QI_MEM_ROOT = $previousRoot }
    if ($addedDsKey) { Remove-Item Env:DEEPSEEK_API_KEY -ErrorAction SilentlyContinue }
    if ($addedKey) { Remove-Item Env:MOSS_API_KEY -ErrorAction SilentlyContinue }
}
