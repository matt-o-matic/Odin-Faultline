using System.Diagnostics;

namespace Faultline.WindowsServiceHost;

internal static class ServiceCommands
{
    private const string ServiceName = "FaultlineIntake";
    private const int ServiceDatabaseLocked = 1055;
    private const int ServiceAlreadyRunning = 1056;
    private const int ServiceCannotAcceptControl = 1061;

    public static int Run(string operation)
    {
        switch (operation)
        {
            case "install":
                Configure(createWhenMissing: true);
                break;
            case "refresh":
                Configure(createWhenMissing: false);
                break;
            case "restart":
                Stop();
                StartWithRetry();
                break;
            case "stop":
                Stop();
                break;
            case "uninstall":
                Stop();
                Execute(["delete", ServiceName], ignoreFailure: true);
                break;
            default:
                throw new InvalidOperationException("The service operation is invalid.");
        }
        return 0;
    }

    private static void Configure(bool createWhenMissing)
    {
        string host = Environment.ProcessPath
            ?? throw new InvalidOperationException("The service host path is unavailable.");
        string command = $"\"{host}\"";
        bool exists = Execute(["query", ServiceName], ignoreFailure: true) == 0;
        if (!exists && !createWhenMissing)
        {
            throw new InvalidOperationException("Faultline Intake is not installed.");
        }
        if (exists)
        {
            Execute([
                "config", ServiceName,
                "binPath=", command,
                "start=", "auto",
                "DisplayName=", "Faultline Intake",
            ]);
        }
        else
        {
            Execute([
                "create", ServiceName,
                "binPath=", command,
                "start=", "auto",
                "DisplayName=", "Faultline Intake",
            ]);
        }
        Execute([
            "description", ServiceName,
            "Faultline broker-controlled telemetry intake endpoint.",
        ]);
        Execute([
            "failure", ServiceName,
            "reset=", "86400",
            "actions=", "restart/5000/restart/15000/restart/60000",
        ]);
        Execute(["failureflag", ServiceName, "1"]);
    }

    private static void Stop()
    {
        Execute(["stop", ServiceName], ignoreFailure: true);
    }

    private static void StartWithRetry()
    {
        while (true)
        {
            int result = Execute(["start", ServiceName], ignoreFailure: true);
            if (result == 0)
            {
                return;
            }
            if (result is not (ServiceDatabaseLocked or ServiceAlreadyRunning or ServiceCannotAcceptControl))
            {
                throw new InvalidOperationException($"Faultline Intake could not start ({result}).");
            }
            Thread.Sleep(500);
        }
    }

    private static int Execute(IReadOnlyList<string> arguments, bool ignoreFailure = false)
    {
        ProcessStartInfo start = new()
        {
            FileName = Path.Combine(Environment.SystemDirectory, "sc.exe"),
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (string argument in arguments)
        {
            start.ArgumentList.Add(argument);
        }
        using Process process = Process.Start(start)
            ?? throw new InvalidOperationException("The Windows service controller did not start.");
        process.WaitForExit();
        if (process.ExitCode != 0 && !ignoreFailure)
        {
            throw new InvalidOperationException(
                $"The Windows service controller failed operation {arguments[0]} ({process.ExitCode}).");
        }
        return process.ExitCode;
    }
}
