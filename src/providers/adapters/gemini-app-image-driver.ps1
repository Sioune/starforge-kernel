param(
  [string]$PromptFile = "",
  [Parameter(Mandatory = $true)][string]$ResultFile,
  [int]$TimeoutSeconds = 1800,
  [string]$DownloadsDir = "",
  [string]$ReferenceListFile = "",
  [switch]$ProbeOnly
)

# Gemini App (Windows desktop) has no local agentapi/HTTP API.  This helper drives
# its Chromium UI through Windows UI Automation: start a new chat, type the prompt,
# wait for the image response, download it via the image menu, and report the file
# that appeared in the Downloads directory.
#
# This file is intentionally launched with Windows PowerShell 5.1 (the only
# PowerShell on the target machine).  UI Automation is not available from Node.

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms

$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Result {
  param([hashtable]$Data)
  $json = $Data | ConvertTo-Json -Depth 8 -Compress
  [System.IO.File]::WriteAllText($ResultFile, $json, $script:Utf8NoBom)
}

function New-Condition {
  param($Property, $Value)
  return [System.Windows.Automation.PropertyCondition]::new($Property, $Value)
}

function Get-ElementsByType {
  param($Root, $ControlType)
  $condition = New-Condition ([System.Windows.Automation.AutomationElement]::ControlTypeProperty) $ControlType
  return @($Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition))
}

function Find-GeminiWindow {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  $best = $null
  $bestArea = 0.0
  foreach ($w in $wins) {
    try {
      $c = $w.Current
      if ($c.ControlType -ne [System.Windows.Automation.ControlType]::Window) { continue }
      if ($c.Name -like "blob:*") { continue }
      $proc = Get-Process -Id $c.ProcessId -ErrorAction Stop
      if ($proc.ProcessName -ne "Gemini") { continue }
      $r = $c.BoundingRectangle
      $area = [double]$r.Width * [double]$r.Height
      if ($area -gt $bestArea) { $best = $w; $bestArea = $area }
    } catch { }
  }
  return $best
}

function Get-Document {
  param($Window)
  $condition = New-Condition ([System.Windows.Automation.AutomationElement]::ControlTypeProperty) ([System.Windows.Automation.ControlType]::Document)
  return $Window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
}

function Get-PageText {
  param($Window)
  $doc = Get-Document $Window
  if ($null -eq $doc) { return "" }
  try {
    $tp = $doc.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
    return [string]$tp.DocumentRange.GetText(-1)
  } catch { return "" }
}

function Get-ResponseText {
  param($Window)
  $all = $Window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $group = $null
  foreach ($e in $all) {
    try {
      if (([string]$e.Current.AutomationId) -like "model-response-message-content*") { $group = $e }
    } catch { }
  }
  if ($null -eq $group) { return "" }
  $parts = New-Object System.Collections.Generic.List[string]
  $subs = $group.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($e in $subs) {
    try {
      $name = [string]$e.Current.Name
      if ($name) { $parts.Add($name) }
    } catch { }
  }
  return ($parts -join "`n")
}

function Wait-Until {
  param([scriptblock]$Probe, [int]$Seconds = 20, [int]$IntervalMs = 500)
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    $value = & $Probe
    if ($value) { return $value }
    Start-Sleep -Milliseconds $IntervalMs
  }
  return $null
}

function Find-ElementByName {
  param($Root, $ControlType, [string]$Name)
  foreach ($e in (Get-ElementsByType $Root $ControlType)) {
    try { if ([string]$e.Current.Name -eq $Name) { return $e } } catch { }
  }
  return $null
}

function Get-ButtonNames {
  param($Window)
  $names = New-Object System.Collections.Generic.HashSet[string]
  foreach ($b in (Get-ElementsByType $Window ([System.Windows.Automation.ControlType]::Button))) {
    try { [void]$names.Add([string]$b.Current.Name) } catch { }
  }
  return $names
}

