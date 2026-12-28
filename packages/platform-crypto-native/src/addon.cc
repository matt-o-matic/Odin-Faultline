#include <node_api.h>

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <ctime>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#include "encoding.h"
#include "platform-provider.h"

namespace {

void Check(napi_status status, const char* operation) {
  if (status != napi_ok) throw std::runtime_error(operation);
}

napi_value String(napi_env env, const std::string& value) {
  napi_value result;
  Check(napi_create_string_utf8(env, value.c_str(), value.size(), &result),
        "Could not create native string.");
  return result;
}

napi_value Boolean(napi_env env, bool value) {
  napi_value result;
  Check(napi_get_boolean(env, value, &result), "Could not create native boolean.");
  return result;
}

void Set(napi_env env, napi_value object, const char* name, napi_value value) {
  Check(napi_set_named_property(env, object, name, value),
        "Could not construct native provider result.");
}

std::string ArgumentString(
    napi_env env,
    napi_callback_info info,
    std::size_t index,
    std::size_t expected) {
  napi_value arguments[5];
  std::size_t count = 5;
  Check(napi_get_cb_info(env, info, &count, arguments, nullptr, nullptr),
        "Could not read native provider arguments.");
  if (count != expected || index >= count) {
    throw std::runtime_error("Native provider received an invalid argument count.");
  }
  napi_valuetype type;
  Check(napi_typeof(env, arguments[index], &type),
        "Could not inspect native provider argument.");
  if (type != napi_string) {
    throw std::runtime_error("Native provider arguments must be strings.");
  }
  std::size_t length = 0;
  Check(napi_get_value_string_utf8(env, arguments[index], nullptr, 0, &length),
        "Could not measure native provider argument.");
  std::string value(length, '\0');
  Check(napi_get_value_string_utf8(
            env, arguments[index], value.data(), value.size() + 1, &length),
        "Could not read native provider argument.");
  value.resize(length);
  return value;
}

#ifdef __APPLE__
bool ArgumentBoolean(
    napi_env env,
    napi_callback_info info,
    std::size_t index,
    std::size_t expected) {
  napi_value arguments[5];
  std::size_t count = 5;
  Check(napi_get_cb_info(env, info, &count, arguments, nullptr, nullptr),
        "Could not read native provider arguments.");
  if (count != expected || index >= count) {
    throw std::runtime_error("Native provider received an invalid argument count.");
  }
  napi_valuetype type;
  Check(napi_typeof(env, arguments[index], &type),
        "Could not inspect native provider argument.");
  if (type != napi_boolean) {
    throw std::runtime_error("Native provider expected a boolean argument.");
  }
  bool value = false;
  Check(napi_get_value_bool(env, arguments[index], &value),
        "Could not read native provider boolean.");
  return value;
}

std::vector<std::string> ArgumentStringArray(
    napi_env env,
    napi_callback_info info,
    std::size_t index,
    std::size_t expected) {
  napi_value arguments[5];
  std::size_t count = 5;
  Check(napi_get_cb_info(env, info, &count, arguments, nullptr, nullptr),
        "Could not read native provider arguments.");
  if (count != expected || index >= count) {
    throw std::runtime_error("Native provider received an invalid argument count.");
  }
  bool is_array = false;
  Check(napi_is_array(env, arguments[index], &is_array),
        "Could not inspect native provider array.");
  if (!is_array) {
    throw std::runtime_error("Native provider expected an array argument.");
  }
  std::uint32_t length = 0;
  Check(napi_get_array_length(env, arguments[index], &length),
        "Could not measure native provider array.");
  if (length > 8) {
    throw std::runtime_error("Native provider received too many trusted applications.");
  }
  std::vector<std::string> values;
  values.reserve(length);
  for (std::uint32_t item_index = 0; item_index < length; item_index += 1) {
    napi_value item;
    Check(napi_get_element(env, arguments[index], item_index, &item),
          "Could not read native provider array item.");
    napi_valuetype type;
    Check(napi_typeof(env, item, &type),
          "Could not inspect native provider array item.");
    if (type != napi_string) {
      throw std::runtime_error(
          "Native provider trusted applications must be strings.");
    }
    std::size_t item_length = 0;
    Check(napi_get_value_string_utf8(env, item, nullptr, 0, &item_length),
          "Could not measure native provider array item.");
    std::string value(item_length, '\0');
    Check(napi_get_value_string_utf8(
              env, item, value.data(), value.size() + 1, &item_length),
          "Could not read native provider array item.");
    value.resize(item_length);
    values.push_back(std::move(value));
  }
  return values;
}
#endif

std::string IsoTimestamp() {
  const auto now = std::chrono::system_clock::now();
  const std::time_t value = std::chrono::system_clock::to_time_t(now);
  std::tm utc{};
#ifdef _WIN32
  gmtime_s(&utc, &value);
#else
  gmtime_r(&value, &utc);
#endif
  char output[32];
  std::strftime(output, sizeof(output), "%Y-%m-%dT%H:%M:%SZ", &utc);
  return output;
}

void ValidateOwnedKeyId(const std::string& key_id) {
  const std::string prefixes[] = {
#ifdef __APPLE__
      "faultline-se-device-",
      "faultline-se-developer-",
      "faultline-se-intake-",
#endif
      "faultline-device-",
      "faultline-developer-",
      "faultline-intake-",
  };
  for (const auto& prefix : prefixes) {
    if (key_id.size() == prefix.size() + 32 &&
        key_id.rfind(prefix, 0) == 0 &&
        std::all_of(
            key_id.begin() + static_cast<std::ptrdiff_t>(prefix.size()),
            key_id.end(),
            [](char value) {
              return (value >= '0' && value <= '9') ||
                  (value >= 'a' && value <= 'f');
            })) {
      return;
    }
  }
  throw std::runtime_error("Native provider refused a non-Faultline key handle.");
}

napi_value Probe(napi_env env, napi_callback_info info) {
  try {
    faultline::Configure(ArgumentString(env, info, 0, 1));
    const auto capability = faultline::Probe();
    napi_value result;
    Check(napi_create_object(env, &result), "Could not create capability result.");
    Set(env, result, "available", Boolean(env, capability.available));
    Set(env, result, "assuranceLevel", String(env, capability.assurance_level));
    Set(env, result, "provider", String(env, capability.provider));
    Set(env, result, "hardwareBacked", Boolean(env, capability.hardware_backed));
    Set(env, result, "detail", String(env, capability.detail));
    return result;
  } catch (const std::exception& error) {
    napi_throw_error(env, nullptr, error.what());
    return nullptr;
  }
}

napi_value CreateKey(napi_env env, napi_callback_info info) {
  try {
    faultline::Configure(ArgumentString(env, info, 0, 3));
    const std::string scope = ArgumentString(env, info, 1, 3);
    const std::string label = ArgumentString(env, info, 2, 3);
    const auto key = faultline::CreateKey(scope, label);
    ValidateOwnedKeyId(key.key_id);
    napi_value result;
    napi_value public_jwk;
    napi_value evidence;
    Check(napi_create_object(env, &result), "Could not create key result.");
    Check(napi_create_object(env, &public_jwk), "Could not create public key result.");
    Check(napi_create_object(env, &evidence), "Could not create assurance result.");
    Set(env, public_jwk, "kty", String(env, "EC"));
    Set(env, public_jwk, "crv", String(env, "P-256"));
    Set(env, public_jwk, "x", String(env, faultline::Base64Url(key.x)));
    Set(env, public_jwk, "y", String(env, faultline::Base64Url(key.y)));
    Set(env, evidence, "provider", String(env, key.provider));
    Set(env, evidence, "hardwareBacked", Boolean(env, true));
    Set(env, evidence, "platformDetail", String(env, key.platform_detail));
    Set(env, result, "keyId", String(env, key.key_id));
    Set(env, result, "scope", String(env, key.scope));
    Set(env, result, "label", String(env, key.label));
    Set(env, result, "algorithm", String(env, "ES256"));
    Set(env, result, "publicJwk", public_jwk);
    Set(env, result, "assuranceLevel", String(env, "hardware_bound"));
    Set(env, result, "assuranceEvidence", evidence);
    Set(env, result, "createdAt", String(env, IsoTimestamp()));
    return result;
  } catch (const std::exception& error) {
    napi_throw_error(env, nullptr, error.what());
    return nullptr;
  }
}

napi_value Sign(napi_env env, napi_callback_info info) {
  try {
    faultline::Configure(ArgumentString(env, info, 0, 3));
    const std::string key_id = ArgumentString(env, info, 1, 3);
    const std::string challenge = ArgumentString(env, info, 2, 3);
    ValidateOwnedKeyId(key_id);
    const auto signature = faultline::Sign(key_id, challenge);
    const auto der = signature.der_encoded
        ? signature.bytes
        : faultline::EcdsaRawToDer(signature.bytes);
    napi_value result;
    Check(napi_create_object(env, &result), "Could not create signature result.");
    Set(env, result, "keyId", String(env, key_id));
    Set(env, result, "algorithm", String(env, "ES256"));
    Set(env, result, "signature", String(env, faultline::Base64Url(der)));
    return result;
  } catch (const std::exception& error) {
    napi_throw_error(env, nullptr, error.what());
    return nullptr;
  }
}

napi_value DeleteKey(napi_env env, napi_callback_info info) {
  try {
    faultline::Configure(ArgumentString(env, info, 0, 2));
    const std::string key_id = ArgumentString(env, info, 1, 2);
    ValidateOwnedKeyId(key_id);
    faultline::DeleteKey(key_id);
    napi_value result;
    Check(napi_get_undefined(env, &result), "Could not create delete result.");
    return result;
  } catch (const std::exception& error) {
    napi_throw_error(env, nullptr, error.what());
    return nullptr;
  }
}

#ifdef __APPLE__
napi_value StoreProtectedSecret(napi_env env, napi_callback_info info) {
  try {
    const std::string service = ArgumentString(env, info, 0, 5);
    const std::string account = ArgumentString(env, info, 1, 5);
    const std::string value = ArgumentString(env, info, 2, 5);
    const bool machine_scope = ArgumentBoolean(env, info, 3, 5);
    const auto trusted_applications = ArgumentStringArray(env, info, 4, 5);
    faultline::StoreProtectedSecret(
        service, account, value, machine_scope, trusted_applications);
    napi_value result;
    Check(napi_get_undefined(env, &result), "Could not create secret-store result.");
    return result;
  } catch (const std::exception& error) {
    napi_throw_error(env, nullptr, error.what());
    return nullptr;
  }
}

napi_value ReadProtectedSecret(napi_env env, napi_callback_info info) {
  try {
    const std::string service = ArgumentString(env, info, 0, 3);
    const std::string account = ArgumentString(env, info, 1, 3);
    const bool machine_scope = ArgumentBoolean(env, info, 2, 3);
    return String(
        env, faultline::ReadProtectedSecret(service, account, machine_scope));
  } catch (const std::exception& error) {
    napi_throw_error(env, nullptr, error.what());
    return nullptr;
  }
}

napi_value DeleteProtectedSecret(napi_env env, napi_callback_info info) {
  try {
    const std::string service = ArgumentString(env, info, 0, 3);
    const std::string account = ArgumentString(env, info, 1, 3);
    const bool machine_scope = ArgumentBoolean(env, info, 2, 3);
    faultline::DeleteProtectedSecret(service, account, machine_scope);
    napi_value result;
    Check(napi_get_undefined(env, &result), "Could not create secret-delete result.");
    return result;
  } catch (const std::exception& error) {
    napi_throw_error(env, nullptr, error.what());
    return nullptr;
  }
}
#endif

napi_value Initialize(napi_env env, napi_value exports) {
  const napi_property_descriptor properties[] = {
      {"probe", nullptr, Probe, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"createKey", nullptr, CreateKey, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"sign", nullptr, Sign, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"deleteKey", nullptr, DeleteKey, nullptr, nullptr, nullptr, napi_default, nullptr},
#ifdef __APPLE__
      {"storeProtectedSecret", nullptr, StoreProtectedSecret, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"readProtectedSecret", nullptr, ReadProtectedSecret, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"deleteProtectedSecret", nullptr, DeleteProtectedSecret, nullptr, nullptr, nullptr, napi_default, nullptr},
#endif
  };
  Check(napi_define_properties(
            env, exports, sizeof(properties) / sizeof(properties[0]), properties),
        "Could not initialize native platform provider.");
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Initialize)
