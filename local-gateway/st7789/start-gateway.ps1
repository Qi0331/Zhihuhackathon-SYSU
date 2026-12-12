param([switch]$Mock, [ValidateSet('auto','off')][string]$EchoControl='auto', [ValidateSet('off','local','deepseek','governed')][string]$Memory='off', [switch]$Reminders, [string]$ReminderStore, [switch]$Knowledge, [string]$KnowledgeStore, [int]$LocalApiPort=8766, [switch]$Dsh)
$ErrorActionPreference='Stop'
$venvPython = Join-Path $PSScriptRoot 'gateway/.venv/Scripts/python.exe'
$memoryArgs = @()
$reminderArgs = @()
$knowledgeArgs = @('--local-api-port', $LocalApiPort)
if ($Reminders) { $reminderArgs += '--reminders' }
if ($ReminderStore) { $reminderArgs += @('--reminder-store', $ReminderStore) }
if ($Knowledge) { $knowledgeArgs += '--knowledge' }
if ($KnowledgeStore) { $knowledgeArgs += @('--knowledge-store', $KnowledgeStore) }
$requirements = @('-r', (Join-Path $PSScriptRoot 'gateway/requirements.txt'))
if ($Memory -ne 'off' -or $Knowledge) {
    if ($Mock -and $Memory -notin @('off','governed')) { throw '旧记忆模式需要 MOSS 语音会话，请去掉 -Mock。' }
    $core = if ($env:QI_MEM_ROOT) { $env:QI_MEM_ROOT } else { Join-Path $PSScriptRoot 'qi-mem' }
    if (!(Test-Path -LiteralPath (Join-Path $core 'agentic_memory/roam_memory_system.py'))) {
        throw '找不到 Qi Mem 内核，请完整解压网关目录或检查 QI_MEM_ROOT。'
    }
    if ($env:QI_MEM_PYTHON) {
        $venvPython = $env:QI_MEM_PYTHON
        if (!(Test-Path -LiteralPath $venvPython)) { throw 'QI_MEM_PYTHON 指向的解释器不存在。' }
    }
    $requirements += @('-r', (Join-Path $core 'requirements.txt'))
    if ($Knowledge) { $requirements += @('-r', (Join-Path $core 'requirements-knowledge.txt')) }
    if ($Memory -ne 'off') { $memoryArgs = @('--memory', $Memory) }
}
if (!(Test-Path -LiteralPath $venvPython)) {
    $venv = Join-Path $PSScriptRoot 'gateway/.venv'
    if (Get-Command py -ErrorAction SilentlyContinue) {
        py -3.13 -m venv $venv
        if ($LASTEXITCODE -ne 0) { python -m venv $venv }
    } else { python -m venv $venv }
    if ($LASTEXITCODE -ne 0) { throw '创建环境失败。请安装 Python 3.13 后再试。' }
}
if ($env:QI_MEM_PYTHON -and ($Memory -ne 'off' -or $Knowledge)) {
    # Existing, explicitly managed runtimes may be provisioned with uv and have no pip.
    & $venvPython -c "import websockets, serial, numpy, aiohttp, openai, chromadb, sentence_transformers, rank_bm25"
    if ($LASTEXITCODE -ne 0) { throw '自定义 QI_MEM_PYTHON 缺少网关或 Qi Mem 依赖。' }
    if ($Knowledge) {
        & $venvPython -c "import pypdf, docx"
        if ($LASTEXITCODE -ne 0) { throw '知识库缺少 PDF/DOCX 解析依赖。' }
    }
} else {
    & $venvPython -m pip --disable-pip-version-check install --quiet @requirements
    if ($LASTEXITCODE -ne 0) { throw '安装依赖失败，请检查 Python 版本、网络及可用磁盘空间，再重新启动。' }
}
if (!$Mock -and !$env:MOSS_API_KEY) {
    $secureKey = Read-Host '输入 MOSS API Key（输入隐藏，仅本次进程使用）' -AsSecureString
    $env:MOSS_API_KEY = [System.Net.NetworkCredential]::new('', $secureKey).Password
    $addedKey = $true
}
try {
    if (($Memory -eq 'deepseek' -or ($Memory -eq 'governed' -and $env:QI_MEMORY_PROVIDER -eq 'deepseek')) -and !$env:DEEPSEEK_API_KEY) {
        $dsKey = Read-Host '输入 DeepSeek API Key（隐藏，仅本次进程使用）' -AsSecureString
        $env:DEEPSEEK_API_KEY = [System.Net.NetworkCredential]::new('', $dsKey).Password
        $addedDsKey = $true
    }
    if ($Dsh -and $Mock) { throw '离线音频模式不执行 DSH 工作。' }
    if ($Dsh) { $memoryArgs += '--dsh' }
    if ($Mock) { & $venvPython (Join-Path $PSScriptRoot 'gateway/server.py') --mock --echo-control $EchoControl @memoryArgs @reminderArgs @knowledgeArgs }
    else { & $venvPython (Join-Path $PSScriptRoot 'gateway/server.py') --echo-control $EchoControl @memoryArgs @reminderArgs @knowledgeArgs }
} finally {
    if ($addedDsKey) { Remove-Item Env:DEEPSEEK_API_KEY -ErrorAction SilentlyContinue }
    if ($addedKey) { Remove-Item Env:MOSS_API_KEY -ErrorAction SilentlyContinue }
}