function Find-Image {
  param($Window)
  $best = $null
  $bestArea = 0.0
  foreach ($e in (Get-ElementsByType $Window ([System.Windows.Automation.ControlType]::Image))) {
    try {
      $r = $e.Current.BoundingRectangle
      $area = [double]$r.Width * [double]$r.Height
      if ($r.Width -ge 400 -and $r.Height -ge 400 -and $area -gt $bestArea) { $best = $e; $bestArea = $area }
    } catch { }
  }
  return $best
}

function Find-ImageMoreButton {
  param($Window, $Image)
  $ir = $Image.Current.BoundingRectangle
  foreach ($b in (Get-ElementsByType $Window ([System.Windows.Automation.ControlType]::Button))) {
    try {
      if ([string]$b.Current.Name -ne "更多选项") { continue }
      $r = $b.Current.BoundingRectangle
      if ($r.X -ge $ir.X -and $r.Y -ge $ir.Y -and $r.Right -le $ir.Right -and $r.Bottom -le $ir.Bottom) { return $b }
    } catch { }
  }
  return $null
}

function Get-ForegroundWindowTitle {
  try {
    Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class GeminiAppWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  public static bool ForceForeground(IntPtr hWnd) {
    for (int i = 0; i < 5; i++) {
      ShowWindow(hWnd, 9);
      SetForegroundWindow(hWnd);
      if (GetForegroundWindow() == hWnd) return true;
      keybd_event(0x12, 0, 0, UIntPtr.Zero);
      SetForegroundWindow(hWnd);
      keybd_event(0x12, 0, 2, UIntPtr.Zero);
      System.Threading.Thread.Sleep(150);
      if (GetForegroundWindow() == hWnd) return true;
    }
    return GetForegroundWindow() == hWnd;
  }
  public static string ForegroundTitle() {
    var buffer = new StringBuilder(1024);
    GetWindowText(GetForegroundWindow(), buffer, buffer.Capacity);
    return buffer.ToString();
  }
  public static IntPtr FindWindowTitled(string title) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (!IsWindowVisible(hWnd)) return true;
      var buffer = new StringBuilder(1024);
      GetWindowText(hWnd, buffer, buffer.Capacity);
      if (buffer.ToString() == title) { found = hWnd; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static IntPtr FindWindowStartingWith(string prefix) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (!IsWindowVisible(hWnd)) return true;
      var buffer = new StringBuilder(1024);
      GetWindowText(hWnd, buffer, buffer.Capacity);
      if (buffer.ToString().StartsWith(prefix)) { found = hWnd; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static int CloseWindowsStartingWith(string prefix) {
    int count = 0;
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (!IsWindowVisible(hWnd)) return true;
      var buffer = new StringBuilder(1024);
      GetWindowText(hWnd, buffer, buffer.Capacity);
      if (buffer.ToString().StartsWith(prefix)) { PostMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero); count += 1; }
      return true;
    }, IntPtr.Zero);
    return count;
  }

  public static int CloseWindowsTitled(string title) {
    int count = 0;
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (!IsWindowVisible(hWnd)) return true;
      var buffer = new StringBuilder(1024);
      GetWindowText(hWnd, buffer, buffer.Capacity);
      if (buffer.ToString() == title) { PostMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero); count += 1; }
      return true;
    }, IntPtr.Zero);
    return count;
  }
}
"@ -ErrorAction SilentlyContinue
    return [GeminiAppWin32]::ForegroundTitle()
  } catch { return "" }
}

function Close-StrayOpenDialogs {
  $null = Get-ForegroundWindowTitle
  for ($i = 0; $i -lt 4; $i++) {
    $closed = 0
    try { $closed += [GeminiAppWin32]::CloseWindowsTitled("打开") } catch { }
    try { $closed += [GeminiAppWin32]::CloseWindowsStartingWith("blob:") } catch { }
    if ($closed -le 0) { break }
    Start-Sleep -Milliseconds 350
  }
}

