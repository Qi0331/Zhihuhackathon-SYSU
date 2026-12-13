param(
    [string]$Port = 'COM7',
    [Parameter(Mandatory=$true)][string]$GatewayIP
)
$ErrorActionPreference='Stop'
$python = Join-Path $PSScriptRoot 'gateway/.venv/Scripts/python.exe'
if (!(Test-Path -LiteralPath $python) -and $env:QI_MEM_PYTHON) { $python = $env:QI_MEM_PYTHON }
if (!(Test-Path -LiteralPath $python)) { throw '请先运行 .\start-gateway.ps1 -Mock 安装网关环境。' }
$parsed = $null
if (![System.Net.IPAddress]::TryParse($GatewayIP, [ref]$parsed) -or $GatewayIP -eq '127.0.0.1' -or $GatewayIP -eq '0.0.0.0') {
    throw 'Use the computer LAN IPv4 address printed by the gateway.'
}
& $python (Join-Path $PSScriptRoot 'tools/configure_device.py') --port $Port --url "ws://${GatewayIP}:8765/device" --reboot
if ($LASTEXITCODE -ne 0) { throw 'Device configuration failed; close serial monitors and verify MOSS firmware is running.' }
