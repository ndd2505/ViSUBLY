// cloud-* commands: what iCloud Drive / OneDrive (Windows Cloud Files API, cldapi.dll) know about a file, asked
// without reading its data. Reading even one byte of a cloud-only placeholder makes the provider download it
// (iCloud for Windows downloads the whole file, measured 06/12), so ViSUBLY asks here first.
//   cloud-root    --path <p>                                  sync root of p: provider, version, hydration policy
//   cloud-state   --path <p> | --dir <d> [--recurse] | --stdin  [--quick]   one {"type":"state"} per file
//                 (--stdin: one path per line; --quick: attributes, size and allocated size only, no handle)
//   cloud-watch   --path <p> [--ms 500] [--until full|free|sync] [--timeout <s>]   state lines while it changes
//   cloud-pin     --path <p> | --stdin  [--flat]   "Always keep on this device": the provider downloads the file
//                 and keeps it. A folder is pinned with everything in it, unless --flat (the folder alone: what
//                 is put in it later inherits the pin, what is in it now keeps its own). --stdin: one path per line.
//   cloud-unpin   --path <p> | --stdin  [--flat]   "Free up space": iCloud frees the local copy a few seconds later
//   cloud-pinstate --state unspecified|pinned|unpinned|excluded|inherit  --path <p> | --stdin  [--flat]   (tests)
//   cloud-hydrate --path <p> [--offset <n>] [--length <n>]    download (a range of) the file now; blocks until done
// Measured 21/12 (GĐ0, iCloud for Windows 15.11, sync root policy "full" hydration + auto-dehydration):
//  * iCloud frees a file a few seconds after it is unpinned, by opening it "with lock" (no sharing). Any other handle
//    with data access open at that moment makes it fail (iCloudDrive log: "DehydrateFile Failed to open file ...
//    with lock: 0x80070020") and the file stays local. So unpin, close the handle, and only ask attributes until
//    it is freed. Handles opened for attributes only (all these commands but cloud-hydrate) take no part in sharing.
//  * CfDehydratePlaceholder from ViSUBLY returned S_OK but freed nothing (iCloud put the file back at once), and
//    CfGetPlaceholderRangeInfo(ONDISK) reported the whole file for a freed file AND made iCloud download it again.
//    Neither is used. "onDisk" is the allocated size (GetCompressedFileSizeW): a freed placeholder is a sparse file
//    with nothing allocated, and the allocation grows while it downloads.
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Visubly.Upscaler;

public static class CloudFiles
{
  const uint FileReadData = 0x0001;
  const uint FileReadAttributes = 0x0080;
  const uint FileWriteAttributes = 0x0100;
  const uint Synchronize = 0x00100000;
  const uint ShareAll = 0x1 | 0x2 | 0x4;
  const uint OpenExisting = 3;
  const uint FlagBackupSemantics = 0x02000000;
  const uint Invalid = 0xFFFFFFFF;
  const int ErrorAccessDenied = 5;

  // File attributes of cloud files.
  const uint AttrDirectory = 0x10;
  const uint AttrOffline = 0x1000;
  const uint AttrRecallOnOpen = 0x40000;
  const uint AttrPinned = 0x80000;
  const uint AttrUnpinned = 0x100000;
  const uint AttrRecallOnDataAccess = 0x400000;
  const uint NotLocal = AttrOffline | AttrRecallOnOpen | AttrRecallOnDataAccess;

  const int ErrorMoreData = unchecked((int)0x800700EA);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFileAttributesW(string name);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileSizeEx(SafeFileHandle handle, out long size);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetCompressedFileSizeW(string name, out uint high);

  [DllImport("cldapi.dll", CharSet = CharSet.Unicode)]
  static extern int CfGetSyncRootInfoByPath(string path, int infoClass, byte[] buffer, uint length, out uint returned);

  [DllImport("cldapi.dll")]
  static extern int CfGetPlaceholderInfo(SafeFileHandle handle, int infoClass, byte[] buffer, uint length, out uint returned);

  [DllImport("cldapi.dll")]
  static extern int CfSetPinState(SafeFileHandle handle, int pinState, int flags, IntPtr overlapped);

  [DllImport("cldapi.dll")]
  static extern int CfHydratePlaceholder(SafeFileHandle handle, long offset, long length, int flags, IntPtr overlapped);

