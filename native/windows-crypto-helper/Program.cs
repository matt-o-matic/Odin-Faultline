using System.Text.Json;

namespace Faultline.WindowsCryptoHelper;

internal static class Program
{
    private const int MaximumRequestCharacters = 32_768;

    public static int Main(string[] args)
    {
        try
        {
            if (args.Length != 1)
            {
                throw new InvalidOperationException("A single hardware identity operation is required.");
            }
            string input = Console.In.ReadToEnd();
            if (input.Length > MaximumRequestCharacters)
            {
                throw new InvalidOperationException("The hardware identity request is too large.");
            }
            using JsonDocument request = JsonDocument.Parse(input);
            object result = args[0] switch
            {
                "probe" => WindowsHardwareIdentity.Probe(),
                "create-key" => WindowsHardwareIdentity.CreateKey(request.RootElement),
                "sign" => WindowsHardwareIdentity.Sign(request.RootElement),
                "delete-key" => WindowsHardwareIdentity.DeleteKey(request.RootElement),
                _ => throw new InvalidOperationException("The hardware identity operation is invalid."),
            };
            Console.Out.Write(JsonSerializer.Serialize(result, JsonOptions.Value));
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.Write($"Windows hardware identity helper failed: {error.Message}");
            return 1;
        }
    }
}

internal static class JsonOptions
{
    public static readonly JsonSerializerOptions Value = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };
}
