param([Parameter(Mandatory=$true)][string]$Configuration,[switch]$Launch)
$ErrorActionPreference='Stop'
$env:PSModulePath=(Join-Path $PSHOME 'Modules')+[IO.Path]::PathSeparator+$env:PSModulePath
if($Launch){
  # Windows PowerShell can exit with code 0 without running -File under
  # DETACHED_PROCESS. Give the independent worker its own hidden console.
  $arguments='-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$PSCommandPath+'" -Configuration "'+$Configuration+'"'
  $worker=Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $arguments -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru
  $worker.WaitForExit()
  exit $worker.ExitCode
}
$config=Get-Content -LiteralPath $Configuration -Raw -Encoding UTF8 | ConvertFrom-Json
function Save-Result([string]$status,[string]$errorCode){
  $result=@{status=$status;error=$errorCode;version=$config.version;previousVersion=$config.previousVersion;at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();installerExit=$script:installerExit} | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($config.resultPath+'.pending',$result)
  Move-Item -LiteralPath ($config.resultPath+'.pending') -Destination $config.resultPath -Force
}
function Verify-Installer([string]$file,[string]$expected,[string]$thumbprint){
  $algorithm=[Security.Cryptography.SHA256]::Create();$stream=[IO.File]::OpenRead($file)
  try {$actual=([BitConverter]::ToString($algorithm.ComputeHash($stream))).Replace('-','').ToLowerInvariant()} finally {$stream.Dispose();$algorithm.Dispose()}
  if($actual -ne $expected){throw 'hash'}
  if($thumbprint){$signature=Get-AuthenticodeSignature -LiteralPath $file;if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne $thumbprint){throw 'signature'}}
}
function Install-And-Check([string]$file,[string]$expectedVersion){
  $process=Start-Process -FilePath $file -ArgumentList ('/S /D='+$config.installDirectory) -WindowStyle Hidden -PassThru
  if(-not $process.WaitForExit(180000)){& taskkill.exe /PID $process.Id /T /F | Out-Null;throw 'installer'}
  if($process.ExitCode -ne 0){$script:installerExit=$process.ExitCode;throw 'installer'}
  # The installer may start the application automatically. Close only this exact executable.
  Get-Process -Name ClassroomStudent -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $config.executable} | Stop-Process -Force
  if(Test-Path -LiteralPath $config.health){Remove-Item -LiteralPath $config.health -Force}
  $client=Start-Process -FilePath $config.executable -ArgumentList @('--background',('--update-health='+$config.nonce)) -WindowStyle Hidden -PassThru
  $deadline=[DateTime]::UtcNow.AddSeconds(60)
  while([DateTime]::UtcNow -lt $deadline){
    if($client.HasExited){throw 'startup'}
    if(Test-Path -LiteralPath $config.health){
      $health=Get-Content -LiteralPath $config.health -Raw | ConvertFrom-Json
      if($health.nonce -eq $config.nonce -and $health.version -eq $expectedVersion){
        if($client.WaitForExit(5000)){throw 'startup'}
        return
      }
    }
    Start-Sleep -Milliseconds 500
  }
  throw 'startup'
}
# Keep the parent alive until the script has loaded, both packages are
# verified, and the result directory is writable. No consent changes here.
$parent=Get-Process -Id $config.parentPid -ErrorAction SilentlyContinue
Verify-Installer $config.nextFile $config.nextHash $config.nextThumbprint
Verify-Installer $config.oldFile $config.oldHash $config.oldThumbprint
[IO.File]::WriteAllText($config.ready,$config.nonce)
$stopped= -not $parent -or $parent.WaitForExit(60000)
$intent=Get-Content -LiteralPath $config.resultPath -Raw -Encoding UTF8 | ConvertFrom-Json
if($intent.status -ne 'installing' -or $intent.nonce -ne $config.nonce){exit 1}
try {
  if(-not $stopped){throw 'busy'}
  Verify-Installer $config.nextFile $config.nextHash $config.nextThumbprint
  Verify-Installer $config.oldFile $config.oldHash $config.oldThumbprint
  try {Install-And-Check $config.nextFile $config.version}
  catch {
    $updateError=if($_.Exception.Message -eq 'startup'){'startup'}else{'installer'}
    Get-Process -Name ClassroomStudent -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $config.executable} | Stop-Process -Force
    Save-Result 'failed' $updateError
    try {
      Verify-Installer $config.oldFile $config.oldHash $config.oldThumbprint
      Install-And-Check $config.oldFile $config.previousVersion
    }catch{throw 'rollback'}
    Save-Result 'rolled-back' $updateError
    return
  }
  Save-Result 'updated' 'none'
} catch {
  $code=if($_.Exception.Message -in @('hash','signature','busy','installer','startup','rollback')){$_.Exception.Message}else{'installer'}
  Save-Result 'failed' $code
  if($code -ne 'busy' -and (Test-Path -LiteralPath $config.executable)){
    $running=Get-Process -Name ClassroomStudent -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $config.executable}
    if(-not $running){Start-Process -FilePath $config.executable -ArgumentList '--background' -WindowStyle Hidden | Out-Null}
  }
}
