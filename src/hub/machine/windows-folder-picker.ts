// Windows PowerShell ships with .NET Framework, where FolderBrowserDialog
// uses the old tree control. Ask the shell's common file dialog for folders.
// The script is fixed. Neither repository paths nor browser input enter it.
export const windowsFolderPicker = String.raw`
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class MexFolderPicker {
    // COM methods are in vtable order. Unused slots have no call sites.
    [ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IFileDialog {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes();
        void SetFileTypeIndex();
        void GetFileTypeIndex();
        void Advise();
        void Unadvise();
        void SetOptions(uint flags);
        void GetOptions(out uint flags);
        void SetDefaultFolder();
        void SetFolder();
        void GetFolder();
        void GetCurrentSelection();
        void SetFileName();
        void GetFileName();
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel();
        void SetFileNameLabel();
        void GetResult(out IShellItem folder);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem {
        void BindToHandler();
        void GetParent();
        void GetDisplayName(uint kind, [MarshalAs(UnmanagedType.LPWStr)] out string path);
    }

    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);

    // The browser owns the last click, so Windows may start the helper
    // behind it. Raise only our own dialog once its window actually exists.
    static int ShowPicker(IFileDialog dialog) {
        using (var timer = new System.Windows.Forms.Timer { Interval = 200 })
        using (var process = System.Diagnostics.Process.GetCurrentProcess()) {
            timer.Tick += delegate {
                const uint KeepBoundsAndShow = 0x01 | 0x02 | 0x40; // SWP_NOSIZE | SWP_NOMOVE | SWP_SHOWWINDOW
                var topmost = new IntPtr(-1);
                var notTopmost = new IntPtr(-2);
                process.Refresh();
                var picker = process.MainWindowHandle;
                if (picker == IntPtr.Zero) return;
                timer.Stop();
                // A background application cannot assume it can take keyboard focus.
                // Move only this new dialog to the front and leave it unpinned.
                SetWindowPos(picker, topmost, 0, 0, 0, 0, KeepBoundsAndShow);
                SetWindowPos(picker, notTopmost, 0, 0, 0, 0, KeepBoundsAndShow);
                SetForegroundWindow(picker);
            };
            timer.Start();
            return dialog.Show(IntPtr.Zero);
        }
    }

    public static string Pick() {
        if (!Environment.UserInteractive) throw new InvalidOperationException();
        var clsid = new Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7");
        var dialog = (IFileDialog)Activator.CreateInstance(Type.GetTypeFromCLSID(clsid));
        const uint PickFolders = 0x20, ForceFileSystem = 0x40, PathMustExist = 0x800, DontAddToRecent = 0x02000000;
        uint flags;
        dialog.GetOptions(out flags);
        dialog.SetOptions(flags | PickFolders | ForceFileSystem | PathMustExist | DontAddToRecent);
        dialog.SetTitle("Choose a repository folder");
        // The background helper has no visible owner. An invisible WinForms
        // parent hides the shell dialog from the taskbar and Alt+Tab.
        // Let the picker be its own top-level window.
        int result = ShowPicker(dialog);
        if (result == unchecked((int)0x800704C7)) return ""; // Cancel
        Marshal.ThrowExceptionForHR(result);
        IShellItem folder;
        dialog.GetResult(out folder);
        string path;
        folder.GetDisplayName(0x80058000, out path); // SIGDN_FILESYSPATH
        return path;
    }
}
'@
[Console]::Write([MexFolderPicker]::Pick())
`;
