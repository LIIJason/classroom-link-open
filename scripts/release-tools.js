import {execFileSync} from 'node:child_process';
export function windowsPublisher(file){
  if(process.platform!=='win32')throw new Error('发布签名检查必须在Windows执行');
  const script='$ErrorActionPreference="Stop";$env:PSModulePath=(Join-Path $PSHOME "Modules")+[IO.Path]::PathSeparator+$env:PSModulePath;$s=Get-AuthenticodeSignature -LiteralPath $env:CLASSROOM_RELEASE_FILE;$eku=@($s.SignerCertificate.Extensions | Where-Object {$_.Oid.Value -eq "2.5.29.37"} | ForEach-Object {$_.EnhancedKeyUsages} | ForEach-Object {$_.Value}); @{verified=($s.Status -eq "Valid");status=[string]$s.Status;timestamped=($null -ne $s.TimeStamperCertificate);codeSigning=($eku -contains "1.3.6.1.5.5.7.3.3");subject=if($s.SignerCertificate){$s.SignerCertificate.Subject}else{$null};thumbprint=if($s.SignerCertificate){$s.SignerCertificate.Thumbprint}else{$null}} | ConvertTo-Json -Compress';
  return JSON.parse(execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{env:{...process.env,CLASSROOM_RELEASE_FILE:file},encoding:'utf8',windowsHide:true}));
}
