'use strict';
// Electron 可能还未初始化或已无法继续处理事件。只在致命异常时由独立的系统进程显示说明。
// 固定布局和命令，错误说明只作为 Text 传入，不拼到 XAML、脚本或命令行里。
const path = require('node:path');
const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
[xml]$layout = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
 Title="AI Hub" WindowStartupLocation="CenterScreen" Width="488" SizeToContent="Height"
 ResizeMode="NoResize" WindowStyle="None" AllowsTransparency="True" Background="Transparent"
 FontFamily="Microsoft YaHei UI" Foreground="#22344D">
 <Border CornerRadius="15" Background="White" Padding="26" BorderThickness="1" BorderBrush="#D8E0EA">
  <StackPanel>
   <TextBlock Foreground="#BC3F34" FontSize="13" FontWeight="DemiBold" Text="AI Hub"/>
   <TextBlock FontSize="21" FontWeight="DemiBold" Margin="0,9,0,12" Text="程序无法继续运行"/>
   <TextBlock Name="Reason" TextWrapping="Wrap" FontSize="15" LineHeight="24"/>
   <Button Name="Dismiss" Content="知道了" FontSize="14" Foreground="White"
           Background="#235BCC" BorderThickness="0" Cursor="Hand" HorizontalAlignment="Right"
           Margin="0,22,0,0" Width="94" Height="36" IsDefault="True" IsCancel="True">
    <Button.Template><ControlTemplate TargetType="Button">
      <Border Background="{TemplateBinding Background}" CornerRadius="8">
       <ContentPresenter VerticalAlignment="Center" HorizontalAlignment="Center"/>
      </Border>
    </ControlTemplate></Button.Template>
   </Button>
  </StackPanel>
 </Border>
</Window>
"@
$w = [Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader $layout))
$w.FindName('Reason').Text = $env:HUB_FAILURE_REASON
$w.FindName('Dismiss').Add_Click({ $w.Close() })
$null = $w.ShowDialog()
`;
function showFatalNotice(body, run = require('node:child_process').spawnSync) {
  const { SystemRoot, TEMP, TMP } = process.env;
  const exe = path.join(SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const r = run(exe, ['-NoProfile','-NonInteractive','-STA','-WindowStyle','Hidden','-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], {
    env: { SystemRoot, TEMP, TMP, HUB_FAILURE_REASON: body }, stdio: 'ignore', windowsHide: true,
  });
  if (r.error || r.status !== 0) {
    console.error('[fatal] 无法显示错误详情', r.error?.message || r.status);
    return false;
  }
  return true;
}
module.exports = { showFatalNotice };
