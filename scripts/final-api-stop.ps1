param([Parameter(Mandatory=$true)][int]$ProcessId,[Parameter(Mandatory=$true)][string]$ExpectedBirth,
  [Parameter(Mandatory=$true)][string]$ExpectedCommandHash,[ValidateRange(1024,65535)][int]$ExpectedPort=8788,
  [ValidateRange(100,15000)][int]$MaxHoldMs=5000,[string]$ExitReceipt='')
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
public static class StarforgeApiHandle {
  public static long CimTicks(long ticks) { return ticks - ticks % 10; }
  public static string ReadCommand(int milliseconds) {
    // Console.In.ReadLineAsync can synchronously block on Windows PowerShell.
    // Read on a background pool thread so the native owner always enforces the
    // freeze deadline even when its parent leaves stdin open without writing.
    var pending = Task.Run(() => Console.ReadLine());
    if (!pending.Wait(milliseconds)) throw new TimeoutException("API freeze protocol expired");
    return pending.Result;
  }
  [DllImport("kernel32.dll",SetLastError=true)] public static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
  [DllImport("kernel32.dll",SetLastError=true)] public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll",SetLastError=true)] public static extern bool GetProcessTimes(IntPtr handle,out long created,out long exited,out long kernel,out long user);
  [DllImport("kernel32.dll",SetLastError=true)] public static extern bool TerminateProcess(IntPtr handle,uint code);
  [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr handle,uint timeout);
  [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr handle);
  [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr handle);
}
'@
$handle=[IntPtr]::Zero; $frozen=$false; $terminated=$false
function Output([string]$line){[Console]::Out.WriteLine($line);[Console]::Out.Flush()}
function Command([int]$milliseconds){return [StarforgeApiHandle]::ReadCommand($milliseconds)}
function CheckIdentity {
  $row=Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$ProcessId"
  if(!$row -or $row.Name -ne 'node.exe' -or !$row.CommandLine){throw 'Verified API command unavailable'}
  $hash=[Security.Cryptography.SHA256]::Create()
  try{$actual=([BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$row.CommandLine)))).Replace('-','').ToLowerInvariant()}finally{$hash.Dispose()}
  if($actual -ne $ExpectedCommandHash -or $row.CreationDate.ToUniversalTime().Ticks.ToString() -ne $ExpectedBirth){throw 'Verified API full command or birth changed'}
  $listeners=[Collections.Generic.HashSet[int]]::new()
  $table=@(& (Join-Path $env:SystemRoot 'System32/netstat.exe') -ano)
  if($LASTEXITCODE -ne 0){throw 'API listener evidence unavailable'}
  foreach($line in $table){
    $parts=$line.Trim() -split '\s+'
    if($parts.Length -eq 5 -and $parts[0] -eq 'TCP' -and $parts[3] -eq 'LISTENING' -and $parts[1] -match ":$ExpectedPort`$"){[void]$listeners.Add([int]$parts[4])}
  }
  if($listeners.Count -ne 1 -or !$listeners.Contains($ProcessId)){throw 'Unique API listener owner changed'}
}
try {
  if($ProcessId -le 0 -or $ExpectedBirth -notmatch '^\d+$' -or $ExpectedCommandHash -notmatch '^[a-f0-9]{64}$'){throw 'Invalid API process identity'}
  # Query + suspend/resume + terminate + synchronize rights on one process only.
  $handle=[StarforgeApiHandle]::OpenProcess(0x101801,$false,$ProcessId)
  if($handle -eq [IntPtr]::Zero){throw 'Cannot open verified API process handle'}
  [long]$created=0;[long]$ended=0;[long]$kernel=0;[long]$user=0
  if(![StarforgeApiHandle]::GetProcessTimes($handle,[ref]$created,[ref]$ended,[ref]$kernel,[ref]$user)){throw 'Cannot verify API handle birth'}
  $birth=[DateTime]::FromFileTimeUtc($created).Ticks
  # CIM records process creation with microsecond precision. Compare native
  # FILETIME at that same precision while retaining this exact native handle.
  if([StarforgeApiHandle]::CimTicks($birth) -ne [long]::Parse($ExpectedBirth)){throw 'API handle birth changed'}
  if($ExitReceipt -and (![IO.Path]::IsPathRooted($ExitReceipt) -or [IO.File]::Exists($ExitReceipt))){throw 'Exit receipt must be a new absolute file'}
  CheckIdentity
  Output 'HANDLE_READY'
  $command=Command 60000
  if($command -eq 'FREEZE'){
    CheckIdentity
    if([StarforgeApiHandle]::NtSuspendProcess($handle) -ne 0){throw 'Cannot freeze verified API host'}
    $frozen=$true; Output 'API_FROZEN'
    $held=[Diagnostics.Stopwatch]::StartNew()
    do {
      $remaining=[int][Math]::Max(1,$MaxHoldMs-$held.ElapsedMilliseconds)
      $command=Command $remaining
      if($held.ElapsedMilliseconds -ge $MaxHoldMs){throw 'API freeze deadline reached'}
      if($command -eq 'CHECK'){Output 'API_FROZEN_PROOF';continue}
      if($command -eq 'KILL'){
        if($held.ElapsedMilliseconds -ge $MaxHoldMs){throw 'API freeze deadline reached before termination'}
        if([StarforgeApiHandle]::WaitForSingleObject($handle,0) -ne 0 -and ![StarforgeApiHandle]::TerminateProcess($handle,0)){throw 'Verified API handle did not terminate'}
        if([StarforgeApiHandle]::WaitForSingleObject($handle,2000) -ne 0){throw 'Verified API exit not observed'}
        $terminated=$true; $frozen=$false
        # Preserve the confirmed exit outcome even if its durable receipt later
        # fails to write. The parent must enter maintenance recovery, never claim
        # that only environment bytes changed while a new host kept flags off.
        Output 'API_EXITED'
        if($ExitReceipt){
          try{
            $receipt=@{exited=$true;pid=$ProcessId;birth=$ExpectedBirth;commandSha256=$ExpectedCommandHash;at=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json -Compress
            $stream=[IO.File]::Open($ExitReceipt,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read)
            try{$bytes=[Text.UTF8Encoding]::new($false).GetBytes($receipt);$stream.Write($bytes,0,$bytes.Length);$stream.Flush($true)}finally{$stream.Dispose()}
            Output 'API_EXIT_RECEIPT_SAVED'
          }catch{Output 'API_EXIT_RECEIPT_FAILED';throw}
        }
        break
      }
      if($command -eq 'RESUME' -or $null -eq $command){break}
      throw 'Unexpected final API command'
    }while($held.ElapsedMilliseconds -lt $MaxHoldMs)
  }elseif($command -ne 'RESUME' -and $null -ne $command){throw 'Unexpected handle command'}
}finally{
  # EOF, timeout, exceptions and parent failure all release the frozen API.
  # No child process, browser, profile or release directory is touched.
  if($frozen -and !$terminated){
    if([StarforgeApiHandle]::NtResumeProcess($handle) -ne 0 -and [StarforgeApiHandle]::WaitForSingleObject($handle,0) -ne 0){throw 'API resume failed'}
    $frozen=$false
  }
  if($handle -ne [IntPtr]::Zero){[StarforgeApiHandle]::CloseHandle($handle) | Out-Null}
  if(!$terminated){Output 'API_RELEASED'}
}