  static readonly string[] PinNames = { "unspecified", "pinned", "unpinned", "excluded", "inherit" };
  static readonly string[] HydrationNames = { "partial", "progressive", "full", "always-full" };
  static readonly string[] PopulationNames = { "partial", "?", "full", "always-full" };

  public static int Run(string command, Opts opts) => command switch
  {
    "cloud-root" => Root(opts.Need("path")),
    "cloud-state" => State(opts),
    "cloud-watch" => Watch(opts),
    "cloud-pin" => Pin(opts, 1),
    "cloud-unpin" => Pin(opts, 2),
    "cloud-pinstate" => Pin(opts, Array.IndexOf(PinNames, opts.Need("state"))),
    "cloud-hydrate" => Hydrate(opts.Need("path"), opts.Long("offset", 0), opts.Long("length", -1)),
    _ => throw new ArgumentException($"Unknown command {command}.")
  };

  static string Hex(int hr) => "0x" + hr.ToString("X8");

  static string? HrMessage(int hr) => hr == 0 ? null : Marshal.GetExceptionForHR(hr)?.Message;

  static SafeFileHandle Open(string path, uint access)
  {
    var h = CreateFileW(path, access | Synchronize, ShareAll, IntPtr.Zero, OpenExisting, FlagBackupSemantics, IntPtr.Zero);
    if (h.IsInvalid) throw new IOException($"Cannot open {path} (error {Marshal.GetLastWin32Error()}).");
    return h;
  }

  static string Name(string[] names, int i) => i >= 0 && i < names.Length ? names[i] : i.ToString();

  static int Root(string path)
  {
    var buf = new byte[65536];
    int hr = CfGetSyncRootInfoByPath(path, 1 /* CF_SYNC_ROOT_INFO_STANDARD */, buf, (uint)buf.Length, out _);
    if (hr != 0)
    {
      Out.Emit(("type", "root"), ("path", path), ("inRoot", false), ("hresult", Hex(hr)), ("message", HrMessage(hr)));
      return 0;
    }
    // CF_SYNC_ROOT_STANDARD_INFO: FileId 8 | Hydration {u16 primary, u16 modifier} | Population {u16, u16}
    // | InSync u32 | HardLink u32 | ProviderStatus u32 | ProviderName wchar[256] | ProviderVersion wchar[256] | ...
    int hydration = BitConverter.ToUInt16(buf, 8);
    int hydrationMod = BitConverter.ToUInt16(buf, 10);
    int population = BitConverter.ToUInt16(buf, 12);
    uint inSync = BitConverter.ToUInt32(buf, 16);
    uint status = BitConverter.ToUInt32(buf, 24);
    string provider = WString(buf, 28, 256);
    string version = WString(buf, 28 + 512, 256);
    var mods = new List<string>();
    if ((hydrationMod & 1) != 0) mods.Add("validation-required");
    if ((hydrationMod & 2) != 0) mods.Add("streaming-allowed");
    if ((hydrationMod & 4) != 0) mods.Add("auto-dehydration-allowed");
    if ((hydrationMod & 8) != 0) mods.Add("allow-full-restart-hydration");
    Out.Emit(("type", "root"), ("path", path), ("inRoot", true), ("provider", provider), ("version", version),
      ("status", "0x" + status.ToString("X")), ("hydration", Name(HydrationNames, hydration)),
      ("hydrationModifiers", new Raw("[" + string.Join(",", mods.Select(m => "\"" + m + "\"")) + "]")),
      ("population", Name(PopulationNames, population)), ("inSyncPolicy", "0x" + inSync.ToString("X")));
    return 0;
  }

  static string WString(byte[] buf, int offset, int maxChars)
  {
    var s = System.Text.Encoding.Unicode.GetString(buf, offset, maxChars * 2);
    int end = s.IndexOf('\0');
    return end >= 0 ? s[..end] : s;
  }

  public readonly record struct Info(
    string Path, bool Exists, bool Dir, long Size, uint Attrs, bool Placeholder, string? Pin, bool? InSync,
    long? OnDisk, string? Error)
  {
    public bool CloudOnly => (Attrs & NotLocal) != 0;

    public (string, object?)[] Fields() => new (string, object?)[]
    {
      ("type", "state"), ("path", Path), ("exists", Exists), ("dir", Dir), ("size", Size),
      ("attrs", "0x" + Attrs.ToString("X")), ("cloudOnly", CloudOnly), ("pinnedAttr", (Attrs & AttrPinned) != 0),
      ("unpinnedAttr", (Attrs & AttrUnpinned) != 0), ("placeholder", Placeholder), ("pin", Pin), ("inSync", InSync),
      ("onDisk", OnDisk), ("error", Error)
    };
  }

