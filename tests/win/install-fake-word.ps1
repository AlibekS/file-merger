# Собирает и регистрирует заглушку Word (FakeWord.cs) как COM-сервер Word.Application.
# Только для CI: пишет в HKLM. Если на компьютере есть настоящий Word — ничего не трогает.
$ErrorActionPreference = 'Stop'
if (Test-Path 'Registry::HKEY_CLASSES_ROOT\Word.Application') { throw 'Word.Application уже зарегистрирован — заглушка не нужна' }
# Кириллица в пути — нарочно: программа читает его из реестра через консольный reg.exe.
$dir = Join-Path $PSScriptRoot '..\.tmp\Заглушка Word'
New-Item -ItemType Directory -Force $dir | Out-Null
$dir = (Resolve-Path $dir).Path
$net = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319"
$exe = Join-Path $dir 'WINWORD.EXE'
& "$net\csc.exe" /nologo /codepage:65001 /target:winexe /platform:x64 /r:System.Windows.Forms.dll "/out:$exe" (Join-Path $PSScriptRoot 'FakeWord.cs')
if ($LASTEXITCODE) { throw 'csc' }
& "$net\regasm.exe" /nologo $exe /codebase "/tlb:$(Join-Path (Split-Path $dir) 'FakeWord.tlb')"
if ($LASTEXITCODE) { throw 'regasm' }
$clsid = 'HKLM:\SOFTWARE\Classes\CLSID\{6F0C5A0E-5B0E-4A53-9F0E-0A4C1F5D0002}'
Remove-Item "$clsid\InprocServer32" -Recurse -Force
New-Item "$clsid\LocalServer32" -Force | Out-Null
Set-Item "$clsid\LocalServer32" "`"$exe`" /Automation"
New-Item "HKLM:\SOFTWARE\Classes\Word.Application\CurVer" -Force | Out-Null
Set-Item "HKLM:\SOFTWARE\Classes\Word.Application\CurVer" "Word.Application.16"
Write-Host "Заглушка Word: $exe"
