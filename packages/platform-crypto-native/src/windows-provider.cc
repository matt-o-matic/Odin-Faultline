#include "platform-provider.h"

#include <windows.h>
#include <bcrypt.h>
#include <ncrypt.h>

#include <array>
#include <iomanip>
#include <memory>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

namespace faultline {
namespace {

constexpr char kDetail[] =
    "Non-exporting P-256 key stored by the Windows Microsoft Platform Crypto Provider.";

[[noreturn]] void ThrowStatus(const char* operation, long status);

class ProviderHandle {
 public:
  ProviderHandle() {
    const SECURITY_STATUS status =
        NCryptOpenStorageProvider(&value_, MS_PLATFORM_CRYPTO_PROVIDER, 0);
    if (status != ERROR_SUCCESS) ThrowStatus("open the Windows TPM provider", status);
  }
  ~ProviderHandle() {
    if (value_) NCryptFreeObject(value_);
  }
  NCRYPT_PROV_HANDLE get() const { return value_; }

 private:
  NCRYPT_PROV_HANDLE value_ = 0;
};

class KeyHandle {
 public:
  KeyHandle() = default;
  KeyHandle(const KeyHandle&) = delete;
  KeyHandle& operator=(const KeyHandle&) = delete;
  KeyHandle(KeyHandle&& other) noexcept : value_(other.release()) {}
  KeyHandle& operator=(KeyHandle&& other) noexcept {
    if (this != &other) {
      if (value_) NCryptFreeObject(value_);
      value_ = other.release();
    }
    return *this;
  }
  ~KeyHandle() {
    if (value_) NCryptFreeObject(value_);
  }
  NCRYPT_KEY_HANDLE* out() { return &value_; }
  NCRYPT_KEY_HANDLE get() const { return value_; }
  NCRYPT_KEY_HANDLE release() {
    const auto value = value_;
    value_ = 0;
    return value;
  }

 private:
  NCRYPT_KEY_HANDLE value_ = 0;
};

class AlgorithmHandle {
 public:
  explicit AlgorithmHandle(LPCWSTR algorithm) {
    const NTSTATUS status =
        BCryptOpenAlgorithmProvider(&value_, algorithm, nullptr, 0);
    if (status < 0) ThrowStatus("open the Windows hash provider", status);
  }
  ~AlgorithmHandle() {
    if (value_) BCryptCloseAlgorithmProvider(value_, 0);
  }
  BCRYPT_ALG_HANDLE get() const { return value_; }

