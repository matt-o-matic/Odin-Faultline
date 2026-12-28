#include "platform-provider.h"

#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#import <Foundation/Foundation.h>

#include <array>
#include <cstdint>
#include <iomanip>
#include <sstream>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

extern "C" char* FaultlineEnclaveCreate(const char*, const char*, char**);
extern "C" char* FaultlineEnclaveSign(const char*, const char*, const uint8_t*, intptr_t, char**);
extern "C" char* FaultlineEnclaveDelete(const char*, const char*, char**);

namespace faultline {
namespace {

constexpr char kDetail[] =
    "Non-exporting P-256 key sealed to the macOS Secure Enclave.";

thread_local std::string enclave_data_root;

std::vector<std::uint8_t> EnclaveResult(char* result, char* error) {
  const std::string detail = error ? error : "Secure Enclave operation failed.";
  free(error);
  if (!result) throw std::runtime_error(detail);
  @autoreleasepool {
    NSData* data = [[NSData alloc] initWithBase64EncodedString:
        [NSString stringWithUTF8String:result] options:0];
    free(result);
    if (!data) throw std::runtime_error("Invalid Secure Enclave bridge result.");
    const auto* bytes = static_cast<const std::uint8_t*>(data.bytes);
    std::vector<std::uint8_t> value;
    if (data.length) value.assign(bytes, bytes + data.length);
    [data release];
    return value;
  }
}

std::vector<std::uint8_t> CreateSealedKey(const std::string& key_id) {
  char* error = nullptr;
  char* result = FaultlineEnclaveCreate(enclave_data_root.c_str(), key_id.c_str(), &error);
  return EnclaveResult(result, error);
}

template <typename T>
class CfRef {
 public:
  explicit CfRef(T value = nullptr) : value_(value) {}
  CfRef(const CfRef&) = delete;
  CfRef& operator=(const CfRef&) = delete;
  CfRef(CfRef&& other) noexcept : value_(other.release()) {}
  ~CfRef() {
    if (value_) CFRelease(value_);
  }
  T get() const { return value_; }
  T release() {
    const auto value = value_;
    value_ = nullptr;
    return value;
  }

