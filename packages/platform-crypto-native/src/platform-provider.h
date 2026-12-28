#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace faultline {

struct Capability {
  bool available;
  bool hardware_backed;
  std::string assurance_level;
  std::string provider;
  std::string detail;
};

struct CreatedKey {
  std::string key_id;
  std::string scope;
  std::string label;
  std::vector<std::uint8_t> x;
  std::vector<std::uint8_t> y;
  std::string provider;
  std::string platform_detail;
};

struct CreatedSignature {
  std::vector<std::uint8_t> bytes;
  bool der_encoded;
};

void Configure(const std::string& data_root);
std::string PlatformKeyStoreRoot();
Capability Probe();
CreatedKey CreateKey(const std::string& scope, const std::string& label);
CreatedSignature Sign(const std::string& key_id, const std::string& challenge);
void DeleteKey(const std::string& key_id);

#ifdef __APPLE__
void StoreProtectedSecret(
    const std::string& service,
    const std::string& account,
    const std::string& value,
    bool machine_scope,
    const std::vector<std::string>& trusted_applications);
std::string ReadProtectedSecret(
    const std::string& service,
    const std::string& account,
    bool machine_scope);
void DeleteProtectedSecret(
    const std::string& service,
    const std::string& account,
    bool machine_scope);
#endif

}  // namespace faultline
