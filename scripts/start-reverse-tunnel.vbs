Option Explicit
' ?? SSH ???????????node scripts/reverse-tunnel.mjs run
Dim shell, fso, node, root, script, command
If WScript.Arguments.Count <> 1 Then WScript.Quit 2
node = WScript.Arguments(0)
Set fso = CreateObject("Scripting.FileSystemObject")
If Not fso.FileExists(node) Then WScript.Quit 3
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
script = root & "\scripts\reverse-tunnel.mjs"
If Not fso.FileExists(script) Then WScript.Quit 5
Set shell = CreateObject("WScript.Shell")
command = Quote(node) & " " & Quote(script) & " run"
shell.Run command, 0, True
WScript.Quit 0
Function Quote(value)
  If InStr(value, Chr(34)) <> 0 Then WScript.Quit 4
  Quote = Chr(34) & value & Chr(34)
End Function
