#include "platform-provider.h"

#include <sys/stat.h>

#include <filesystem>
#include <mutex>
#include <stdexcept>
#include <string>

namespace faultline {
namespace {

std::mutex configuration_mutex;
std::string key_store_root;

std::filesystem::path SafeRoot(const std::string& data_root) {
  if (data_root.empty() || data_root.size() > 4096) {
    throw std::runtime_error("Linux TPM data root is invalid.");
  }
  const std::filesystem::path root(data_root);
  if (!root.is_absolute()) {
    throw std::runtime_error("Linux TPM data root must be absolute.");
  }
  for (const auto& part : root) {
    if (part == "..") {
      throw std::runtime_error(
          "Linux TPM data root cannot traverse parent directories.");
    }
  }
  return root.lexically_normal();
}

}  // namespace

void Configure(const std::string& data_root) {
  const auto root = SafeRoot(data_root) / "tpm-keys";
  std::filesystem::create_directories(root);
  if (chmod(root.c_str(), 0700) != 0) {
    throw std::runtime_error("Could not protect the Linux TPM key store.");
  }
  std::lock_guard<std::mutex> lock(configuration_mutex);
  key_store_root = root.string();
}

std::string PlatformKeyStoreRoot() {
  std::lock_guard<std::mutex> lock(configuration_mutex);
  if (key_store_root.empty()) {
    throw std::runtime_error("Linux TPM key storage is not configured.");
  }
  return key_store_root;
}

}  // namespace faultline
