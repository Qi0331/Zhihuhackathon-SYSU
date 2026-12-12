# Only invoked with the fixed synthetic corpus on stdin. Never open audio hardware.
param([Parameter(Mandatory=$true)][string]$Directory, [switch]$Dialogue)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
$cases = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -AssemblyName System.Speech
$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
    $voice.SelectVoiceByHints('NotSet', 'NotSet', 0, [System.Globalization.CultureInfo]::GetCultureInfo('zh-CN'))
    if ($voice.Voice.Culture.Name -ne 'zh-CN') { throw 'Chinese speech voice not installed' }
    $rate = if ($Dialogue) { 16000 } else { 24000 }
    $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new($rate, 'Sixteen', 'Mono')
    foreach ($case in $cases) {
        if ($Dialogue) {
            if ($case.id -cne 'request') { throw 'Invalid dialogue sample' }
        } elseif ($case.id -cnotmatch '^([A-F]-(old|safe)|V(0[1-9]|[12][0-9]|30))$') { throw 'Invalid sample id' }
        $voice.SetOutputToWaveFile((Join-Path $Directory ($case.id + '.wav')), $format)
        $voice.Speak($case.text)
        $voice.SetOutputToNull()
    }
    Write-Output $voice.Voice.Name
} finally {
    $voice.Dispose()
}
