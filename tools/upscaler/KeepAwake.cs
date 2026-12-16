// keep-awake [--parent <pid>]: holds a SYSTEM_REQUIRED power request (the PC does not go to sleep when idle; the
// display may still turn off) until stdin closes or the parent process ends. ViSUBLY starts it while downloads,
// Kho jobs or an upscale run ("Giữ máy chạy tới khi xong"): Electron's powerSaveBlocker "prevent-app-suspension"
// is only an EXECUTION request, which does not stop idle sleep on S3 PCs (16/12: the PC slept after 1 hour idle
// with work left). Prints {"type":"awake"} once the request is held.
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Visubly.Upscaler;

public static class KeepAwake
{
  const uint EsContinuous = 0x80000000;
  const uint EsSystemRequired = 0x00000001;

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint SetThreadExecutionState(uint esFlags);

  public static int Run(int parentPid)
  {
    if (SetThreadExecutionState(EsContinuous | EsSystemRequired) == 0)
    {
      Out.Emit(("type", "error"), ("kind", "fatal"), ("message", "SetThreadExecutionState failed"));
      return 2;
    }
    Out.Emit(("type", "awake"));
    if (parentPid > 0)
    {
      // The app is gone (crash, killed): never keep the PC awake on our own.
      var watch = new Thread(() =>
      {
        while (true)
        {
          Thread.Sleep(5000);
          try
          {
            using var parent = Process.GetProcessById(parentPid);
            if (parent.HasExited) Environment.Exit(0);
          }
          catch (ArgumentException)
          {
            Environment.Exit(0);
          }
          catch
          {
            // Access denied and the like: the process is still there.
          }
        }
      }) { IsBackground = true };
      watch.Start();
    }
    // The request lasts while this (main) thread lives: wait for stdin to close.
    try
    {
      while (Console.In.ReadLine() is { } line)
      {
        if (line.Trim() == "stop") break;
      }
    }
    catch
    {
      // stdin gone
    }
    SetThreadExecutionState(EsContinuous);
    return 0;
  }
}
