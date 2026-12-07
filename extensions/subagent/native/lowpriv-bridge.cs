// Win32 AppContainer bridge for task-scoped ACL leases. Built using .NET Framework 4.x.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;

internal static class LowPrivBridge
{
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const uint DUPLICATE_SAME_ACCESS = 0x00000002;
    private const uint INFINITE = 0xFFFFFFFF;
    private const uint SYNCHRONIZE = 0x00100000;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const int JobObjectExtendedLimitInformation = 9;

    private const int STD_INPUT_HANDLE = -10;
    private const int STD_OUTPUT_HANDLE = -11;
    private const int STD_ERROR_HANDLE = -12;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public uint dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DuplicateHandle(
        IntPtr hSourceProcessHandle,
        IntPtr hSourceHandle,
        IntPtr hTargetProcessHandle,
        out IntPtr lpTargetHandle,
        uint dwDesiredAccess,
        bool bInheritHandle,
        uint dwOptions);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInformationClass, IntPtr lpJobObjectInformation, uint cbJobObjectInformationLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint timeout);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

    private const string PackageName = "Pi.Subagent.ToolRunner";
    private const string Version = "4";
    private const uint Suspended = 4, Extended = 0x80000;
    private const int SetupFailed = 83;

    [StructLayout(LayoutKind.Sequential)] private struct STARTUPINFOEX { public STARTUPINFO Start; public IntPtr List; }
    [StructLayout(LayoutKind.Sequential)] private struct CAPS { public IntPtr Package, Values; public uint Count, Reserved; }
    [StructLayout(LayoutKind.Sequential)] private struct SidAttr { public IntPtr Sid; public uint Flags; }

    [DllImport("userenv.dll", CharSet=CharSet.Unicode)] private static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr capabilities, uint count, out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)] private static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)] private static extern int GetAppContainerFolderPath(string sid, out IntPtr path);
    [DllImport("advapi32.dll")] private static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("kernelbase.dll", CharSet=CharSet.Unicode, SetLastError=true)] private static extern bool DeriveCapabilitySidsFromName(string name, out IntPtr groups, out int groupCount, out IntPtr capabilities, out int count);
    [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr ptr);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr key, IntPtr value, IntPtr size, IntPtr old, IntPtr returned);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] private static extern bool CreateProcessW(string app,StringBuilder command,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref STARTUPINFOEX info,out PROCESS_INFORMATION child);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] private static extern uint SetErrorMode(uint mode);

    private static SecurityIdentifier PackageSid(bool create)
    {
        IntPtr sid = IntPtr.Zero;
        int hr = create ? CreateAppContainerProfile(PackageName, PackageName, "Pi subagent tools", IntPtr.Zero, 0, out sid) : unchecked((int)0x800700b7);
        if (hr == unchecked((int)0x800700b7)) hr = DeriveAppContainerSidFromAppContainerName(PackageName, out sid);
        Marshal.ThrowExceptionForHR(hr);
        try { return new SecurityIdentifier(sid); } finally { FreeSid(sid); }
    }

    // A named capability is carried by this dispatch only. Tasks share the package's
    // network policy without sharing the SID which authorizes file writes.
    private static SecurityIdentifier Capability(string name)
    {
        IntPtr groups, caps; int groupCount, count;
        if (!DeriveCapabilitySidsFromName(name,out groups,out groupCount,out caps,out count)) throw LastError("derive capability SID");
        try {
            if (count < 1) throw new IOException("missing capability SID");
            return new SecurityIdentifier(Marshal.ReadIntPtr(caps));
        } finally {
            FreeSidArray(groups,groupCount); FreeSidArray(caps,count);
        }
    }
    private static void FreeSidArray(IntPtr array,int count)
    {
        if (array == IntPtr.Zero) return;
        for(int i=0;i<count;i++) LocalFree(Marshal.ReadIntPtr(array,i*IntPtr.Size));
        LocalFree(array);
    }
    private static string ProfilePath(SecurityIdentifier package)
    {
        IntPtr path; Marshal.ThrowExceptionForHR(GetAppContainerFolderPath(package.Value,out path));
        try { return Marshal.PtrToStringUni(path); } finally { Marshal.FreeCoTaskMem(path); }
    }
    // Windows provisions its package grant as a critical ACE. A second deny
    // entry does not replace that grant. Narrow the original ACE in place so
    // its other flags and unrelated trustees' permissions survive an upgrade.
    private const FileSystemRights ProfileWrite = FileSystemRights.Write | FileSystemRights.Delete |
        FileSystemRights.DeleteSubdirectoriesAndFiles | FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;

    private static bool HasWritablePackageGrant(KnownAce ace, SecurityIdentifier package)
    {
        var qualified = ace as QualifiedAce;
        return qualified != null && qualified.AceQualifier == AceQualifier.AccessAllowed &&
            ace.SecurityIdentifier.Equals(package) && (ace.AccessMask & (int)ProfileWrite) != 0;
    }

    private static bool ProtectProfileEntry(FileSystemInfo item, SecurityIdentifier package, bool repair)
    {
        bool directory = (item.Attributes & FileAttributes.Directory) != 0;
        if ((item.Attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("redirected AppContainer profile entry: " + item.FullName);
        FileSystemSecurity security = directory
            ? (FileSystemSecurity)((DirectoryInfo)item).GetAccessControl(AccessControlSections.Access)
            : ((FileInfo)item).GetAccessControl(AccessControlSections.Access);
        var descriptor = new RawSecurityDescriptor(security.GetSecurityDescriptorBinaryForm(), 0);
        var acl = descriptor.DiscretionaryAcl;
        if (acl == null) throw new IOException("AppContainer profile has no discretionary ACL");
        bool changed = false;
        for (int i = acl.Count - 1; i >= 0; i--)
        {
            var ace = acl[i] as KnownAce;
            if (!HasWritablePackageGrant(ace, package)) continue;
            if (!repair || ace.IsInherited) return false;
            ace.AccessMask &= ~(int)ProfileWrite;
            if (ace.AccessMask == 0) acl.RemoveAce(i);
            changed = true;
        }
        if (changed)
        {
            var bytes = new byte[descriptor.BinaryLength];
            descriptor.GetBinaryForm(bytes, 0);
            security.SetSecurityDescriptorBinaryForm(bytes, AccessControlSections.Access);
            if (directory) ((DirectoryInfo)item).SetAccessControl((DirectorySecurity)security);
            else ((FileInfo)item).SetAccessControl((FileSecurity)security);
        }
        return true;
    }

    private static bool ProfileReady(SecurityIdentifier package)
    {
        var root = new DirectoryInfo(ProfilePath(package));
        return root.Exists && ProtectProfileEntry(root, package, false);
    }

    private static void ProtectProfile(SecurityIdentifier package)
    {
        var pending = new Stack<FileSystemInfo>();
        var root = new DirectoryInfo(ProfilePath(package));
        pending.Push(root);
        while (pending.Count > 0)
        {
            FileSystemInfo item = pending.Pop();
            if (!ProtectProfileEntry(item, package, true))
                throw new IOException("unresolved inherited write access in the AppContainer profile: " + item.FullName);
            var directory = item as DirectoryInfo;
            if (directory != null)
                foreach (FileSystemInfo entry in directory.GetFileSystemInfos()) pending.Push(entry);
        }
    }

    private sealed class NativeMemory : IDisposable
    {
        private readonly List<IntPtr> values = new List<IntPtr>();

        public IntPtr Allocate(int size)
        {
            IntPtr value = Marshal.AllocHGlobal(size);
            values.Add(value);
            return value;
        }

        public IntPtr Sid(SecurityIdentifier sid)
        {
            byte[] bytes = new byte[sid.BinaryLength];
            sid.GetBinaryForm(bytes, 0);
            IntPtr value = Allocate(bytes.Length);
            Marshal.Copy(bytes, 0, value, bytes.Length);
            return value;
        }

        public void Dispose()
        {
            foreach (IntPtr value in values) Marshal.FreeHGlobal(value);
        }
    }

    private static void Attribute(IntPtr list, int key, IntPtr value, int size)
    {
        if (!UpdateProcThreadAttribute(list, 0, (IntPtr)key, value, (IntPtr)size, IntPtr.Zero, IntPtr.Zero))
            throw LastError("configure process attribute " + key);
    }

    private static void ConfigureAttributes(STARTUPINFOEX info, NativeMemory memory, IntPtr job,
        SecurityIdentifier package, SecurityIdentifier[] capabilities)
    {
        int stride = Marshal.SizeOf(typeof(SidAttr));
        CAPS security = new CAPS { Package = memory.Sid(package), Count = (uint)capabilities.Length,
            Values = memory.Allocate(stride * capabilities.Length) };
        for (int i = 0; i < capabilities.Length; i++)
        {
            var entry = new SidAttr { Sid = memory.Sid(capabilities[i]), Flags = 4 }; // SE_GROUP_ENABLED
            Marshal.StructureToPtr(entry, IntPtr.Add(security.Values, stride * i), false);
        }
        int capSize = Marshal.SizeOf(typeof(CAPS));
        IntPtr caps = memory.Allocate(capSize);
        Marshal.StructureToPtr(security, caps, false);
        Attribute(info.List, 0x20009, caps, capSize); // PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES

        // LPAC requires an explicit capability even on directories writable by
        // the generic All Application Packages group.
        IntPtr packagePolicy = memory.Allocate(sizeof(int));
        Marshal.WriteInt32(packagePolicy, 1); // PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT
        Attribute(info.List, 0x2000f, packagePolicy, sizeof(int));

        IntPtr[] handles = { info.Start.hStdInput, info.Start.hStdOutput, info.Start.hStdError };
        IntPtr inherited = memory.Allocate(handles.Length * IntPtr.Size);
        Marshal.Copy(handles, 0, inherited, handles.Length);
        Attribute(info.List, 0x20002, inherited, handles.Length * IntPtr.Size); // HANDLE_LIST
        IntPtr jobs = memory.Allocate(IntPtr.Size);
        Marshal.WriteIntPtr(jobs, job);
        Attribute(info.List, 0x2000d, jobs, IntPtr.Size); // JOB_LIST, applied atomically at creation
    }

    private static void Trace(string manifest, string step)
    {
        if (Environment.GetEnvironmentVariable("PI_SUBAGENT_BRIDGE_TRACE") != "1") return;
        File.AppendAllText(manifest + ".trace", DateTime.UtcNow.ToString("O") + " " + step + Environment.NewLine);
        Console.Error.WriteLine("bridge: " + step);
    }

    private static readonly SecurityIdentifier RuntimeRead = Capability("Pi.Subagent.Runtime.Read");
    private static readonly Lazy<string> ReadPackage = new Lazy<string>(delegate { return PackageSid(false).Value; });

    private static int Launch(string app, string[] args, string cwd, string envPath, string manifest, int parentPid)
    {
        Trace(manifest, "checking session");
        // Session 0 has no interactive window station; user32-backed children die in
        // DLL initialization (0xC0000142). Report the same status so the parent falls
        // back to the built-in guards instead of waiting for the child to time out.
        if (Process.GetCurrentProcess().SessionId == 0)
        {
            Console.Error.WriteLine("bridge: AppContainer children are unavailable in session 0");
            return unchecked((int)0xC0000142);
        }
        Trace(manifest, "checking profile");
        var package = PackageSid(false);
        if (!ProfileReady(package)) throw new IOException("AppContainer profile requires /subagent-setup");
        var task = Capability("Pi.Subagent.Task." + Guid.NewGuid().ToString("N"));
        var sharedSid = Capability("Pi.Subagent.Read");
        var capabilities = new[] { task, sharedSid, RuntimeRead, Capability("registryRead"),
            Capability("lpacCom"), Capability("lpacInstrumentation"),
            new SecurityIdentifier("S-1-15-3-1"), new SecurityIdentifier("S-1-15-3-3") };
        var writes = new List<Grant>();
        var journalLines = new List<string> { task.Value };
        string journal = manifest + ".active";
        var info = new STARTUPINFOEX();
        var child = new PROCESS_INFORMATION();
        IntPtr block = IntPtr.Zero, job = IntPtr.Zero, parent = IntPtr.Zero;
        bool initialized = false, journalReady = false;
        SetErrorMode(0x8003);
        using (var memory = new NativeMemory())
        using (var shared = new SharedReads(sharedSid))
        {
            try
            {
                parent = OpenProcess(SYNCHRONIZE, false, (uint)parentPid);
                if (parent == IntPtr.Zero) throw LastError("open Pi parent");
                job = CreateKillOnCloseJob();
                if (job == IntPtr.Zero) throw LastError("create job");
                foreach (string line in File.ReadAllLines(manifest, Encoding.UTF8))
                {
                    Grant entry = ParseGrant(line);
                    if (entry.Mode == 'M')
                    {
                        writes.Add(entry);
                        journalLines.Add(line);
                    }
                    else
                    {
                        Trace(manifest, "read " + entry.PathName);
                        shared.Acquire(entry);
                    }
                }
                // Publish the complete undo record before granting the first writable ACE.
                File.WriteAllLines(journal + ".tmp", journalLines.ToArray(), new UTF8Encoding(false));
                File.Move(journal + ".tmp", journal);
                journalReady = true;
                foreach (Grant entry in writes) SetGrant(entry, task, true);

                var env = ReadEnvironment(envPath);
                env["PI_SUBAGENT_PACKAGE_SID"] = package.Value;
                env["PI_SUBAGENT_CAPABILITY_SID"] = task.Value;
                string nodeOptions;
                if (env.TryGetValue("NODE_OPTIONS", out nodeOptions) && nodeOptions.Contains("--permission"))
                    env["NODE_OPTIONS"] = nodeOptions + " --allow-fs-write=" + @"\\.\pipe\LOCAL\pi-" + task.Value + "-*";
                block = BuildEnvironmentBlock(env);
                info.Start = StandardHandles();
                info.Start.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
                IntPtr size = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 4, 0, ref size);
                info.List = memory.Allocate(size.ToInt32());
                if (!InitializeProcThreadAttributeList(info.List, 4, 0, ref size)) throw LastError("initialize process attributes");
                initialized = true;
                ConfigureAttributes(info, memory, job, package, capabilities);

                Trace(manifest, "launching Pi");
                if (!CreateProcessW(app, new StringBuilder(BuildCommandLine(app, args)), IntPtr.Zero, IntPtr.Zero, true,
                    CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | Extended | Suspended, block, cwd, ref info, out child))
                    throw LastError("create AppContainer child");
                if (ResumeThread(child.hThread) == UInt32.MaxValue) throw LastError("resume AppContainer child");
                File.WriteAllText(manifest + ".started", task.Value, new UTF8Encoding(false));
                uint ended = WaitForMultipleObjects(2, new[] { child.hProcess, parent }, false, INFINITE);
                if (ended == 0) return ReadExitCode(child);
                if (ended == 1) return 1;
                throw LastError("wait for Pi or its parent");
            }
            finally
            {
                if (job != IntPtr.Zero) { TerminateJobObject(job, 1); CloseHandle(job); }
                if (child.hProcess != IntPtr.Zero)
                {
                    WaitForSingleObject(child.hProcess, INFINITE);
                    CloseHandle(child.hThread);
                    CloseHandle(child.hProcess);
                }
                if (initialized) DeleteProcThreadAttributeList(info.List);
                CloseStandardHandles(info.Start);
                if (block != IntPtr.Zero) Marshal.FreeHGlobal(block);
                if (parent != IntPtr.Zero) CloseHandle(parent);
                if (journalReady) ReleaseStale(journal);
            }
        }
    }

    public static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        try
        {
            if (args.Length == 0 || (args.Length == 1 && args[0] == "--help"))
            {
                Console.Error.WriteLine("usage: lowpriv-bridge --cwd DIR --env-file FILE --lease-file FILE --parent-pid PID -- PROGRAM [ARGS]");
                return 2;
            }
            if (args.Length == 1)
            {
                switch (args[0])
                {
                    case "--lease-version": Console.WriteLine(Version); return 0;
                    case "--package-sid": Console.WriteLine(PackageSid(false).Value); return 0;
                    case "--profile": Console.WriteLine(ProfilePath(PackageSid(false))); return 0;
                    case "--check-profile":
                        if (!ProfileReady(PackageSid(false))) return SetupFailed;
                        Console.WriteLine(Version);
                        return 0;
                    case "--setup-profile":
                        var package = PackageSid(true);
                        ProtectProfile(package);
                        using (new SharedReads(Capability("Pi.Subagent.Read"))) { }
                        Console.WriteLine(package.Value);
                        return 0;
                }
            }
            if (args.Length > 1 && args[0] == "--setup-runtime")
            {
                for (int i = 1; i < args.Length; i++)
                {
                    var entry = new Grant('R', args[i]);
                    if (!AlreadyReadable(entry, RuntimeRead)) SetGrant(entry, RuntimeRead, true);
                }
                return 0;
            }
            if (args.Length == 2 && args[0] == "--release-stale")
            {
                if (File.Exists(args[1])) ReleaseStale(args[1]);
                using (new SharedReads(Capability("Pi.Subagent.Read"))) { }
                return 0;
            }
            var options = new Dictionary<string, string>(StringComparer.Ordinal);
            int pos = 0;
            while (pos < args.Length && args[pos] != "--")
            {
                if (pos + 1 >= args.Length) throw new ArgumentException("missing option value");
                options.Add(args[pos], args[pos + 1]);
                pos += 2;
            }
            if (pos + 1 >= args.Length) throw new ArgumentException("missing child program");
            string app = args[++pos];
            string[] rest = new string[args.Length - pos - 1];
            Array.Copy(args, pos + 1, rest, 0, rest.Length);
            return Launch(app, rest, options["--cwd"], options["--env-file"], options["--lease-file"], Int32.Parse(options["--parent-pid"]));
        }
        catch (Exception problem)
        {
            Console.Error.WriteLine("bridge: " + problem);
            return SetupFailed;
        }
    }

    private static void ReleaseStale(string journal)
    {
        string[] lines = File.ReadAllLines(journal, Encoding.UTF8);
        if (lines.Length == 0 || !lines[0].StartsWith("S-1-15-3-1024-", StringComparison.Ordinal))
            throw new IOException("invalid task capability journal");
        var sid = new SecurityIdentifier(lines[0]);
        for (int i = lines.Length - 1; i > 0; i--)
        {
            Grant entry = ParseGrant(lines[i]);
            if (entry.Mode != 'M') throw new IOException("unexpected write grant");
            try { SetGrant(entry, sid, false); }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
        }
        File.Delete(journal);
    }
    private static Exception LastError(string action)
    {
        int code = Marshal.GetLastWin32Error();
        return new Win32Exception(code, action + " (" + code + "): " + new Win32Exception(code).Message);
    }

    private static STARTUPINFO StandardHandles()
    {
        STARTUPINFO info = new STARTUPINFO();
        info.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        info.dwFlags = STARTF_USESTDHANDLES;
        DuplicateStandardHandle(STD_INPUT_HANDLE, out info.hStdInput);
        DuplicateStandardHandle(STD_OUTPUT_HANDLE, out info.hStdOutput);
        DuplicateStandardHandle(STD_ERROR_HANDLE, out info.hStdError);
        return info;
    }

    private static void CloseStandardHandles(STARTUPINFO info)
    {
        if (info.hStdInput != IntPtr.Zero) CloseHandle(info.hStdInput);
        if (info.hStdOutput != IntPtr.Zero) CloseHandle(info.hStdOutput);
        if (info.hStdError != IntPtr.Zero) CloseHandle(info.hStdError);
    }

    private sealed class Grant
    {
        public readonly char Mode;
        public readonly string PathName;
        public Grant(char mode, string path) { Mode = mode; PathName = Path.GetFullPath(path); }
    }

    private static Grant ParseGrant(string line)
    {
        if (line.Length < 4 || line[1] != '\t' || "XRM".IndexOf(line[0]) < 0 || !Path.IsPathRooted(line.Substring(2)))
            throw new ArgumentException("invalid ACL lease entry");
        return new Grant(line[0], line.Substring(2));
    }

    private static readonly string AclMutex = @"Global\PiSubagentAclLeaseV3-" + WindowsIdentity.GetCurrent().User.Value;

    // Keep read grants until the last bridge in this logon exits. A later worker
    // may depend on an inherited grant from an overlapping repository/package.
    // Windows releases holder file locks on process death.
    private sealed class SharedReads : IDisposable
    {
        private readonly string root;
        private readonly SecurityIdentifier sid;
        private FileStream holder;
        public SharedReads(SecurityIdentifier logon)
        {
            sid = logon;
            root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Pi", "subagent-appcontainer-reads", sid.Value);
            Locked(delegate {
                Directory.CreateDirectory(root);
                Reap();
                holder = File.Open(Path.Combine(root, Guid.NewGuid().ToString("N") + ".holder"), FileMode.CreateNew, FileAccess.Write, FileShare.Read);
            });
        }

        public void Acquire(Grant entry)
        {
            Locked(delegate {
                if (AlreadyReadable(entry, sid)) return;
                string file = Path.Combine(root, Guid.NewGuid().ToString("N") + ".read");
                File.WriteAllText(file, entry.Mode + "\t" + entry.PathName, new UTF8Encoding(false));
                try { SetGrant(entry, sid, true); }
                catch (UnauthorizedAccessException e) { File.Delete(file); if(entry.Mode != 'X') throw new IOException("cannot lease read access to " + entry.PathName, e); }
            });
        }

        private void Reap()
        {
            bool live = false;
            foreach (string file in Directory.GetFiles(root, "*.holder"))
            {
                try { File.Delete(file); }
                catch (IOException) { live = true; }
            }
            if (live) return;
            foreach (string file in Directory.GetFiles(root, "*.read"))
            {
                Grant grant = ParseGrant(File.ReadAllText(file));
                if (grant.Mode == 'M') throw new IOException("invalid shared read grant");
                try { SetGrant(grant, sid, false); }
                catch (FileNotFoundException) { }
                catch (DirectoryNotFoundException) { }
                File.Delete(file);
            }
        }

        public void Dispose()
        {
            Locked(delegate { holder.Dispose(); Reap(); });
        }
    }

    private static void Locked(Action action)
    {
        using (Mutex gate = new Mutex(false, AclMutex))
        {
            try { gate.WaitOne(); } catch (AbandonedMutexException) { }
            try { action(); }
            finally { gate.ReleaseMutex(); }
        }
    }


    private static bool AlreadyReadable(Grant entry, SecurityIdentifier shared)
    {
        bool directory = (File.GetAttributes(entry.PathName) & FileAttributes.Directory) != 0;
        FileSystemSecurity security = directory
            ? (FileSystemSecurity)new DirectoryInfo(entry.PathName).GetAccessControl(AccessControlSections.Access)
            : new FileInfo(entry.PathName).GetAccessControl(AccessControlSections.Access);
        const InheritanceFlags children = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        foreach (FileSystemAccessRule ace in security.GetAccessRules(true, true, typeof(SecurityIdentifier)))
        {
            string sid = ace.IdentityReference.Value;
            if (ace.AccessControlType != AccessControlType.Allow || (ace.PropagationFlags & PropagationFlags.InheritOnly) != 0) continue;
            if (sid != shared.Value && sid != RuntimeRead.Value && sid != ReadPackage.Value && sid != "S-1-15-2-2") continue;
            if ((ace.FileSystemRights & FileSystemRights.ReadAndExecute) != FileSystemRights.ReadAndExecute) continue;
            if (entry.Mode == 'R' && directory && (ace.InheritanceFlags & children) != children) continue;
            return true;
        }
        return false;
    }
    private static void SetGrant(Grant entry, SecurityIdentifier sid, bool add)
    {
        FileAttributes attrs = File.GetAttributes(entry.PathName);
        bool dir = (attrs & FileAttributes.Directory) != 0;
        FileSystemInfo info = dir ? (FileSystemInfo)new DirectoryInfo(entry.PathName) : new FileInfo(entry.PathName);
        FileSystemSecurity acl = dir ? (FileSystemSecurity)((DirectoryInfo)info).GetAccessControl(AccessControlSections.Access)
            : ((FileInfo)info).GetAccessControl(AccessControlSections.Access);
        InheritanceFlags inherit = dir && entry.Mode != 'X'
            ? InheritanceFlags.ObjectInherit | InheritanceFlags.ContainerInherit : InheritanceFlags.None;
        FileSystemAccessRule rule = new FileSystemAccessRule(sid, entry.Mode == 'M' ? FileSystemRights.Modify : FileSystemRights.ReadAndExecute,
            inherit, PropagationFlags.None, AccessControlType.Allow);
        var current = acl.GetAccessRules(true,false,typeof(SecurityIdentifier));
        bool present = false;
        foreach (FileSystemAccessRule found in current) {
            if (found.IdentityReference.Equals(sid) && found.AccessControlType == rule.AccessControlType &&
                found.FileSystemRights == rule.FileSystemRights && found.InheritanceFlags == inherit &&
                found.PropagationFlags == rule.PropagationFlags) { present = true; break; }
        }
        if (present == add) return;
        if (add) acl.AddAccessRule(rule);
        else acl.RemoveAccessRuleSpecific(rule);
        if (dir) ((DirectoryInfo)info).SetAccessControl((DirectorySecurity)acl);
        else ((FileInfo)info).SetAccessControl((FileSecurity)acl);
    }

    private static IntPtr CreateKillOnCloseJob()
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero)
        {
            return IntPtr.Zero;
        }
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr buffer = Marshal.AllocHGlobal(length);
        try
        {
            Marshal.StructureToPtr(info, buffer, false);
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, buffer, (uint)length))
            {
                CloseHandle(job);
                return IntPtr.Zero;
            }
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
        return job;
    }

    private static Dictionary<string, string> ReadEnvironment(string path)
    {
        Dictionary<string, string> result = new Dictionary<string, string>(StringComparer.Ordinal);
        string[] lines = File.ReadAllLines(path, Encoding.UTF8);
        for (int i = 0; i < lines.Length; i++)
        {
            string line = lines[i];
            if (line.Length == 0)
            {
                continue;
            }
            int separator = line.IndexOf('=');
            if (separator <= 0)
            {
                throw new ArgumentException("malformed env line " + (i + 1).ToString() + ": expected K=V");
            }
            string key = line.Substring(0, separator);
            string value = line.Substring(separator + 1);
            if (key.IndexOf('\0') >= 0 || value.IndexOf('\0') >= 0)
            {
                throw new ArgumentException("NUL in env line " + (i + 1).ToString());
            }
            if (result.ContainsKey(key))
            {
                throw new ArgumentException("duplicate env key " + key);
            }
            result.Add(key, value);
        }
        return result;
    }

    private static IntPtr BuildEnvironmentBlock(Dictionary<string, string> environment)
    {
        StringBuilder builder = new StringBuilder();
        foreach (KeyValuePair<string, string> pair in environment)
        {
            builder.Append(pair.Key);
            builder.Append('=');
            builder.Append(pair.Value);
            builder.Append('\0');
        }
        builder.Append('\0');
        return Marshal.StringToHGlobalUni(builder.ToString());
    }

    private static string BuildCommandLine(string app, string[] args)
    {
        StringBuilder builder = new StringBuilder();
        builder.Append(QuoteArgument(app));
        for (int i = 0; i < args.Length; i++)
        {
            builder.Append(' ');
            builder.Append(QuoteArgument(args[i]));
        }
        return builder.ToString();
    }

    private static string QuoteArgument(string argument)
    {
        if (argument.Length == 0)
        {
            return "\"\"";
        }

        bool needsQuotes = false;
        for (int i = 0; i < argument.Length; i++)
        {
            char c = argument[i];
            if (c == ' ' || c == '\t' || c == '"')
            {
                needsQuotes = true;
                break;
            }
        }
        if (!needsQuotes)
        {
            return argument;
        }

        StringBuilder builder = new StringBuilder();
        builder.Append('"');
        int backslashes = 0;
        for (int i = 0; i < argument.Length; i++)
        {
            char c = argument[i];
            if (c == '\\')
            {
                backslashes++;
                continue;
            }
            if (c == '"')
            {
                builder.Append('\\', backslashes * 2 + 1);
                builder.Append('"');
                backslashes = 0;
                continue;
            }
            if (backslashes > 0)
            {
                builder.Append('\\', backslashes);
                backslashes = 0;
            }
            builder.Append(c);
        }
        if (backslashes > 0)
        {
            builder.Append('\\', backslashes * 2);
        }
        builder.Append('"');
        return builder.ToString();
    }

    private static void DuplicateStandardHandle(int which, out IntPtr duplicate)
    {
        IntPtr source = GetStdHandle(which);
        if (source == IntPtr.Zero || source == new IntPtr(-1))
        {
            throw new Exception("standard handle " + which.ToString() + " is not available");
        }
        if (!DuplicateHandle(GetCurrentProcess(), source, GetCurrentProcess(), out duplicate, 0, true, DUPLICATE_SAME_ACCESS))
        {
            int error = Marshal.GetLastWin32Error();
            throw new Exception("DuplicateHandle failed (" + error.ToString() + "): " + new Win32Exception(error).Message);
        }
    }

    private static int ReadExitCode(PROCESS_INFORMATION processInfo)
    {
        uint exitCode;
        if (!GetExitCodeProcess(processInfo.hProcess, out exitCode))
        {
            int error = Marshal.GetLastWin32Error();
            throw new Exception("GetExitCodeProcess failed (" + error.ToString() + "): " + new Win32Exception(error).Message);
        }
        return unchecked((int)exitCode);
    }
}
