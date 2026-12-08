# ── Nexus site probe (Neil, 12/07/2026 - website tracking, no browser extension) ─
# A long-lived helper the agent starts only while app tracking is on. For each
# line "q" on stdin it reads the ADDRESS BAR of the foreground browser window
# through Windows UI Automation (the same accessibility API screen readers
# use) and writes one line back: what the address bar shows, or an empty line.
#
# What it never does: read page content, read any other window, run while the
# address bar has the keyboard focus (that would be a search being typed), or
# keep anything. The agent reduces the answer to the bare HOSTNAME before it
# leaves the PC, and the server does it again (agent_stretches.clean_host).
#
# Chromium browsers (Chrome, Edge, Brave, Opera, Vivaldi): the first editable
# box in the window's own UI is the address bar. Firefox names it urlbar-input.

Add-Type -ReferencedAssemblies UIAutomationClient, UIAutomationTypes -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Windows.Automation;

public static class SiteProbe {
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();

    static IntPtr cachedHwnd = IntPtr.Zero;
    static AutomationElement cachedBar = null;

    static AutomationElement FindBar(AutomationElement win) {
        AutomationElement bar = win.FindFirst(TreeScope.Descendants,
            new PropertyCondition(AutomationElement.AutomationIdProperty, "urlbar-input"));
        if (bar != null) return bar;
        Condition edit = new AndCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit),
            new PropertyCondition(AutomationElement.IsValuePatternAvailableProperty, true));
        return win.FindFirst(TreeScope.Descendants, edit);
    }

    public static string Read() {
        try {
            IntPtr hwnd = GetForegroundWindow();
            if (hwnd == IntPtr.Zero) return "";
            if (hwnd != cachedHwnd || cachedBar == null) {
                cachedHwnd = hwnd;
                cachedBar = FindBar(AutomationElement.FromHandle(hwnd));
            }
            if (cachedBar == null) return "";
            if (cachedBar.Current.HasKeyboardFocus) return "";   // someone is typing in it
            object p;
            if (!cachedBar.TryGetCurrentPattern(ValuePattern.Pattern, out p)) return "";
            string v = ((ValuePattern)p).Current.Value ?? "";
            return v.Replace("\r", "").Replace("\n", "");
        } catch (Exception) {
            cachedHwnd = IntPtr.Zero; cachedBar = null;          // window closed / tab torn off: look again next time
            return "";
        }
    }
}
"@

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($line -eq $null) { break }                               # the agent closed us
    if ($line -eq "q") { [Console]::Out.WriteLine([SiteProbe]::Read()); [Console]::Out.Flush() }
}