  /// <summary>Allocated bytes: a freed placeholder is sparse, so this is what is really on this PC.</summary>
  static long? Allocated(string path)
  {
    uint low = GetCompressedFileSizeW(path, out uint high);
    if (low == Invalid && Marshal.GetLastWin32Error() != 0) return null;
    return ((long)high << 32) | low;
  }

  public static Info Read(string path, bool quick, long? knownSize = null)
  {
    uint attrs = GetFileAttributesW(path);
    if (attrs == Invalid) return new Info(path, false, false, 0, 0, false, null, null, null, null);
    bool dir = (attrs & AttrDirectory) != 0;
    long size = knownSize ?? 0;
    if (quick)
    {
      // FileInfo reads the size from the directory entry (no handle on the file): safe on a cloud-only file.
      if (!dir && knownSize == null)
      {
        try { size = new FileInfo(path).Length; } catch { size = 0; }
      }
      return new Info(path, true, dir, size, attrs, false, null, null, dir ? null : Allocated(path), null);
    }
    try
    {
      bool placeholder = false;
      string? pin = null;
      bool? inSync = null;
      using (var h = Open(path, FileReadAttributes))
      {
        if (!dir && knownSize == null && GetFileSizeEx(h, out var s)) size = s;
        var buf = new byte[4096];
        // CF_PLACEHOLDER_BASIC_INFO: PinState i32 | InSyncState i32 | FileId 8 | SyncRootFileId 8 | ...
        int hr = CfGetPlaceholderInfo(h, 0 /* CF_PLACEHOLDER_INFO_BASIC */, buf, (uint)buf.Length, out _);
        if (hr == 0 || hr == ErrorMoreData)
        {
          placeholder = true;
          pin = Name(PinNames, BitConverter.ToInt32(buf, 0));
          inSync = BitConverter.ToInt32(buf, 4) == 1;
        }
      }
      return new Info(path, true, dir, size, attrs, placeholder, pin, inSync, dir ? null : Allocated(path), null);
    }
    catch (Exception ex)
    {
      return new Info(path, true, dir, size, attrs, false, null, null, null, ex.Message);
    }
  }

  static int State(Opts opts)
  {
    bool quick = opts.Str("quick") != null;
    var dir = opts.Str("dir");
    if (opts.Str("stdin") != null)
    {
      // One path per line on stdin (UTF-8), one state line per path, then done: the Thư viện checks its videos at once.
      int count = 0;
      var begun = DateTime.UtcNow;
      using var input = new StreamReader(Console.OpenStandardInput(), new System.Text.UTF8Encoding(false));
      string? line;
      while ((line = input.ReadLine()) != null)
      {
        var p = line.Trim();
        if (p.Length == 0) continue;
        Out.Emit(Read(p, quick).Fields());
        count++;
      }
      Out.Emit(("type", "done"), ("files", count), ("ms", (long)(DateTime.UtcNow - begun).TotalMilliseconds));
      return 0;
    }
    if (dir == null)
    {
      Out.Emit(Read(opts.Need("path"), quick).Fields());
      return 0;
    }
    var options = new EnumerationOptions
    {
      RecurseSubdirectories = opts.Str("recurse") != null,
      AttributesToSkip = 0,
      IgnoreInaccessible = true
    };
    int files = 0;
    var started = DateTime.UtcNow;
    foreach (var f in new DirectoryInfo(dir).EnumerateFiles("*", options))
    {
      Out.Emit(Read(f.FullName, quick, f.Length).Fields());
      files++;
    }
    Out.Emit(("type", "done"), ("files", files), ("ms", (long)(DateTime.UtcNow - started).TotalMilliseconds));
    return 0;
  }

