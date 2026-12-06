param([switch]$Mock, [ValidateSet('auto','off')][string]$EchoControl='auto')
$ErrorActionPreference='Stop'
$venvPython = Join-Path $PSScriptRoot 'gateway/.venv/Scripts/python.exe'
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
    if ($Mock) { & $venvPython (Join-Path $PSScriptRoot 'gateway/server.py') --mock --echo-control $EchoControl }
    else { & $venvPython (Join-Path $PSScriptRoot 'gateway/server.py') --echo-control $EchoControl }
} finally {
    if ($addedKey) { Remove-Item Env:MOSS_API_KEY -ErrorAction SilentlyContinue }
}