 private:
  BCRYPT_ALG_HANDLE value_ = nullptr;
};

[[noreturn]] void ThrowStatus(const char* operation, long status) {
  std::ostringstream message;
  message << "Could not " << operation << " (0x" << std::hex
          << static_cast<unsigned long>(status) << ").";
  throw std::runtime_error(message.str());
}

std::wstring Wide(const std::string& value) {
  if (value.empty()) return {};
  const int length = MultiByteToWideChar(
      CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
      static_cast<int>(value.size()), nullptr, 0);
  if (length <= 0) throw std::runtime_error("Platform key text is not valid UTF-8.");
  std::wstring result(static_cast<std::size_t>(length), L'\0');
  if (MultiByteToWideChar(
          CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
          static_cast<int>(value.size()), result.data(), length) != length) {
    throw std::runtime_error("Could not convert platform key text.");
  }
  return result;
}

std::string NewKeyId(const std::string& scope) {
  std::array<std::uint8_t, 16> random{};
  const NTSTATUS status = BCryptGenRandom(
      nullptr, random.data(), static_cast<ULONG>(random.size()),
      BCRYPT_USE_SYSTEM_PREFERRED_RNG);
  if (status < 0) ThrowStatus("generate a platform key identifier", status);
  std::ostringstream value;
  value << "faultline-" << scope << "-";
  for (const auto byte : random) {
    value << std::hex << std::setw(2) << std::setfill('0')
          << static_cast<unsigned int>(byte);
  }
  return value.str();
}

DWORD KeyFlags(const std::string& key_id) {
  return key_id.rfind("faultline-intake-", 0) == 0
      ? NCRYPT_MACHINE_KEY_FLAG
      : 0;
}

KeyHandle OpenKey(
    const ProviderHandle& provider,
    const std::string& key_id) {
  KeyHandle key;
  const std::wstring name = Wide(key_id);
  const SECURITY_STATUS status = NCryptOpenKey(
      provider.get(), key.out(), name.c_str(), 0,
      KeyFlags(key_id) | NCRYPT_SILENT_FLAG);
  if (status != ERROR_SUCCESS) ThrowStatus("open the TPM key", status);
  return key;
}

std::vector<std::uint8_t> ExportPublicKey(NCRYPT_KEY_HANDLE key) {
  DWORD size = 0;
  SECURITY_STATUS status = NCryptExportKey(
      key, 0, BCRYPT_ECCPUBLIC_BLOB, nullptr, nullptr, 0, &size, 0);
  if (status != ERROR_SUCCESS) ThrowStatus("measure the TPM public key", status);
  std::vector<std::uint8_t> blob(size);
  status = NCryptExportKey(
      key, 0, BCRYPT_ECCPUBLIC_BLOB, nullptr, blob.data(), size, &size, 0);
  if (status != ERROR_SUCCESS) ThrowStatus("export the TPM public key", status);
  blob.resize(size);
  return blob;
}

std::vector<std::uint8_t> Sha256(const std::string& value) {
  AlgorithmHandle algorithm(BCRYPT_SHA256_ALGORITHM);
  std::vector<std::uint8_t> output(32);
  const NTSTATUS status = BCryptHash(
      algorithm.get(), nullptr, 0,
      reinterpret_cast<PUCHAR>(const_cast<char*>(value.data())),
      static_cast<ULONG>(value.size()), output.data(),
      static_cast<ULONG>(output.size()));
  if (status < 0) ThrowStatus("hash the platform challenge", status);
  return output;
}

void ValidateScope(const std::string& scope) {
  if (scope != "developer" && scope != "intake" && scope != "device") {
    throw std::runtime_error("Platform key scope is invalid.");
  }
}

}  // namespace

void Configure(const std::string&) {}

Capability Probe() {
  try {
    ProviderHandle provider;
    const SECURITY_STATUS status = NCryptIsAlgSupported(
        provider.get(), BCRYPT_ECDSA_P256_ALGORITHM, 0);
    if (status != ERROR_SUCCESS) {
      return {false, false, "reduced", "windows_tpm",
              "The Windows TPM provider does not support P-256 keys."};
    }
    return {true, true, "hardware_bound", "windows_tpm", kDetail};
  } catch (const std::exception& error) {
    return {false, false, "reduced", "windows_tpm", error.what()};
  }
}

CreatedKey CreateKey(const std::string& scope, const std::string& label) {
  ValidateScope(scope);
  if (label.empty() || label.size() > 160) {
    throw std::runtime_error("Platform key label must contain 1-160 characters.");
  }
  ProviderHandle provider;
  const std::string key_id = NewKeyId(scope);
  const std::wstring name = Wide(key_id);
  KeyHandle key;
  SECURITY_STATUS status = NCryptCreatePersistedKey(
      provider.get(), key.out(), BCRYPT_ECDSA_P256_ALGORITHM, name.c_str(), 0,
      KeyFlags(key_id));
  if (status != ERROR_SUCCESS) ThrowStatus("create the TPM key", status);
  DWORD export_policy = 0;
  status = NCryptSetProperty(
      key.get(), NCRYPT_EXPORT_POLICY_PROPERTY,
      reinterpret_cast<PBYTE>(&export_policy), sizeof(export_policy), 0);
  if (status != ERROR_SUCCESS) {
    NCryptDeleteKey(key.release(), 0);
    ThrowStatus("make the TPM key non-exportable", status);
  }
  status = NCryptFinalizeKey(key.get(), NCRYPT_SILENT_FLAG);
  if (status != ERROR_SUCCESS) {
    NCryptDeleteKey(key.release(), 0);
    ThrowStatus("finalize the TPM key", status);
  }
  const auto blob = ExportPublicKey(key.get());
  if (blob.size() != sizeof(BCRYPT_ECCKEY_BLOB) + 64) {
    NCryptDeleteKey(key.release(), 0);
    throw std::runtime_error("Windows TPM returned an invalid P-256 public key.");
  }
  const auto* header =
      reinterpret_cast<const BCRYPT_ECCKEY_BLOB*>(blob.data());
  if (header->dwMagic != BCRYPT_ECDSA_PUBLIC_P256_MAGIC ||
      header->cbKey != 32) {
    NCryptDeleteKey(key.release(), 0);
    throw std::runtime_error("Windows TPM returned an unexpected public-key format.");
  }
  const auto coordinate = blob.begin() + sizeof(BCRYPT_ECCKEY_BLOB);
  return {
      key_id,
      scope,
      label,
      {coordinate, coordinate + 32},
      {coordinate + 32, coordinate + 64},
      "windows_tpm",
      kDetail,
  };
}

CreatedSignature Sign(
    const std::string& key_id,
    const std::string& challenge) {
  if (challenge.empty() || challenge.size() > 16384) {
    throw std::runtime_error("Invalid platform signing challenge.");
  }
  ProviderHandle provider;
  auto key = OpenKey(provider, key_id);
  const auto hash = Sha256(challenge);
  DWORD size = 0;
  SECURITY_STATUS status = NCryptSignHash(
      key.get(), nullptr, const_cast<PBYTE>(hash.data()),
      static_cast<DWORD>(hash.size()), nullptr, 0, &size,
      NCRYPT_SILENT_FLAG);
  if (status != ERROR_SUCCESS) ThrowStatus("measure the TPM signature", status);
  std::vector<std::uint8_t> signature(size);
  status = NCryptSignHash(
      key.get(), nullptr, const_cast<PBYTE>(hash.data()),
      static_cast<DWORD>(hash.size()), signature.data(), size, &size,
      NCRYPT_SILENT_FLAG);
  if (status != ERROR_SUCCESS) ThrowStatus("sign with the TPM key", status);
  signature.resize(size);
  if (signature.size() != 64) {
    throw std::runtime_error("Windows TPM returned an invalid P-256 signature.");
  }
  return {signature, false};
}

void DeleteKey(const std::string& key_id) {
  ProviderHandle provider;
  KeyHandle key;
  const std::wstring name = Wide(key_id);
  const SECURITY_STATUS open_status = NCryptOpenKey(
      provider.get(), key.out(), name.c_str(), 0,
      KeyFlags(key_id) | NCRYPT_SILENT_FLAG);
  if (open_status == NTE_BAD_KEYSET) return;
  if (open_status != ERROR_SUCCESS) ThrowStatus("open the TPM key for deletion", open_status);
  const SECURITY_STATUS delete_status = NCryptDeleteKey(key.release(), 0);
  if (delete_status != ERROR_SUCCESS) ThrowStatus("delete the TPM key", delete_status);
}

}  // namespace faultline