 private:
  T value_;
};

std::string Utf8(CFStringRef value) {
  if (!value) return "unknown error";
  const CFIndex maximum =
      CFStringGetMaximumSizeForEncoding(CFStringGetLength(value), kCFStringEncodingUTF8) + 1;
  std::vector<char> bytes(static_cast<std::size_t>(maximum), '\0');
  if (!CFStringGetCString(value, bytes.data(), maximum, kCFStringEncodingUTF8)) {
    return "unreadable platform error";
  }
  return bytes.data();
}

[[noreturn]] void ThrowError(const char* operation, CFErrorRef error) {
  const CfRef<CFStringRef> description(
      error ? CFErrorCopyDescription(error) : nullptr);
  std::ostringstream message;
  message << "Could not " << operation;
  if (error) {
    message << " (" << CFErrorGetCode(error) << ": "
            << Utf8(description.get()) << ")";
  }
  message << ".";
  throw std::runtime_error(message.str());
}

[[noreturn]] void ThrowStatus(const char* operation, OSStatus status) {
  const CfRef<CFStringRef> description(SecCopyErrorMessageString(status, nullptr));
  std::ostringstream message;
  message << "Could not " << operation << " (" << status << ": "
          << Utf8(description.get()) << ").";
  throw std::runtime_error(message.str());
}

CfRef<CFDataRef> Data(const std::string& value) {
  return CfRef<CFDataRef>(CFDataCreate(
      kCFAllocatorDefault,
      reinterpret_cast<const UInt8*>(value.data()),
      static_cast<CFIndex>(value.size())));
}

CfRef<CFStringRef> String(const std::string& value) {
  return CfRef<CFStringRef>(CFStringCreateWithBytes(
      kCFAllocatorDefault,
      reinterpret_cast<const UInt8*>(value.data()),
      static_cast<CFIndex>(value.size()),
      kCFStringEncodingUTF8,
      false));
}

CfRef<CFMutableDictionaryRef> Dictionary() {
  return CfRef<CFMutableDictionaryRef>(CFDictionaryCreateMutable(
      kCFAllocatorDefault,
      0,
      &kCFTypeDictionaryKeyCallBacks,
      &kCFTypeDictionaryValueCallBacks));
}

CfRef<CFMutableArrayRef> Array() {
  return CfRef<CFMutableArrayRef>(CFArrayCreateMutable(
      kCFAllocatorDefault,
      0,
      &kCFTypeArrayCallBacks));
}

void DisableKeychainUserInteraction() {
  const OSStatus status = SecKeychainSetUserInteractionAllowed(false);
  if (status != errSecSuccess) {
    ThrowStatus("disable macOS Keychain user interaction", status);
  }
}

CfRef<SecKeychainRef> SystemKeychain() {
  SecKeychainRef raw_keychain = nullptr;
  const OSStatus status = SecKeychainCopyDomainDefault(
      kSecPreferencesDomainSystem,
      &raw_keychain);
  CfRef<SecKeychainRef> keychain(raw_keychain);
  if (status != errSecSuccess || !keychain.get()) {
    ThrowStatus("open the macOS System Keychain", status);
  }
  return keychain;
}

std::string NewKeyId(const std::string& scope) {
  std::array<std::uint8_t, 16> random{};
  if (SecRandomCopyBytes(
          kSecRandomDefault, random.size(), random.data()) != errSecSuccess) {
    throw std::runtime_error("Could not generate a macOS platform key identifier.");
  }
  std::ostringstream value;
  value << "faultline-" << scope << "-";
  for (const auto byte : random) {
    value << std::hex << std::setw(2) << std::setfill('0')
          << static_cast<unsigned int>(byte);
  }
  return value.str();
}

void ValidateScope(const std::string& scope) {
  if (scope != "developer" && scope != "intake" && scope != "device") {
    throw std::runtime_error("Platform key scope is invalid.");
  }
}

CfRef<CFMutableDictionaryRef> KeyQuery(
    const std::string& key_id,
    bool return_reference) {
  auto query = Dictionary();
  const auto tag = Data(key_id);
  if (!query.get() || !tag.get()) {
    throw std::runtime_error("Could not allocate the macOS key query.");
  }
  CFDictionarySetValue(query.get(), kSecClass, kSecClassKey);
  CFDictionarySetValue(
      query.get(), kSecAttrKeyType, kSecAttrKeyTypeECSECPrimeRandom);
  CFDictionarySetValue(
      query.get(), kSecAttrKeyClass, kSecAttrKeyClassPrivate);
  CFDictionarySetValue(query.get(), kSecAttrApplicationTag, tag.get());
  if (return_reference) {
    CFDictionarySetValue(query.get(), kSecReturnRef, kCFBooleanTrue);
    CFDictionarySetValue(query.get(), kSecMatchLimit, kSecMatchLimitOne);
  }
  return query;
}

CfRef<CFMutableDictionaryRef> SecretQuery(
    const std::string& service,
    const std::string& account,
    bool machine_scope) {
  DisableKeychainUserInteraction();
  auto query = Dictionary();
  const auto service_value = String(service);
  const auto account_value = String(account);
  if (!query.get() || !service_value.get() || !account_value.get()) {
    throw std::runtime_error("Could not allocate the macOS protected-secret query.");
  }
  CFDictionarySetValue(query.get(), kSecClass, kSecClassGenericPassword);
  CFDictionarySetValue(query.get(), kSecAttrService, service_value.get());
  CFDictionarySetValue(query.get(), kSecAttrAccount, account_value.get());
  CFDictionarySetValue(
      query.get(), kSecUseAuthenticationUI, kSecUseAuthenticationUIFail);
  if (machine_scope) {
    const auto keychain = SystemKeychain();
    const auto search_list = Array();
    if (!search_list.get()) {
      throw std::runtime_error(
          "Could not allocate the macOS System Keychain search list.");
    }
    CFArrayAppendValue(search_list.get(), keychain.get());
    CFDictionarySetValue(
        query.get(), kSecMatchSearchList, search_list.get());
  }
  return query;
}

CfRef<SecAccessRef> SecretAccess(
    const std::vector<std::string>& trusted_applications) {
  if (trusted_applications.empty() || trusted_applications.size() > 8) {
    throw std::runtime_error(
        "macOS Keychain protection requires trusted applications.");
  }
  const auto trusted = Array();
  if (!trusted.get()) {
    throw std::runtime_error(
        "Could not allocate the macOS trusted-application list.");
  }
  for (const auto& path : trusted_applications) {
    if (path.empty() || path.size() > 4096 || path.front() != '/'
        || path.find('\0') != std::string::npos) {
      throw std::runtime_error(
          "A macOS trusted-application path is invalid.");
    }
    SecTrustedApplicationRef raw_application = nullptr;
    const OSStatus status = SecTrustedApplicationCreateFromPath(
        path.c_str(),
        &raw_application);
    const CfRef<SecTrustedApplicationRef> application(raw_application);
    if (status != errSecSuccess || !application.get()) {
      ThrowStatus("create a macOS trusted application", status);
    }
    CFArrayAppendValue(trusted.get(), application.get());
  }
  SecAccessRef raw_access = nullptr;
  const OSStatus status = SecAccessCreate(
      CFSTR("Faultline protected secret"),
      trusted.get(),
      &raw_access);
  CfRef<SecAccessRef> access(raw_access);
  if (status != errSecSuccess || !access.get()) {
    ThrowStatus("create macOS Keychain access", status);
  }
  return access;
}

CfRef<SecKeyRef> OpenKey(const std::string& key_id) {
  const auto query = KeyQuery(key_id, true);
  CFTypeRef result = nullptr;
  const OSStatus status = SecItemCopyMatching(query.get(), &result);
  if (status != errSecSuccess) ThrowStatus("open the Secure Enclave key", status);
  if (!result || CFGetTypeID(result) != SecKeyGetTypeID()) {
    if (result) CFRelease(result);
    throw std::runtime_error("macOS returned an invalid Secure Enclave key.");
  }
  return CfRef<SecKeyRef>(
      reinterpret_cast<SecKeyRef>(const_cast<void*>(result)));
}

std::vector<std::uint8_t> SignWithKey(
    SecKeyRef key,
    const std::string& challenge) {
  const auto message = Data(challenge);
  if (!message.get()) {
    throw std::runtime_error("Could not allocate the macOS signing challenge.");
  }
  CFErrorRef raw_error = nullptr;
  const CfRef<CFDataRef> signature(SecKeyCreateSignature(
      key,
      kSecKeyAlgorithmECDSASignatureMessageX962SHA256,
      message.get(),
      &raw_error));
  const CfRef<CFErrorRef> error(raw_error);
  if (!signature.get()) {
    ThrowError("sign with the Secure Enclave key", error.get());
  }
  const auto size = CFDataGetLength(signature.get());
  const auto* bytes = CFDataGetBytePtr(signature.get());
  if (size < 8 || size > 128 || !bytes) {
    throw std::runtime_error(
        "Secure Enclave returned an invalid P-256 signature.");
  }
  return {bytes, bytes + size};
}

}  // namespace

void Configure(const std::string& data_root) {
  if (data_root.empty() || data_root.size() > 4096 || data_root[0] != '/'
      || data_root.find('\0') != std::string::npos) {
    throw std::runtime_error("macOS platform-key data root is invalid.");
  }
  DisableKeychainUserInteraction();
  enclave_data_root = data_root;
}

Capability Probe() {
  const std::string key_id = NewKeyId("se-device");
  try {
    CreateSealedKey(key_id);
    Sign(key_id, "faultline-secure-enclave-probe");
    DeleteKey(key_id);
    return {
        true, true, "hardware_bound", "macos_secure_enclave", kDetail};
  } catch (const std::exception& error) {
    try {
      DeleteKey(key_id);
    } catch (...) {
    }
    return {
        false, false, "reduced", "macos_secure_enclave", error.what()};
  }
}

CreatedKey CreateKey(const std::string& scope, const std::string& label) {
  ValidateScope(scope);
  if (label.empty() || label.size() > 160) {
    throw std::runtime_error(
        "Platform key label must contain 1-160 characters.");
  }
  const std::string key_id = NewKeyId("se-" + scope);
  try {
    const auto coordinates = CreateSealedKey(key_id);
    if (coordinates.size() != 65 || coordinates[0] != 4) {
      throw std::runtime_error("Secure Enclave returned invalid P-256 coordinates.");
    }
    return {
        key_id,
        scope,
        label,
        {coordinates.begin() + 1, coordinates.begin() + 33},
        {coordinates.begin() + 33, coordinates.end()},
        "macos_secure_enclave",
        kDetail,
    };
  } catch (...) {
    try {
      DeleteKey(key_id);
    } catch (...) {
    }
    throw;
  }
}

CreatedSignature Sign(
    const std::string& key_id,
    const std::string& challenge) {
  if (challenge.empty() || challenge.size() > 16384) {
    throw std::runtime_error("Invalid platform signing challenge.");
  }
  if (key_id.rfind("faultline-se-", 0) == 0) {
    char* error = nullptr;
    char* result = FaultlineEnclaveSign(enclave_data_root.c_str(), key_id.c_str(),
        reinterpret_cast<const uint8_t*>(challenge.data()), challenge.size(), &error);
    return {EnclaveResult(result, error), true};
  }
  const auto key = OpenKey(key_id);
  return {SignWithKey(key.get(), challenge), true};
}

void DeleteKey(const std::string& key_id) {
  if (key_id.rfind("faultline-se-", 0) == 0) {
    char* error = nullptr;
    char* result = FaultlineEnclaveDelete(enclave_data_root.c_str(), key_id.c_str(), &error);
    EnclaveResult(result, error);
    return;
  }
  const auto query = KeyQuery(key_id, false);
  const OSStatus status = SecItemDelete(query.get());
  if (status != errSecSuccess && status != errSecItemNotFound) {
    ThrowStatus("delete the Secure Enclave key", status);
  }
}

void StoreProtectedSecret(
    const std::string& service,
    const std::string& account,
    const std::string& value,
    bool machine_scope,
    const std::vector<std::string>& trusted_applications) {
  if (service.empty() || account.empty() || value.empty()) {
    throw std::runtime_error("macOS protected-secret attributes are invalid.");
  }
  const auto query = SecretQuery(service, account, machine_scope);
  const auto bytes = Data(value);
  const auto update = Dictionary();
  if (!bytes.get() || !update.get()) {
    throw std::runtime_error("Could not allocate the macOS protected secret.");
  }
  CFDictionarySetValue(update.get(), kSecValueData, bytes.get());
  if (machine_scope && trusted_applications.empty()) {
    throw std::runtime_error(
        "System Keychain protection requires trusted applications.");
  }
  const auto access = trusted_applications.empty()
      ? CfRef<SecAccessRef>()
      : SecretAccess(trusted_applications);
  OSStatus status = SecItemUpdate(query.get(), update.get());
  if (status == errSecItemNotFound) {
    CFDictionarySetValue(query.get(), kSecValueData, bytes.get());
    if (machine_scope) {
      const auto keychain = SystemKeychain();
      CFDictionaryRemoveValue(query.get(), kSecMatchSearchList);
      CFDictionarySetValue(query.get(), kSecUseKeychain, keychain.get());
    } else {
      CFDictionarySetValue(
          query.get(),
          kSecAttrAccessible,
          kSecAttrAccessibleWhenUnlockedThisDeviceOnly);
    }
    if (access.get()) {
      CFDictionarySetValue(query.get(), kSecAttrAccess, access.get());
    }
    status = SecItemAdd(query.get(), nullptr);
  }
  if (status != errSecSuccess) {
    ThrowStatus("store the macOS protected secret", status);
  }
}

std::string ReadProtectedSecret(
    const std::string& service,
    const std::string& account,
    bool machine_scope) {
  const auto query = SecretQuery(service, account, machine_scope);
  CFDictionarySetValue(query.get(), kSecReturnData, kCFBooleanTrue);
  CFDictionarySetValue(query.get(), kSecMatchLimit, kSecMatchLimitOne);
  CFTypeRef result = nullptr;
  const OSStatus status = SecItemCopyMatching(query.get(), &result);
  if (status != errSecSuccess) {
    ThrowStatus("read the macOS protected secret", status);
  }
  const CfRef<CFTypeRef> owned_result(result);
  if (!result || CFGetTypeID(result) != CFDataGetTypeID()) {
    throw std::runtime_error("macOS returned invalid protected-secret data.");
  }
  const auto data = reinterpret_cast<CFDataRef>(result);
  const auto size = CFDataGetLength(data);
  const auto* bytes = CFDataGetBytePtr(data);
  if (size <= 0 || !bytes) {
    throw std::runtime_error("macOS returned an empty protected secret.");
  }
  return {
      reinterpret_cast<const char*>(bytes),
      static_cast<std::size_t>(size),
  };
}

void DeleteProtectedSecret(
    const std::string& service,
    const std::string& account,
    bool machine_scope) {
  const auto query = SecretQuery(service, account, machine_scope);
  const OSStatus status = SecItemDelete(query.get());
  if (status != errSecSuccess && status != errSecItemNotFound) {
    ThrowStatus("delete the macOS protected secret", status);
  }
}

}  // namespace faultline
