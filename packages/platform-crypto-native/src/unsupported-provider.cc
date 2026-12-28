#include "platform-provider.h"

#include <stdexcept>

namespace faultline {

void Configure(const std::string&) {}

Capability Probe() {
  return {
      false,
      false,
      "reduced",
      "linux_tpm",
      "No packaged hardware-backed provider is available for this platform build.",
  };
}

CreatedKey CreateKey(const std::string&, const std::string&) {
  throw std::runtime_error("Hardware-backed platform keys are unavailable.");
}

CreatedSignature Sign(const std::string&, const std::string&) {
  throw std::runtime_error("Hardware-backed platform keys are unavailable.");
}

void DeleteKey(const std::string&) {}

}  // namespace faultline
