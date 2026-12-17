# 测试用：开一个设了「防录屏」（SetWindowDisplayAffinity = WDA_EXCLUDEFROMCAPTURE 0x11）的顶层窗口，模拟云会议窗口的保护。
# 用法：powershell -NoProfile -File protected-window.ps1 -Title CloudMeeting -X 100 -Y 100 -Seconds 120 [-Affinity 17]
# 第一行输出 "HWND <句柄> AFFINITY <读回值>"；到时或标准输入关闭时自己退出。不抢焦点（显示但不激活）。
param([string]$Title = 'CloudMeeting', [int]$X = -32000, [int]$Y = -32000, [int]$Seconds = 60, [int]$Affinity = 17)
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System; using System.Drawing; using System.Runtime.InteropServices; using System.Windows.Forms;
public class HubProtectedForm : Form {
  [DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr h, uint a);
  [DllImport("user32.dll")] public static extern bool GetWindowDisplayAffinity(IntPtr h, out uint a);
  protected override bool ShowWithoutActivation { get { return true; } }
  public HubProtectedForm(string title, int x, int y) {
    Text = title; StartPosition = FormStartPosition.Manual; Location = new Point(x, y); Size = new Size(480, 320);
    ShowInTaskbar = true; BackColor = Color.SteelBlue;
    var l = new Label(); l.Text = "Protected test window"; l.ForeColor = Color.White; l.AutoSize = true; l.Location = new Point(20, 20); Controls.Add(l);
  }
}
'@
$f = New-Object HubProtectedForm($Title, $X, $Y)
$f.add_Shown({
  [void][HubProtectedForm]::SetWindowDisplayAffinity($f.Handle, [uint32]$Affinity)
  $a = [uint32]0; [void][HubProtectedForm]::GetWindowDisplayAffinity($f.Handle, [ref]$a)
  [Console]::Out.WriteLine(('HWND {0} AFFINITY {1}' -f $f.Handle.ToInt64(), $a)); [Console]::Out.Flush()
})
$t = New-Object System.Windows.Forms.Timer; $t.Interval = $Seconds * 1000; $t.add_Tick({ $f.Close() }); $t.Start()
[System.Windows.Forms.Application]::Run($f)
