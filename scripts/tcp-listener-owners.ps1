param([int]$Port=0)
$ErrorActionPreference='Stop'
if (-not ('StarforgeTcpOwnerTable' -as [type])) {
Add-Type -TypeDefinition @'
using System;using System.Collections.Generic;using System.Runtime.InteropServices;
public static class StarforgeTcpOwnerTable {
 [DllImport("iphlpapi.dll")] private static extern int GetExtendedTcpTable(IntPtr p,ref int size,bool order,int family,int table,int reserved);
 public static int[] Find(int port){if(port<1||port>65535)throw new ArgumentOutOfRangeException("port");var result=new HashSet<int>();foreach(int family in new[]{2,23}){bool done=false;for(int tries=0;tries<5;tries++){int size=0;int code=GetExtendedTcpTable(IntPtr.Zero,ref size,true,family,3,0);if(code!=122||size<4)throw new Exception("TCP listener size failed: "+code);IntPtr p=Marshal.AllocHGlobal(size);try{code=GetExtendedTcpTable(p,ref size,true,family,3,0);if(code==122)continue;if(code!=0)throw new Exception("TCP listener table failed: "+code);int count=Marshal.ReadInt32(p);int row=family==2?24:56;int off=family==2?8:20;int pid=family==2?20:52;if(count<0||count>(size-4)/row)throw new Exception("Invalid listener table size");for(int i=0;i<count;i++){int x=4+i*row;uint raw=(uint)Marshal.ReadInt32(p,x+off);int found=(int)(((raw&255)<<8)|((raw>>8)&255));if(found==port){int owner=Marshal.ReadInt32(p,x+pid);if(owner<=0)throw new Exception("Unverifiable listener PID");result.Add(owner);}}done=true;break;}finally{Marshal.FreeHGlobal(p);}}if(!done)throw new Exception("TCP listener table changed repeatedly");}var a=new int[result.Count];result.CopyTo(a);Array.Sort(a);return a;}
}
'@
}
function Get-StarforgeListenerOwners([int]$port){return [StarforgeTcpOwnerTable]::Find($port)}
if($Port -gt 0){ConvertTo-Json -InputObject @(Get-StarforgeListenerOwners $Port) -Compress}
