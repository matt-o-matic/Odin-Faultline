namespace Faultline.WindowsServiceHost;

internal static class Program
{
    public static int Main(string[] args)
    {
        try
        {
            if (args.Length == 0)
            {
                return IntakeWindowsService.Run();
            }
            if (args.Length != 1)
            {
                throw new InvalidOperationException("A single service operation is required.");
            }
            return ServiceCommands.Run(args[0]);
        }
        catch (Exception error)
        {
            Console.Error.Write($"Faultline Intake service host failed: {error.Message}");
            return 1;
        }
    }
}
