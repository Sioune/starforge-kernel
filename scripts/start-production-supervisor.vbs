Option Explicit
Dim shell, fso, config, root, node, command, result
If WScript.Arguments.Count <> 2 Then WScript.Quit 2
node = WScript.Arguments(0)
config = WScript.Arguments(1)
Set fso = CreateObject("Scripting.FileSystemObject")
If Not fso.FileExists(node) Or Not fso.FileExists(config) Then WScript.Quit 3
root = fso.GetParentFolderName(WScript.ScriptFullName)
Set shell = CreateObject("WScript.Shell")
command = Quote(node) & " " & Quote(root & "\service-supervisor.mjs") & " " & Quote(config) & " run"
' GUI-subsystem launcher, hidden console, waits for supervisor lifetime.
' Periodic launches join the same persistent lease and exit if already owned.
result = shell.Run(command, 0, True)
WScript.Quit result
Function Quote(value)
  If InStr(value, Chr(34)) <> 0 Then WScript.Quit 4
  Quote = Chr(34) & value & Chr(34)
End Function
