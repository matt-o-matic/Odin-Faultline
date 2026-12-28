#include "encoding.h"

#include <stdexcept>

namespace faultline {
namespace {

constexpr char kBase64Alphabet[] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

void AppendInteger(
    std::vector<std::uint8_t>* output,
    const std::uint8_t* bytes,
    std::size_t length) {
  std::size_t offset = 0;
  while (offset + 1 < length && bytes[offset] == 0) ++offset;
  const bool needs_zero = (bytes[offset] & 0x80U) != 0;
  const std::size_t integer_length = length - offset + (needs_zero ? 1 : 0);
  output->push_back(0x02);
  output->push_back(static_cast<std::uint8_t>(integer_length));
  if (needs_zero) output->push_back(0);
  output->insert(output->end(), bytes + offset, bytes + length);
}

}  // namespace

std::string Base64Url(const std::vector<std::uint8_t>& bytes) {
  std::string result;
  result.reserve((bytes.size() * 4 + 2) / 3);
  std::size_t index = 0;
  while (index + 3 <= bytes.size()) {
    const std::uint32_t value =
        (static_cast<std::uint32_t>(bytes[index]) << 16U) |
        (static_cast<std::uint32_t>(bytes[index + 1]) << 8U) |
        static_cast<std::uint32_t>(bytes[index + 2]);
    result.push_back(kBase64Alphabet[(value >> 18U) & 63U]);
    result.push_back(kBase64Alphabet[(value >> 12U) & 63U]);
    result.push_back(kBase64Alphabet[(value >> 6U) & 63U]);
    result.push_back(kBase64Alphabet[value & 63U]);
    index += 3;
  }
  const std::size_t remaining = bytes.size() - index;
  if (remaining == 1) {
    const std::uint32_t value = static_cast<std::uint32_t>(bytes[index]) << 16U;
    result.push_back(kBase64Alphabet[(value >> 18U) & 63U]);
    result.push_back(kBase64Alphabet[(value >> 12U) & 63U]);
  } else if (remaining == 2) {
    const std::uint32_t value =
        (static_cast<std::uint32_t>(bytes[index]) << 16U) |
        (static_cast<std::uint32_t>(bytes[index + 1]) << 8U);
    result.push_back(kBase64Alphabet[(value >> 18U) & 63U]);
    result.push_back(kBase64Alphabet[(value >> 12U) & 63U]);
    result.push_back(kBase64Alphabet[(value >> 6U) & 63U]);
  }
  return result;
}

std::vector<std::uint8_t> EcdsaRawToDer(const std::vector<std::uint8_t>& raw) {
  if (raw.empty() || raw.size() % 2 != 0) {
    throw std::runtime_error("Platform provider returned an invalid ECDSA signature.");
  }
  const std::size_t coordinate_length = raw.size() / 2;
  std::vector<std::uint8_t> integers;
  AppendInteger(&integers, raw.data(), coordinate_length);
  AppendInteger(&integers, raw.data() + coordinate_length, coordinate_length);
  if (integers.size() > 127) {
    throw std::runtime_error("Platform provider returned an oversized ECDSA signature.");
  }
  std::vector<std::uint8_t> der;
  der.reserve(integers.size() + 2);
  der.push_back(0x30);
  der.push_back(static_cast<std::uint8_t>(integers.size()));
  for (const auto byte : integers) der.push_back(byte);
  return der;
}

}  // namespace faultline
