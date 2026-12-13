// Node's mode bits don't restrict a Windows DACL. Use the system .NET ACL APIs
// at startup only. Paths are data, never interpolated in the PowerShell program.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const validate = String.raw`
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($user, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-4')
$dir = $env:QI_ACL_DIR
if ($env:QI_ACL_CREATE -and ![IO.Directory]::Exists($dir)) {
    $sd = New-Object Security.AccessControl.DirectorySecurity
    $sd.SetSecurityDescriptorSddlForm("D:P(A;OICI;FA;;;$user)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)")
    [void][IO.Directory]::CreateDirectory($dir, $sd)
}
function Assert-PrivatePath($path, $isDir) {
    if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
    $acl = if ($isDir) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
    $sd = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    if ($sd.Owner.Value -ne $user -or !$sd.DiscretionaryAcl.Count) { throw 'owner or acl' }
    $propagates = $false
    foreach ($ace in $sd.DiscretionaryAcl) {
        if ($ace.AceType -ne 'AccessAllowed' -or $ace.SecurityIdentifier.Value -notin $trusted) { throw 'grant' }
        if (([int]$ace.AceFlags -band 7) -eq 3) { $propagates = $true }
    }
    if ($isDir -and !$propagates) { throw 'inheritance' }
}
Assert-PrivatePath $dir $true
if ($env:QI_ACL_FILE) { Assert-PrivatePath $env:QI_ACL_FILE $false }
if ($env:QI_ACL_CREATE) {
    foreach ($path in [IO.Directory]::EnumerateFiles($dir)) {
        if ([IO.Path]::GetFileName($path) -match '^(state|owner)\.sqlite($|[-.])|^api-token($|\.)') {
            Assert-PrivatePath $path $false
        }
    }
}
`;

export function checkWindowsStorage(dir, { file = '', create = false } = {}) {
  if (process.platform !== 'win32') return;
  const { SystemRoot } = process.env;
  try {
    execFileSync(join(SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', validate], {
        windowsHide: true, stdio: 'ignore', timeout: 10000,
        env: { SystemRoot, QI_ACL_DIR: dir, QI_ACL_FILE: file, QI_ACL_CREATE: create ? '1' : '' },
      });
  } catch {
    throw new Error('Unsafe or unverifiable Windows storage. Check owner, ACL and inheritance.');
  }
}
