$ErrorActionPreference = 'Stop'
$PSVersionTable.PSVersion.ToString()
$dir = (Resolve-Path (Join-Path $PSScriptRoot '..\.tmp\fakeword')).Path
Set-Content "$dir\sample.pdf" 'x'; Set-Content "$dir\sample.docx" 'x'; Set-Content "$dir\in.docx" 'x'
$m = [Type]::Missing
$w = New-Object -ComObject Word.Application
$job = ('{"src":' + ("$dir\in.docx" | ConvertTo-Json) + '}') | ConvertFrom-Json
function Try-It([string]$n, [scriptblock]$b) {
  try { $r = & $b; Write-Host "OK   $n -> $(if ($null -eq $r) {'null'} else {$r.GetType().FullName})"; $r }
  catch { Write-Host "FAIL $n -> $($_.Exception.GetType().FullName): $($_.Exception.Message)"; Write-Host $_.Exception.StackTrace; if ($_.Exception.InnerException) { Write-Host "  inner: $($_.Exception.InnerException)" } }
}
$d = Try-It 'open16-missing' { $w.Documents.Open($job.src, $false, $true, $false, 'p', 'p', $false, $m, $m, 0, $m, $false, $false, $m, $true, $m) }
$d = Try-It 'open3-missing' { $w.Documents.Open($job.src, $false, $m) }
$d = Try-It 'open8' { $w.Documents.Open($job.src, $false, $true, $false, 'p', 'p', $false, 'p') }
$d = Try-It 'open9' { $w.Documents.Open($job.src, $false, $true, $false, 'p', 'p', $false, 'p', 'p') }
$d = Try-It 'open5' { $w.Documents.Open($job.src, $false, $true, $false, 'p') }
$d = Try-It 'open1' { $w.Documents.Open($job.src) }
$null = Try-It 'export14' { $d.ExportAsFixedFormat("$dir\o.pdf", 17, $false, 0, 0, 1, 1, 0, $true, $true, 1, $true, $true, $false) }
$null = Try-It 'export2' { $d.ExportAsFixedFormat("$dir\o.pdf", 17) }
$null = Try-It 'saveas2' { $d.SaveAs2("$dir\o.docx", 16) }
$null = Try-It 'close' { $d.Close(0) }
$d = Try-It 'reflect-named' { [System.__ComObject].InvokeMember('Open', [Reflection.BindingFlags]::InvokeMethod, $null, $w.Documents, [object[]]@([string]$job.src, $true, $false, 'p', $true), $null, $null, [string[]]@('FileName','ReadOnly','Visible','PasswordDocument','NoEncodingDialog')) }
$null = Try-It 'quit' { $w.Quit(0) }
Write-Host '--- calls'
Get-Content "$dir\calls.log" -Encoding UTF8