  static int Watch(Opts opts)
  {
    var path = opts.Need("path");
    int ms = Math.Max(50, opts.Int("ms", 500));
    var until = opts.Str("until");
    double timeout = opts.Double("timeout", 0);
    var started = DateTime.UtcNow;
    string last = "";
    var lastEmit = DateTime.MinValue;
    while (true)
    {
      var info = Read(path, false);
      double t = (DateTime.UtcNow - started).TotalSeconds;
      string key = $"{info.Attrs}|{info.Pin}|{info.InSync}|{info.OnDisk}|{info.Size}|{info.Exists}";
      if (key != last || (DateTime.UtcNow - lastEmit).TotalSeconds >= 5)
      {
        Out.Emit(info.Fields().Append(("t", t)).ToArray());
        last = key;
        lastEmit = DateTime.UtcNow;
      }
      bool met = until switch
      {
        "full" => info.Exists && info.OnDisk is long d && d >= info.Size && !info.CloudOnly,
        "free" => info.Exists && info.CloudOnly && (info.OnDisk ?? 0) < Math.Min(info.Size, 65536),
        "sync" => info.InSync == true,
        _ => false
      };
      if (met)
      {
        Out.Emit(("type", "done"), ("reason", until), ("t", t));
        return 0;
      }
      if (timeout > 0 && t >= timeout)
      {
        Out.Emit(("type", "done"), ("reason", "timeout"), ("t", t));
        return 3;
      }
      Thread.Sleep(ms);
    }
  }

  static int Pin(Opts opts, int state)
  {
    if (state < 0) throw new ArgumentException("Unknown --state.");
    bool flat = opts.Str("flat") != null;
    if (opts.Str("stdin") == null) return SetPin(opts.Need("path"), state, flat);
    // Kho trên iCloud (GĐ2): the small files of a cloud drive kept on this PC, in one run.
    int count = 0, failed = 0;
    var begun = DateTime.UtcNow;
    using var input = new StreamReader(Console.OpenStandardInput(), new System.Text.UTF8Encoding(false));
    string? line;
    while ((line = input.ReadLine()) != null)
    {
      var p = line.Trim();
      if (p.Length == 0) continue;
      if (SetPin(p, state, flat) != 0) failed++;
      count++;
    }
    Out.Emit(("type", "done"), ("files", count), ("failed", failed), ("ms", (long)(DateTime.UtcNow - begun).TotalMilliseconds));
    return failed == 0 ? 0 : 4;
  }

  static int SetPin(string path, int state, bool flat)
  {
    uint attrs = GetFileAttributesW(path);
    bool dir = attrs != Invalid && (attrs & AttrDirectory) != 0;
    const int AccessDenied = unchecked((int)0x80070005);
    int Pin(uint access)
    {
      var h = CreateFileW(path, access | Synchronize, ShareAll, IntPtr.Zero, OpenExisting, FlagBackupSemantics, IntPtr.Zero);
      if (h.IsInvalid)
      {
        int err = Marshal.GetLastWin32Error();
        h.Dispose();
        return err == ErrorAccessDenied ? AccessDenied : unchecked((int)(0x80070000 | (uint)err));
      }
      using (h) return CfSetPinState(h, state, dir && !flat ? 1 /* RECURSE */ : 0, IntPtr.Zero);
    }
    // Attribute access first: a handle with data access would make iCloud's own "free up space" fail.
    string access = "attributes";
    int hr = Pin(FileReadAttributes | FileWriteAttributes);
    if (hr == AccessDenied)
    {
      access = "data";
      hr = Pin(FileReadData | FileReadAttributes | FileWriteAttributes);
    }
    Out.Emit(("type", "pin"), ("path", path), ("pin", Name(PinNames, state)), ("flat", dir && flat), ("ok", hr == 0), ("hresult", Hex(hr)),
      ("message", HrMessage(hr)), ("access", access));
    return hr == 0 ? 0 : 4;
  }

  static int Hydrate(string path, long offset, long length)
  {
    var started = DateTime.UtcNow;
    using var h = Open(path, FileReadData | FileReadAttributes);
    int hr = CfHydratePlaceholder(h, offset, length, 0, IntPtr.Zero);
    Out.Emit(("type", "hydrated"), ("path", path), ("offset", offset), ("length", length), ("ok", hr == 0),
      ("hresult", Hex(hr)), ("message", HrMessage(hr)), ("ms", (long)(DateTime.UtcNow - started).TotalMilliseconds));
    return hr == 0 ? 0 : 4;
  }
}
