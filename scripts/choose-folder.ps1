param([switch]$CompileOnly)

# Node decodes stdout as UTF-8. Windows PowerShell otherwise replaces characters
# outside the console code page (including Chinese folder names) with '?'.
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

# The Windows Common Item Dialog is the Explorer-style folder chooser. The
# older FolderBrowserDialog draws a large tree view and does not match Explorer.
$source = @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

[ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IFileDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(uint count, IntPtr filters);
    void SetFileTypeIndex(uint index);
    void GetFileTypeIndex(out uint index);
    void Advise(IntPtr events, out uint cookie);
    void Unadvise(uint cookie);
    void SetOptions(uint options);
    void GetOptions(out uint options);
    void SetDefaultFolder(IShellItem item);
    void SetFolder(IShellItem item);
    void GetFolder(out IShellItem item);
    void GetCurrentSelection(out IShellItem item);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
    void GetFileName(out IntPtr name);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void GetResult(out IShellItem item);
    void AddPlace(IShellItem item, int placement);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string extension);
    void Close(int result);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr filter);
}

[ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IShellItem {
    void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, out IntPtr result);
    void GetParent(out IShellItem parent);
    void GetDisplayName(uint kind, out IntPtr name);
    void GetAttributes(uint mask, out uint attributes);
    void Compare(IShellItem other, uint hint, out int order);
}

public static class ValrynFolderPicker {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool EnumThreadWindows(uint thread, WindowCallback callback, IntPtr data);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool MoveWindow(IntPtr window, int x, int y, int width, int height, bool repaint);
    delegate bool WindowCallback(IntPtr window, IntPtr data);

    static Timer SizeDialog() {
        uint thread = GetCurrentThreadId();
        Timer timer = new Timer { Interval = 50 };
        timer.Tick += delegate {
            EnumThreadWindows(thread, delegate(IntPtr window, IntPtr data) {
                if (!IsWindowVisible(window)) return true;
                var area = Screen.FromHandle(window).WorkingArea;
                int width = (int)(area.Width * 0.85);
                int height = (int)(area.Height * 0.85);
                MoveWindow(window, area.Left + (area.Width - width) / 2,
                    area.Top + (area.Height - height) / 2, width, height, true);
                timer.Stop();
                return false;
            }, IntPtr.Zero);
        };
        timer.Start();
        return timer;
    }
    public static void Check() {
        object instance = Activator.CreateInstance(Type.GetTypeFromCLSID(
            new Guid("dc1c5a9c-e88a-4dde-a5a1-60f82a20aef7")));
        try {
            IFileDialog dialog = (IFileDialog)instance;
            uint options;
            dialog.GetOptions(out options);
            dialog.SetOptions(options | 0x20 | 0x40 | 0x800);
        } finally { Marshal.ReleaseComObject(instance); }
    }
    public static string Choose() {
        SetProcessDPIAware();
        object instance = Activator.CreateInstance(Type.GetTypeFromCLSID(
            new Guid("dc1c5a9c-e88a-4dde-a5a1-60f82a20aef7")));
        IFileDialog dialog = (IFileDialog)instance;
        try {
            uint options;
            dialog.GetOptions(out options);
            dialog.SetOptions(options | 0x20 | 0x40 | 0x800); // Pick folders, filesystem, existing path.
            dialog.SetTitle("Choose a folder for Valryn Studio");
            int result;
            using (Timer sizing = SizeDialog()) {
                result = dialog.Show(IntPtr.Zero);
            }
            if (result == unchecked((int)0x800704C7)) return null; // Cancelled.
            if (result != 0) Marshal.ThrowExceptionForHR(result);
            IShellItem item;
            dialog.GetResult(out item);
            try {
                IntPtr name;
                item.GetDisplayName(0x80058000, out name); // SIGDN_FILESYSPATH
                try { return Marshal.PtrToStringUni(name); }
                finally { Marshal.FreeCoTaskMem(name); }
            } finally { Marshal.ReleaseComObject(item); }
        } finally { Marshal.ReleaseComObject(instance); }
    }
}
'@

Add-Type -TypeDefinition $source -ReferencedAssemblies System.Windows.Forms,System.Drawing -ErrorAction Stop
if (-not $CompileOnly) {
    $selected = [ValrynFolderPicker]::Choose()
    if ($selected) { [Console]::Out.Write($selected) }
}
