using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Faultline.WindowsCryptoHelper;

internal static partial class WindowsHardwareIdentity
{
    private static readonly CngProvider PlatformProvider =
        new("Microsoft Platform Crypto Provider");
    private const string ProviderName = "windows_tpm";
    private const string Detail =
        "Non-exporting P-256 key stored by the Windows Microsoft Platform Crypto Provider.";

    public static object Probe()
    {
        try
        {
            _ = CngKey.Exists(
                "faultline-device-00000000000000000000000000000000",
                PlatformProvider,
                CngKeyOpenOptions.None);
            return new
            {
                available = true,
                assuranceLevel = "hardware_bound",
                provider = ProviderName,
                hardwareBacked = true,
                detail = Detail,
            };
        }
        catch
        {
            return new
            {
                available = false,
                assuranceLevel = "reduced",
                provider = ProviderName,
                hardwareBacked = false,
                detail = "The Windows platform key provider is unavailable.",
            };
        }
    }

    public static object CreateKey(JsonElement request)
    {
        string scope = RequiredString(request, "scope", 20);
        string label = RequiredString(request, "label", 160);
        if (scope is not ("device" or "developer" or "intake"))
        {
            throw new InvalidOperationException("The platform key scope is invalid.");
        }
        string keyId = $"faultline-{scope}-{Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant()}";
        CngKeyCreationParameters creation = new()
        {
            Provider = PlatformProvider,
            ExportPolicy = CngExportPolicies.None,
            KeyUsage = CngKeyUsages.Signing,
            KeyCreationOptions = scope == "intake"
                ? CngKeyCreationOptions.MachineKey
                : CngKeyCreationOptions.None,
        };
        using CngKey key = CngKey.Create(CngAlgorithm.ECDsaP256, keyId, creation);
        try
        {
            (string x, string y) = PublicCoordinates(key);
            return new
            {
                keyId,
                scope,
                label,
                algorithm = "ES256",
                publicJwk = new { kty = "EC", crv = "P-256", x, y },
                assuranceLevel = "hardware_bound",
                assuranceEvidence = new
                {
                    provider = ProviderName,
                    hardwareBacked = true,
                    platformDetail = Detail,
                },
                createdAt = DateTimeOffset.UtcNow.ToString("O"),
            };
        }
        catch
        {
            key.Delete();
            throw;
        }
    }

    public static object Sign(JsonElement request)
    {
        string keyId = OwnedKeyId(request);
        string challenge = RequiredString(request, "challenge", 16_384);
        using CngKey key = Open(keyId);
        using ECDsaCng signer = new(key);
        byte[] signature = signer.SignData(
            Encoding.UTF8.GetBytes(challenge),
            HashAlgorithmName.SHA256,
            DSASignatureFormat.Rfc3279DerSequence);
        return new
        {
            keyId,
            algorithm = "ES256",
            signature = Base64Url(signature),
        };
    }

    public static object DeleteKey(JsonElement request)
    {
        string keyId = OwnedKeyId(request);
        CngKeyOpenOptions options = OpenOptions(keyId);
        if (CngKey.Exists(keyId, PlatformProvider, options))
        {
            using CngKey key = CngKey.Open(keyId, PlatformProvider, options);
            key.Delete();
        }
        return new { deleted = true };
    }

    private static CngKey Open(string keyId)
    {
        return CngKey.Open(keyId, PlatformProvider, OpenOptions(keyId));
    }

    private static CngKeyOpenOptions OpenOptions(string keyId)
    {
        return keyId.StartsWith("faultline-intake-", StringComparison.Ordinal)
            ? CngKeyOpenOptions.MachineKey
            : CngKeyOpenOptions.None;
    }

    private static (string X, string Y) PublicCoordinates(CngKey key)
    {
        byte[] blob = key.Export(CngKeyBlobFormat.EccPublicBlob);
        if (blob.Length != 72 || BitConverter.ToUInt32(blob, 4) != 32)
        {
            throw new CryptographicException("The platform provider returned an invalid P-256 public key.");
        }
        return (
            Base64Url(blob.AsSpan(8, 32)),
            Base64Url(blob.AsSpan(40, 32))
        );
    }

    private static string OwnedKeyId(JsonElement request)
    {
        string keyId = RequiredString(request, "keyId", 100);
        if (!OwnedKeyPattern().IsMatch(keyId))
        {
            throw new InvalidOperationException("The helper refused a non-Faultline key handle.");
        }
        return keyId;
    }

    private static string RequiredString(JsonElement request, string name, int maximum)
    {
        if (!request.TryGetProperty(name, out JsonElement value)
            || value.ValueKind != JsonValueKind.String)
        {
            throw new InvalidOperationException($"The {name} value is required.");
        }
        string result = value.GetString() ?? "";
        if (result.Length is < 1 || result.Length > maximum)
        {
            throw new InvalidOperationException($"The {name} value is invalid.");
        }
        return result;
    }

    private static string Base64Url(ReadOnlySpan<byte> value)
    {
        return Convert.ToBase64String(value)
            .TrimEnd('=')
            .Replace('+', '-')
            .Replace('/', '_');
    }

    [GeneratedRegex("^faultline-(device|developer|intake)-[a-f0-9]{32}$")]
    private static partial Regex OwnedKeyPattern();
}
