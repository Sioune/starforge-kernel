Option Explicit
' ???????????? + ?? + ????????????
' ???1 = node.exe ???2 = ????????
' ?????? 5 ???????????????????????????????
Dim shell, fso, node, envFile, root, script, command
If WScript.Arguments.Count <> 2 Then WScript.Quit 2
node = WScript.Arguments(0)
envFile = WScript.Arguments(1)
Set fso = CreateObject("Scripting.FileSystemObject")
If Not fso.FileExists(node) Or Not fso.FileExists(envFile) Then WScript.Quit 3
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
script = root & "\deploy\execution-machine.mjs"
If Not fso.FileExists(script) Then WScript.Quit 5
Set shell = CreateObject("WScript.Shell")
command = Quote(node) & " " & Quote(script) & " run --env " & Quote(envFile)
shell.Run command, 0, True
WScript.Quit 0
Function Quote(value)
  If InStr(value, Chr(34)) <> 0 Then WScript.Quit 4
  Quote = Chr(34) & value & Chr(34)
End Function