function Find-NewGeminiDownload {
  param($Before)
  $files = Get-ChildItem -LiteralPath $DownloadsDir -Filter "Gemini_Generated_Image_*" -File -ErrorAction SilentlyContinue
  $fresh = @()
  foreach ($f in $files) {
    if ($Before.ContainsKey($f.Name)) { continue }
    if ($f.Length -lt 10000) { continue }
    $fresh += $f
  }
  if ($fresh.Count -eq 0) { return $null }
  return ($fresh | Sort-Object LastWriteTime -Descending | Select-Object -First 1)
}

function ShortText {
  param([string]$Text, [int]$Length = 500)
  if ($null -eq $Text) { return "" }
  $flat = ($Text -replace "[`r`n`t]+", " " -replace "\s+", " ").Trim()
  if ($flat.Length -le $Length) { return $flat }
  return $flat.Substring(0, $Length)
}

$exitCode = 0
try {
  if (-not $DownloadsDir) {
    $DownloadsDir = Join-Path $env:USERPROFILE "Downloads"
  }
  if (-not (Test-Path -LiteralPath $DownloadsDir)) {
    Write-Result @{ ok = $false; code = "GEMINI_APP_DOWNLOADS_DIR_MISSING"; message = "找不到 Gemini App 下载目录：$DownloadsDir"; retryable = $false }
    exit 0
  }

  $win = Wait-Until { Find-GeminiWindow } -Seconds 15 -IntervalMs 500
  if ($null -eq $win) {
    Write-Result @{ ok = $false; code = "GEMINI_APP_NOT_RUNNING"; message = "未找到 Gemini 桌面 App 窗口。请打开并登录 Gemini App 后重试。"; retryable = $false }
    exit 0
  }

  Close-StrayOpenDialogs

  # Restoring a previously minimized Gemini window is required: its Chromium
  # accessibility tree is blank until the window has been shown at least once.
  # Gemini 1.28.1 sometimes ignores WindowPattern.SetWindowVisualState while the
  # window is minimized (causing NEW_CHAT_TIMEOUT), so call Win32 ShowWindow too.
  try {
    $null = Get-ForegroundWindowTitle
    $windowHandle = [IntPtr]$win.Current.NativeWindowHandle
    if ($windowHandle -ne [IntPtr]::Zero) {
      [void][GeminiAppWin32]::ShowWindow($windowHandle, 9)
      [void][GeminiAppWin32]::ShowWindow($windowHandle, 3)
      Start-Sleep -Milliseconds 500
    }
    $wp = $win.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern)
    $wp.SetWindowVisualState([System.Windows.Automation.WindowVisualState]::Maximized)
    Start-Sleep -Milliseconds 700
  } catch { }

  if ($ProbeOnly) {
    $doc = Get-Document $win
    $title = if ($null -ne $doc) { [string]$doc.Current.Name } else { "" }
    Write-Result @{ ok = $true; probe = $true; windowTitle = $title; message = "Gemini App window is present." }
    exit 0
  }

  if (-not $PromptFile -or -not (Test-Path -LiteralPath $PromptFile)) {
    Write-Result @{ ok = $false; code = "GEMINI_APP_PROMPT_FILE_MISSING"; message = "找不到 Gemini App 提示词临时文件。"; retryable = true }
    exit 0
  }
  # A previous failed driver run may still have a generation running in its
  # conversation.  Stop it before creating the next chat; otherwise the new
  # generation can sit queued and the stop button may appear much later.
  $oldStop = Find-ElementByName $win ([System.Windows.Automation.ControlType]::Button) "停止回答"
  if ($null -ne $oldStop) {
    try { $oldStop.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() } catch { }
    Start-Sleep -Milliseconds 600
  }

  $promptText = [System.IO.File]::ReadAllText($PromptFile, [System.Text.Encoding]::UTF8)
  $references = @()
  if ($ReferenceListFile -and (Test-Path -LiteralPath $ReferenceListFile)) {
    $refsJson = [System.IO.File]::ReadAllText($ReferenceListFile, [System.Text.Encoding]::UTF8)
    $parsedRefs = ConvertFrom-Json $refsJson
    foreach ($p in @($parsedRefs)) {
      if ($p) { $references += [string]$p }
    }
  }

  # Escape any leftover menu/dialog before navigating.
  try { [System.Windows.Forms.SendKeys]::SendWait("{ESC}") } catch { }

  $newChat = Find-ElementByName $win ([System.Windows.Automation.ControlType]::Hyperlink) "发起新对话"
  if ($null -eq $newChat) {
    # Gemini desktop 1.28.1 启动后会折叠侧边栏。此时先点「主菜单」展开，
    # 「发起新对话」才会出现在无障碍树里。
    $mainMenu = Find-ElementByName $win ([System.Windows.Automation.ControlType]::Button) "主菜单"
    if ($null -ne $mainMenu) {
      try { $mainMenu.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() } catch { }
      $newChat = Wait-Until { Find-ElementByName $win ([System.Windows.Automation.ControlType]::Hyperlink) "发起新对话" } -Seconds 15 -IntervalMs 300
    }
  }
  if ($null -eq $newChat) {
    Write-Result @{ ok = $false; code = "GEMINI_APP_NEW_CHAT_NOT_FOUND"; message = "Gemini App 界面上找不到「发起新对话」按钮（已尝试展开主菜单侧边栏），界面可能已更新。"; retryable = $false }
    exit 0
  }
  $newChat.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()

  $fresh = Wait-Until {
    $doc = Get-Document $win
    if ($null -ne $doc) {
      try {
        $normalizedTitle = (([string]$doc.Current.Name -replace '\p{Cf}', '').Trim())
        if ($normalizedTitle -eq "Google Gemini") { return $true }
      } catch { }
    }
    return $false
  } -Seconds 20 -IntervalMs 500
  if (-not $fresh) {
    Write-Result @{ ok = $false; code = "GEMINI_APP_NEW_CHAT_TIMEOUT"; message = "点击「发起新对话」后 20 秒内没有进入空白 Gemini 对话。"; retryable = $true }
    exit 0
  }
  Start-Sleep -Milliseconds 600

  $edit = Wait-Until {
    foreach ($e in (Get-ElementsByType $win ([System.Windows.Automation.ControlType]::Edit))) {
      try { if (([string]$e.Current.Name) -like "*Gemini 输入提示*") { return $e } } catch { }
    }
    return $null
  } -Seconds 15 -IntervalMs 300
  if ($null -eq $edit) {
    Write-Result @{ ok = $false; code = "GEMINI_APP_COMPOSER_NOT_FOUND"; message = "新对话已打开，但找不到 Gemini 提示输入框。"; retryable = $true }
    exit 0
  }

  $uploaded = 0
  foreach ($refPath in $references) {
    if (-not (Test-Path -LiteralPath $refPath)) { continue }
    $uploadButton = $null
    foreach ($b in (Get-ElementsByType $win ([System.Windows.Automation.ControlType]::Button))) {
      try { if (([string]$b.Current.Name) -eq "上传和工具") { $uploadButton = $b; break } } catch { }
    }
    if ($null -eq $uploadButton) {
      Write-Result @{ ok = $false; code = "GEMINI_APP_UPLOAD_BUTTON_NOT_FOUND"; message = "Gemini App 找不到「上传和工具」按钮，无法上传参考图。"; retryable = $false }
      exit 0
    }
    $uploadButton.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand()
    $uploadItem = Wait-Until {
      foreach ($mi in (Get-ElementsByType $win ([System.Windows.Automation.ControlType]::MenuItem))) {
        try { if (([string]$mi.Current.Name) -like "上传文件*") { return $mi } } catch { }
      }
      return $null
    } -Seconds 8 -IntervalMs 250
    if ($null -eq $uploadItem) {
      Write-Result @{ ok = $false; code = "GEMINI_APP_UPLOAD_MENU_ITEM_NOT_FOUND"; message = "Gemini App 的「上传和工具」菜单里找不到「上传文件」。"; retryable = $false }
      exit 0
    }
    $uploadItem.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    $dialogHwnd = Wait-Until {
      $h = [GeminiAppWin32]::FindWindowTitled("打开")
      if ($h -ne [IntPtr]::Zero) { return $h }
      return $null
    } -Seconds 20 -IntervalMs 250
    if ($null -eq $dialogHwnd) {
      Write-Result @{ ok = $false; code = "GEMINI_APP_UPLOAD_DIALOG_MISSING"; message = "点击上传文件后 20 秒内没有出现文件选择对话框。"; retryable = $true }
      exit 0
    }
    if (-not [GeminiAppWin32]::ForceForeground($dialogHwnd)) {
      try { Close-StrayOpenDialogs } catch { }
      Write-Result @{ ok = $false; code = "GEMINI_APP_UPLOAD_DIALOG_NOT_FOCUSED"; message = "参考图文件对话框已打开但无法取得前台焦点。"; retryable = $true }
      exit 0
    }
    try { [System.Windows.Forms.Clipboard]::SetText($refPath) } catch { }
    Start-Sleep -Milliseconds 250
    [System.Windows.Forms.SendKeys]::SendWait("^v")
    Start-Sleep -Milliseconds 500
    [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
    $dialogClosed = Wait-Until { [GeminiAppWin32]::FindWindowTitled("打开") -eq [IntPtr]::Zero } -Seconds 15 -IntervalMs 300
    if (-not $dialogClosed) {
      try { Close-StrayOpenDialogs } catch { }
      Write-Result @{ ok = $false; code = "GEMINI_APP_REFERENCE_UPLOAD_FAILED"; message = "参考图文件对话框没有关闭（文件名可能无效）；未提交生图任务。"; retryable = $false }
      exit 0
    }
    Start-Sleep -Milliseconds 1200
    $uploaded += 1
  }

  $valuePattern = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
  $valuePattern.SetValue($promptText)
  Start-Sleep -Milliseconds 500

  $send = Wait-Until { Find-ElementByName $win ([System.Windows.Automation.ControlType]::Button) "发送" } -Seconds 10 -IntervalMs 200
  if ($null -eq $send) {
    try { $edit.SetFocus() } catch { }
    [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
  } else {
    $send.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
  }

  $sentAt = Get-Date
  $deadline = $sentAt.AddSeconds($TimeoutSeconds)
  $stopSeen = $false
  $noStopPolls = 0
  $followUps = 0
  $completed = $false
  $failure = $null
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 900
    $names = Get-ButtonNames $win
    if ($names.Contains("分享图片")) { $completed = $true; break }
    $hasStop = $names.Contains("停止回答")
    if ($hasStop) { $stopSeen = $true; $noStopPolls = 0 } else { $noStopPolls += 1 }

    $response = Get-ResponseText $win
    if ($response -match "RESOURCE_EXHAUSTED|exhausted your capacity|image generation quota exceeded|quota.{0,20}(reset|exceeded)|配额.{0,12}(耗尽|不足|已用完|达到上限)|配额.{0,20}重置") {
      $failure = @{ ok = $false; code = "GEMINI_APP_IMAGE_QUOTA_EXHAUSTED"; message = "Gemini App 生图配额已耗尽（或达到上限）：" + (ShortText $response 500); retryable = $false }
      break
    }
    if ($response -match "请(先)?登录|sign in to continue|无法完成图片|Unable to generate|can't generate|couldn't generate|image generation is not available") {
      $failure = @{ ok = $false; code = "GEMINI_APP_IMAGE_UNAVAILABLE"; message = "Gemini App 没有生成图片：" + (ShortText $response 500); retryable = $false }
      break
    }
    if (-not $hasStop -and $noStopPolls -ge 3 -and $stopSeen) {
      Start-Sleep -Milliseconds 800
      $recheckNames = Get-ButtonNames $win
      if ($recheckNames.Contains("停止回答")) { $noStopPolls = 0; continue }
      if ($recheckNames.Contains("分享图片")) { $completed = $true; break }
      $late = Get-ResponseText $win
      if ($late -match "工具调用.{0,20}(?:额度|上限)|工具调用.{0,20}耗尽|tool[ -]?call.{0,20}(?:limit|quota)") {
        if ($followUps -lt 1) {
          $followComposer = Wait-Until {
            foreach ($e in (Get-ElementsByType $win ([System.Windows.Automation.ControlType]::Edit))) {
              try { if (([string]$e.Current.Name) -like "*Gemini 输入提示*") { return $e } } catch { }
            }
            return $null
          } -Seconds 10 -IntervalMs 300
          if ($null -ne $followComposer) {
            $followComposer.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue("需要，请继续按原提示词生成完整图片。")
            Start-Sleep -Milliseconds 300
            $followSend = Wait-Until { Find-ElementByName $win ([System.Windows.Automation.ControlType]::Button) "发送" } -Seconds 10 -IntervalMs 250
            if ($null -ne $followSend) {
              $followSend.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
              $followUps += 1
              $sentAt = Get-Date
              $stopSeen = $false
              $noStopPolls = 0
              continue
            }
          }
        }
        $failure = @{ ok = $false; code = "GEMINI_APP_TOOL_CALL_LIMIT"; message = "Gemini App 单次回复的工具调用额度已耗尽：" + (ShortText $late 500); retryable = $true }
        break
      }
      if ($late -match "RESOURCE_EXHAUSTED|exhausted your capacity|image generation quota exceeded|quota.{0,20}(reset|exceeded)|配额.{0,12}(耗尽|不足|已用完|达到上限)") {
        $failure = @{ ok = $false; code = "GEMINI_APP_IMAGE_QUOTA_EXHAUSTED"; message = "Gemini App 生图配额已耗尽（或达到上限）：" + (ShortText $late 500); retryable = $false }
      } else {
        $failure = @{ ok = $false; code = "GEMINI_APP_IMAGE_MISSING"; message = "Gemini App 回复了文字但没有生成可下载的图片：" + (ShortText $late 500); retryable = $false }
      }
      break
    }
  }

  if (-not $completed) {
    if ($null -ne $failure) { Write-Result $failure; exit 0 }
    Write-Result @{ ok = $false; code = "GEMINI_APP_TIMEOUT"; message = "Gemini App 在 $TimeoutSeconds 秒内没有生成可下载的图片。"; retryable = $true }
    exit 0
  }

  Start-Sleep -Milliseconds 600
  $image = Wait-Until { Find-Image $win } -Seconds 15 -IntervalMs 500
  if ($null -eq $image) {
    Write-Result @{ ok = $false; code = "GEMINI_APP_IMAGE_ELEMENT_MISSING"; message = "Gemini App 已显示生成完成，但找不到图片元素。"; retryable = $false }
    exit 0
  }
  $more = Wait-Until { Find-ImageMoreButton $win $image } -Seconds 8 -IntervalMs 250
  if ($null -eq $more) {
    Write-Result @{ ok = $false; code = "GEMINI_APP_IMAGE_MENU_NOT_FOUND"; message = "Gemini App 的生成图片上没有「更多选项」按钮。"; retryable = $false }
    exit 0
  }

  $before = @{}
  Get-ChildItem -LiteralPath $DownloadsDir -Filter "Gemini_Generated_Image_*" -File -ErrorAction SilentlyContinue | ForEach-Object { $before[$_.Name] = $true }

  $more.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand()
  $downloadItem = Wait-Until {
    foreach ($mi in (Get-ElementsByType $win ([System.Windows.Automation.ControlType]::MenuItem))) {
      try { if (([string]$mi.Current.Name) -eq "下载") { return $mi } } catch { }
    }
    return $null
  } -Seconds 8 -IntervalMs 250
  if ($null -eq $downloadItem) {
    Write-Result @{ ok = $false; code = "GEMINI_APP_DOWNLOAD_MENU_NOT_FOUND"; message = "Gemini App 图片菜单里找不到「下载」。"; retryable = $false }
    exit 0
  }
  # A failed previous attempt can leave a blob save dialog open. Accepting that
  # stale dialog would return the previous job's image (wrong retrieval). Clean
  # stale dialogs and require a fresh blob window for this download.
  Close-StrayOpenDialogs
  $staleBlob = [GeminiAppWin32]::FindWindowStartingWith("blob:")
  if ($staleBlob -ne [IntPtr]::Zero) { Close-StrayOpenDialogs }
  $downloadItem.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()

  # The image is prepared asynchronously; a native save dialog titled
  # "blob:null/..." opens a few seconds later and becomes foreground.  Accept
  # its default filename in Downloads (the app chooses a unique suffix itself).
  $dialogHwnd = Wait-Until {
    $h = [GeminiAppWin32]::FindWindowStartingWith("blob:")
    if ($h -ne [IntPtr]::Zero) { return $h }
    return $null
  } -Seconds 30 -IntervalMs 500
  if ($null -eq $dialogHwnd) {
    Write-Result @{ ok = $false; code = "GEMINI_APP_DOWNLOAD_DIALOG_MISSING"; message = "点击「下载」后 30 秒内没有出现保存对话框。"; retryable = $true }
    exit 0
  }
  if (-not [GeminiAppWin32]::ForceForeground($dialogHwnd)) {
    try { Close-StrayOpenDialogs } catch { }
    Write-Result @{ ok = $false; code = "GEMINI_APP_DOWNLOAD_DIALOG_NOT_FOCUSED"; message = "保存对话框已打开但无法取得前台焦点。"; retryable = $true }
    exit 0
  }
  [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")

  $newFile = Wait-Until { Find-NewGeminiDownload $before } -Seconds 30 -IntervalMs 500
  if ($null -eq $newFile) {
    Write-Result @{ ok = $false; code = "GEMINI_APP_DOWNLOAD_FILE_MISSING"; message = "保存对话框已确认，但下载目录里没有出现新的 Gemini 图片文件。"; retryable = $true }
    exit 0
  }

  # Wait until the writer has finished (size stable for two reads, and make sure
  # reading is possible).  A temp file with a non-image extension is ignored by
  # the caller's mime check, so only accept the generated image extension.
  $lastLength = -1
  $stable = 0
  for ($i = 0; $i -lt 30; $i++) {
    $len = 0
    try { $len = (Get-Item -LiteralPath $newFile.FullName).Length } catch { $len = 0 }
    if ($len -gt 0 -and $len -eq $lastLength) { $stable += 1 } else { $stable = 0 }
    $lastLength = $len
    if ($stable -ge 2) { break }
    Start-Sleep -Milliseconds 400
  }
  $newFile = Get-Item -LiteralPath $newFile.FullName
  Write-Result @{ ok = $true; path = $newFile.FullName; bytes = $newFile.Length; downloadName = $newFile.Name; uploadedReferences = $uploaded }
  exit 0
}
catch {
  $message = "Gemini App 自动化出错：" + (ShortText ([string]$_.Exception.Message) 600)
  Write-Result @{ ok = $false; code = "GEMINI_APP_AUTOMATION_ERROR"; message = $message; retryable = $true }
  exit 0
}
