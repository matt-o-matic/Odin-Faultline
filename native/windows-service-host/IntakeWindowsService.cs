using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Faultline.WindowsServiceHost;

internal static class IntakeWindowsService
{
    private const string ServiceName = "FaultlineIntake";
    private const uint ServiceWin32OwnProcess = 0x10;
    private const uint ServiceStartPending = 0x2;
    private const uint ServiceStopPending = 0x3;
    private const uint ServiceRunning = 0x4;
    private const uint ServiceStopped = 0x1;
    private const uint ServiceAcceptStop = 0x1;
    private const uint ServiceAcceptShutdown = 0x4;
    private const uint ControlStop = 0x1;
    private const uint ControlShutdown = 0x5;
    private static readonly ServiceMainCallback MainCallback = ServiceMain;
    private static readonly HandlerCallback ControlCallback = ControlHandler;
    private static IntPtr statusHandle;
    private static Process? child;
    private static bool stopping;

    public static int Run()
    {
        IntPtr serviceName = Marshal.StringToHGlobalUni(ServiceName);
        IntPtr table = Marshal.AllocHGlobal(Marshal.SizeOf<ServiceTableEntry>() * 2);
        try
        {
            ServiceTableEntry first = new()
            {
                Name = serviceName,
                Procedure = Marshal.GetFunctionPointerForDelegate(MainCallback),
            };
            Marshal.StructureToPtr(first, table, false);
            Marshal.StructureToPtr(
                new ServiceTableEntry(),
                table + Marshal.SizeOf<ServiceTableEntry>(),
                false);
            if (!StartServiceCtrlDispatcher(table))
            {
                throw new InvalidOperationException(
                    $"The service dispatcher rejected Faultline Intake ({Marshal.GetLastWin32Error()}).");
            }
            return 0;
        }
        finally
        {
            Marshal.FreeHGlobal(table);
            Marshal.FreeHGlobal(serviceName);
        }
    }

    private static void ServiceMain(int argumentCount, IntPtr arguments)
    {
        statusHandle = RegisterServiceCtrlHandlerEx(ServiceName, ControlCallback, IntPtr.Zero);
        if (statusHandle == IntPtr.Zero)
        {
            return;
        }
        SetStatus(ServiceStartPending, 0, 15_000);
        try
        {
            ServiceConfiguration configuration = ServiceConfiguration.Load();
            ProcessStartInfo start = new()
            {
                FileName = configuration.Executable,
                Arguments = configuration.Arguments,
                WorkingDirectory = configuration.WorkingDirectory,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            foreach ((string name, string value) in configuration.Environment)
            {
                start.Environment[name] = value;
            }
            child = Process.Start(start)
                ?? throw new InvalidOperationException("The Intake supervisor did not start.");
            SetStatus(ServiceRunning, ServiceAcceptStop | ServiceAcceptShutdown, 0);
            child.WaitForExit();
            uint result = stopping || child.ExitCode == 0 ? 0u : 1u;
            SetStatus(ServiceStopped, 0, 0, result);
        }
        catch
        {
            SetStatus(ServiceStopped, 0, 0, 1);
        }
        finally
        {
            child?.Dispose();
            child = null;
        }
    }

    private static uint ControlHandler(
        uint control,
        uint eventType,
        IntPtr eventData,
        IntPtr context)
    {
        if (control is not (ControlStop or ControlShutdown))
        {
            return 0;
        }
        stopping = true;
        SetStatus(ServiceStopPending, 0, 120_000);
        try
        {
            if (child is { HasExited: false })
            {
                child.Kill(entireProcessTree: true);
            }
        }
        catch
        {
            // The child may have exited concurrently.
        }
        return 0;
    }

    private static void SetStatus(
        uint state,
        uint acceptedControls,
        uint waitHint,
        uint exitCode = 0)
    {
        if (statusHandle == IntPtr.Zero)
        {
            return;
        }
        ServiceStatus status = new()
        {
            ServiceType = ServiceWin32OwnProcess,
            CurrentState = state,
            ControlsAccepted = acceptedControls,
            Win32ExitCode = exitCode,
            WaitHint = waitHint,
        };
        _ = SetServiceStatus(statusHandle, ref status);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceTableEntry
    {
        public IntPtr Name;
        public IntPtr Procedure;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceStatus
    {
        public uint ServiceType;
        public uint CurrentState;
        public uint ControlsAccepted;
        public uint Win32ExitCode;
        public uint ServiceSpecificExitCode;
        public uint CheckPoint;
        public uint WaitHint;
    }

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate void ServiceMainCallback(int argumentCount, IntPtr arguments);

    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate uint HandlerCallback(
        uint control,
        uint eventType,
        IntPtr eventData,
        IntPtr context);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool StartServiceCtrlDispatcher(IntPtr serviceTable);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr RegisterServiceCtrlHandlerEx(
        string serviceName,
        HandlerCallback callback,
        IntPtr context);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetServiceStatus(
        IntPtr serviceStatus,
        ref ServiceStatus status);
}
