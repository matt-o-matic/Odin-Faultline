#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace faultline {

std::string Base64Url(const std::vector<std::uint8_t>& bytes);
std::vector<std::uint8_t> EcdsaRawToDer(const std::vector<std::uint8_t>& raw);

}  // namespace faultline
