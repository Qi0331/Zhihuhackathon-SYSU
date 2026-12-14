param([string]$ProjectRoot=$env:QI_PROJECT_ROOT)
$ErrorActionPreference='Stop'

Add-Type -AssemblyName System.Windows.Forms
$f=[Windows.Forms.Form]::new()
$f.Text='小七 | 桌面 DSH 接入'
$f.StartPosition='CenterScreen'
$f.TopMost=$true
$f.ClientSize=[Drawing.Size]::new(500,288)
$f.Font=[Drawing.Font]::new('Microsoft YaHei UI',10)
function Add-QiField($type,$label,$top){
 $x=New-Object "Windows.Forms.$type"
 $x.SetBounds(24,$top,450,31)
 $x.Text=$label
 $f.Controls.Add($x)
 return $x
}
$null=Add-QiField Label 'MOSS API Key（语音）' 16
$a=Add-QiField TextBox '' 45
$a.UseSystemPasswordChar=$true
$null=Add-QiField Label 'DeepSeek API Key（Qi Mem 记忆分析）' 90
$b=Add-QiField TextBox '' 119
$b.UseSystemPasswordChar=$true
$null=Add-QiField Label '仅用于小七语音和合成验收数据，密钥不落盘。' 165
$btn=Add-QiField Button '校验密钥并准备接板（任务另行确认）' 211
$btn.Height=45
$btn.Add_Click({
 if ($a.Text.Trim() -notmatch '^\S{10,}$' -or $b.Text.Trim() -notmatch '^\S{10,}$' -or $a.Text.Trim() -eq $b.Text.Trim()) {
 [void][Windows.Forms.MessageBox]::Show('请分别填入两个不同的完整 Key。');return}
 $f.DialogResult='OK'
})
$f.AcceptButton=$btn
$f.Add_Shown({$f.Activate();$a.Focus()})
if($f.ShowDialog() -ne 'OK'){exit}
$env:MOSS_API_KEY=$a.Text.Trim()
$env:DEEPSEEK_API_KEY=$b.Text.Trim()
$a.Clear();$b.Clear();$f.Dispose()
$base=$ProjectRoot
if(!$base){$base=Split-Path (Split-Path (Split-Path $PSScriptRoot))}
$env:QI_MEM_PYTHON=Join-Path $base '.qi-memory-runtime\Scripts\python.exe'
$env:QI_MEMORY_PROVIDER='deepseek'
$env:QI_MEMORY_MODEL='deepseek-flash'
$env:QI_MEMORY_BASE_URL='https://api.deepseek.com'
$env:QI_KNOWLEDGE_MODEL=Join-Path $base '.qi-memory-models\all-MiniLM-L6-v2'
$env:HF_HUB_OFFLINE='1'
$env:ANONYMIZED_TELEMETRY='False'
$env:PYTHONUTF8='1'
$env:TEMP=Join-Path $base 'artifacts/qi-desktop-temp'
[void][IO.Directory]::CreateDirectory($env:TEMP)
$env:TMP=$env:TEMP

$env:QI_DSH_DESKTOP='1'
$device=Join-Path $base 'qi-main-acceptance/local-gateway/st7789/gateway/device-token.txt'
try {
 if (!(Test-Path -LiteralPath $env:QI_MEM_PYTHON) -or !(Test-Path -LiteralPath $device)) {
   throw '请检查验收根目录及既有设备令牌路径。'
 }
 & $env:QI_MEM_PYTHON -B "$PSScriptRoot/gateway/desktop_start.py" $device
 if($LASTEXITCODE){throw '启动未完成，请查看上方自检结果。'}
} finally {
 Remove-Item Env:MOSS_API_KEY,Env:DEEPSEEK_API_KEY
}
