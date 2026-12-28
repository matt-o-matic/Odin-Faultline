using System.Text.RegularExpressions;
using System.Xml.Linq;

namespace Faultline.WindowsServiceHost;

internal sealed partial record ServiceConfiguration(
    string Executable,
    string Arguments,
    string WorkingDirectory,
    IReadOnlyDictionary<string, string> Environment)
{
    public static ServiceConfiguration Load()
    {
        string host = System.Environment.ProcessPath
            ?? throw new InvalidOperationException("The service host path is unavailable.");
        string path = Path.ChangeExtension(host, ".xml");
        XDocument document = XDocument.Load(path, LoadOptions.None);
        XElement root = document.Root
            ?? throw new InvalidOperationException("The service configuration is empty.");
        string executable = Required(root, "executable", 32_768);
        string arguments = Required(root, "arguments", 32_768);
        string workingDirectory = Required(root, "workingdirectory", 32_768);
        if (!Path.IsPathFullyQualified(executable)
            || !Path.IsPathFullyQualified(workingDirectory)
            || !File.Exists(executable)
            || !Directory.Exists(workingDirectory))
        {
            throw new InvalidOperationException("The service configuration paths are invalid.");
        }
        Dictionary<string, string> environment = new(StringComparer.OrdinalIgnoreCase);
        foreach (XElement element in root.Elements("env"))
        {
            string name = element.Attribute("name")?.Value ?? "";
            string value = element.Attribute("value")?.Value ?? "";
            if (!EnvironmentName().IsMatch(name) || value.Length > 32_768)
            {
                throw new InvalidOperationException("The service environment is invalid.");
            }
            environment[name] = value;
        }
        return new(executable, arguments, workingDirectory, environment);
    }

    private static string Required(XElement root, string name, int maximum)
    {
        string value = root.Element(name)?.Value ?? "";
        if (value.Length is < 1 || value.Length > maximum)
        {
            throw new InvalidOperationException($"The service {name} value is invalid.");
        }
        return value;
    }

    [GeneratedRegex("^[A-Za-z_][A-Za-z0-9_]{0,159}$")]
    private static partial Regex EnvironmentName();
}
