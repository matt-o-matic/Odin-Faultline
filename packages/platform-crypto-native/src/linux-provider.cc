#include "platform-provider.h"

#include <fcntl.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <sys/stat.h>
#include <tss2/tss2_esys.h>
#include <tss2/tss2_mu.h>
#include <tss2/tss2_rc.h>
#include <tss2/tss2_tctildr.h>
#include <unistd.h>

#include <array>
#include <cerrno>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <iomanip>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

namespace faultline {
namespace {

constexpr char kDetail[] =
    "Non-migratory P-256 child key created and exercised through TPM 2.0 ESAPI.";

constexpr char kMissingDevice[] =
    "No TPM 2.0 device is available at /dev/tpmrm0 or /dev/tpm0.";

// A host without a TPM is an expected, handled outcome that Faultline reports
// as reduced assurance. Keep the TSS transport loader from writing its own
// probe failures to the installer's output unless an operator asked for them.
void QuietTransportDiagnostics() {
  setenv("TSS2_LOG", "all+NONE", 0);
}

bool TpmTransportPresent() {
  const char* configured = std::getenv("TSS2_TCTI");
  if (configured && *configured) return true;
  return access("/dev/tpmrm0", F_OK) == 0 || access("/dev/tpm0", F_OK) == 0;
}

[[noreturn]] void ThrowTss(const char* operation, TSS2_RC status) {
  std::ostringstream message;
  message << "Could not " << operation << " (0x" << std::hex << status
          << ": " << Tss2_RC_Decode(status) << ").";
  throw std::runtime_error(message.str());
}

class EsysContext {
 public:
  EsysContext() {
    QuietTransportDiagnostics();
    const char* configured_tcti = std::getenv("TSS2_TCTI");
    TSS2_RC status = Tss2_TctiLdr_Initialize(
        configured_tcti && *configured_tcti ? configured_tcti : nullptr,
        &tcti_);
    if (status != TSS2_RC_SUCCESS) {
      ThrowTss("load a Linux TPM transport", status);
    }
    status = Esys_Initialize(&value_, tcti_, nullptr);
    if (status != TSS2_RC_SUCCESS) {
      Tss2_TctiLdr_Finalize(&tcti_);
      ThrowTss("initialize the Linux TPM provider", status);
    }
  }

  EsysContext(const EsysContext&) = delete;
  EsysContext& operator=(const EsysContext&) = delete;

  ~EsysContext() {
    if (value_) Esys_Finalize(&value_);
    if (tcti_) Tss2_TctiLdr_Finalize(&tcti_);
  }

  ESYS_CONTEXT* get() const { return value_; }

 private:
  TSS2_TCTI_CONTEXT* tcti_ = nullptr;
  ESYS_CONTEXT* value_ = nullptr;
};

template <typename T>
class EsysValue {
 public:
  EsysValue() = default;
  EsysValue(const EsysValue&) = delete;
  EsysValue& operator=(const EsysValue&) = delete;
  ~EsysValue() {
    if (value_) Esys_Free(value_);
  }
  T** out() { return &value_; }
  T* get() const { return value_; }

 private:
  T* value_ = nullptr;
};

class TransientHandle {
 public:
  explicit TransientHandle(ESYS_CONTEXT* context) : context_(context) {}
  TransientHandle(const TransientHandle&) = delete;
  TransientHandle& operator=(const TransientHandle&) = delete;
  TransientHandle(TransientHandle&& other) noexcept
      : context_(other.context_), value_(other.value_) {
    other.value_ = ESYS_TR_NONE;
  }
  ~TransientHandle() {
    if (value_ != ESYS_TR_NONE) Esys_FlushContext(context_, value_);
  }
  ESYS_TR* out() { return &value_; }
  ESYS_TR get() const { return value_; }

 private:
  ESYS_CONTEXT* context_;
  ESYS_TR value_ = ESYS_TR_NONE;
};

struct KeyBlobs {
  TPM2B_PRIVATE private_blob{};
  TPM2B_PUBLIC public_blob{};
};

void ValidateScope(const std::string& scope) {
  if (scope != "developer" && scope != "intake" && scope != "device") {
    throw std::runtime_error("Platform key scope is invalid.");
  }
}

std::string NewKeyId(const std::string& scope) {
  std::array<std::uint8_t, 16> random{};
  if (RAND_bytes(random.data(), static_cast<int>(random.size())) != 1) {
    throw std::runtime_error("Could not generate a Linux TPM key identifier.");
  }
  std::ostringstream value;
  value << "faultline-" << scope << "-";
  for (const auto byte : random) {
    value << std::hex << std::setw(2) << std::setfill('0')
          << static_cast<unsigned int>(byte);
  }
  return value.str();
}

std::filesystem::path BlobPath(const std::string& key_id) {
  return std::filesystem::path(PlatformKeyStoreRoot()) / (key_id + ".blob");
}

TPM2B_PUBLIC ParentTemplate() {
  TPM2B_PUBLIC value{};
  value.publicArea.type = TPM2_ALG_ECC;
  value.publicArea.nameAlg = TPM2_ALG_SHA256;
  value.publicArea.objectAttributes =
      TPMA_OBJECT_RESTRICTED |
      TPMA_OBJECT_DECRYPT |
      TPMA_OBJECT_FIXEDTPM |
      TPMA_OBJECT_FIXEDPARENT |
      TPMA_OBJECT_SENSITIVEDATAORIGIN |
      TPMA_OBJECT_USERWITHAUTH |
      TPMA_OBJECT_NODA;
  value.publicArea.parameters.eccDetail.symmetric.algorithm = TPM2_ALG_AES;
  value.publicArea.parameters.eccDetail.symmetric.keyBits.aes = 128;
  value.publicArea.parameters.eccDetail.symmetric.mode.aes = TPM2_ALG_CFB;
  value.publicArea.parameters.eccDetail.scheme.scheme = TPM2_ALG_NULL;
  value.publicArea.parameters.eccDetail.curveID = TPM2_ECC_NIST_P256;
  value.publicArea.parameters.eccDetail.kdf.scheme = TPM2_ALG_NULL;
  return value;
}

TPM2B_PUBLIC SigningTemplate() {
  TPM2B_PUBLIC value{};
  value.publicArea.type = TPM2_ALG_ECC;
  value.publicArea.nameAlg = TPM2_ALG_SHA256;
  value.publicArea.objectAttributes =
      TPMA_OBJECT_SIGN_ENCRYPT |
      TPMA_OBJECT_FIXEDTPM |
      TPMA_OBJECT_FIXEDPARENT |
      TPMA_OBJECT_SENSITIVEDATAORIGIN |
      TPMA_OBJECT_USERWITHAUTH |
      TPMA_OBJECT_NODA;
  value.publicArea.parameters.eccDetail.symmetric.algorithm = TPM2_ALG_NULL;
  value.publicArea.parameters.eccDetail.scheme.scheme = TPM2_ALG_ECDSA;
  value.publicArea.parameters.eccDetail.scheme.details.ecdsa.hashAlg =
      TPM2_ALG_SHA256;
  value.publicArea.parameters.eccDetail.curveID = TPM2_ECC_NIST_P256;
  value.publicArea.parameters.eccDetail.kdf.scheme = TPM2_ALG_NULL;
  return value;
}

TransientHandle CreateParent(ESYS_CONTEXT* context) {
  TPM2B_SENSITIVE_CREATE sensitive{};
  const TPM2B_PUBLIC public_template = ParentTemplate();
  TPM2B_DATA outside{};
  TPML_PCR_SELECTION pcrs{};
  TransientHandle parent(context);
  EsysValue<TPM2B_PUBLIC> public_value;
  EsysValue<TPM2B_CREATION_DATA> creation_data;
  EsysValue<TPM2B_DIGEST> creation_hash;
  EsysValue<TPMT_TK_CREATION> creation_ticket;
  const TSS2_RC status = Esys_CreatePrimary(
      context, ESYS_TR_RH_OWNER,
      ESYS_TR_PASSWORD, ESYS_TR_NONE, ESYS_TR_NONE,
      &sensitive, &public_template, &outside, &pcrs,
      parent.out(), public_value.out(), creation_data.out(),
      creation_hash.out(), creation_ticket.out());
  if (status != TSS2_RC_SUCCESS) {
    ThrowTss("create the Linux TPM storage parent", status);
  }
  return parent;
}

std::vector<std::uint8_t> Coordinate(const TPM2B_ECC_PARAMETER& value) {
  if (value.size == 0 || value.size > 32) {
    throw std::runtime_error("Linux TPM returned an invalid P-256 coordinate.");
  }
  std::vector<std::uint8_t> result(32, 0);
  std::memcpy(result.data() + (32 - value.size), value.buffer, value.size);
  return result;
}

void WriteBlob(const std::string& key_id, const KeyBlobs& blobs) {
  std::vector<std::uint8_t> encoded(
      sizeof(TPM2B_PRIVATE) + sizeof(TPM2B_PUBLIC));
  std::size_t offset = 0;
  TSS2_RC status = Tss2_MU_TPM2B_PRIVATE_Marshal(
      &blobs.private_blob, encoded.data(), encoded.size(), &offset);
  if (status == TSS2_RC_SUCCESS) {
    status = Tss2_MU_TPM2B_PUBLIC_Marshal(
        &blobs.public_blob, encoded.data(), encoded.size(), &offset);
  }
  if (status != TSS2_RC_SUCCESS) ThrowTss("encode the sealed TPM key", status);
  encoded.resize(offset);

  const auto path = BlobPath(key_id);
  const int descriptor = open(
      path.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
  if (descriptor < 0) {
    throw std::runtime_error("Could not create the sealed Linux TPM key file.");
  }
  std::size_t written = 0;
  while (written < encoded.size()) {
    const ssize_t count = write(
        descriptor, encoded.data() + written, encoded.size() - written);
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) {
      const int write_error = errno;
      close(descriptor);
      std::filesystem::remove(path);
      throw std::runtime_error(
          "Could not persist the sealed Linux TPM key: " +
          std::string(std::strerror(write_error)));
    }
    written += static_cast<std::size_t>(count);
  }
  const int sync_status = fsync(descriptor);
  const int close_status = close(descriptor);
  if (sync_status != 0 || close_status != 0) {
    std::filesystem::remove(path);
    throw std::runtime_error("Could not finalize the sealed Linux TPM key.");
  }
}

KeyBlobs ReadBlob(const std::string& key_id) {
  const auto path = BlobPath(key_id);
  const int descriptor = open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
  if (descriptor < 0) {
    throw std::runtime_error("The sealed Linux TPM key was not found.");
  }
  struct stat metadata {};
  if (fstat(descriptor, &metadata) != 0 || !S_ISREG(metadata.st_mode) ||
      metadata.st_size <= 0 || metadata.st_size > 16384) {
    close(descriptor);
    throw std::runtime_error("The sealed Linux TPM key file is invalid.");
  }
  std::vector<std::uint8_t> encoded(static_cast<std::size_t>(metadata.st_size));
  std::size_t read_count = 0;
  while (read_count < encoded.size()) {
    const ssize_t count = read(
        descriptor, encoded.data() + read_count, encoded.size() - read_count);
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) {
      close(descriptor);
      throw std::runtime_error("Could not read the sealed Linux TPM key.");
    }
    read_count += static_cast<std::size_t>(count);
  }
  close(descriptor);

  KeyBlobs result;
  std::size_t offset = 0;
  TSS2_RC status = Tss2_MU_TPM2B_PRIVATE_Unmarshal(
      encoded.data(), encoded.size(), &offset, &result.private_blob);
  if (status == TSS2_RC_SUCCESS) {
    status = Tss2_MU_TPM2B_PUBLIC_Unmarshal(
        encoded.data(), encoded.size(), &offset, &result.public_blob);
  }
  if (status != TSS2_RC_SUCCESS || offset != encoded.size()) {
    throw std::runtime_error("The sealed Linux TPM key could not be decoded.");
  }
  return result;
}

std::array<std::uint8_t, 32> Sha256(const std::string& value) {
  std::array<std::uint8_t, 32> digest{};
  unsigned int size = 0;
  if (EVP_Digest(
          value.data(), value.size(), digest.data(), &size,
          EVP_sha256(), nullptr) != 1 ||
      size != digest.size()) {
    throw std::runtime_error("Could not hash the Linux TPM challenge.");
  }
  return digest;
}

}  // namespace

Capability Probe() {
  try {
    EsysContext context;
    EsysValue<TPM2B_DIGEST> random;
    const TSS2_RC status = Esys_GetRandom(
        context.get(),
        ESYS_TR_NONE, ESYS_TR_NONE, ESYS_TR_NONE,
        1, random.out());
    if (status != TSS2_RC_SUCCESS) {
      return {false, false, "reduced", "linux_tpm", Tss2_RC_Decode(status)};
    }
    return {true, true, "hardware_bound", "linux_tpm", kDetail};
  } catch (const std::exception& error) {
    return {
        false,
        false,
        "reduced",
        "linux_tpm",
        TpmTransportPresent() ? error.what() : kMissingDevice,
    };
  }
}

CreatedKey CreateKey(const std::string& scope, const std::string& label) {
  ValidateScope(scope);
  if (label.empty() || label.size() > 160) {
    throw std::runtime_error("Platform key label must contain 1-160 characters.");
  }
  EsysContext context;
  auto parent = CreateParent(context.get());
  TPM2B_SENSITIVE_CREATE sensitive{};
  const TPM2B_PUBLIC public_template = SigningTemplate();
  TPM2B_DATA outside{};
  TPML_PCR_SELECTION pcrs{};
  EsysValue<TPM2B_PRIVATE> private_blob;
  EsysValue<TPM2B_PUBLIC> public_blob;
  EsysValue<TPM2B_CREATION_DATA> creation_data;
  EsysValue<TPM2B_DIGEST> creation_hash;
  EsysValue<TPMT_TK_CREATION> creation_ticket;
  const TSS2_RC status = Esys_Create(
      context.get(), parent.get(),
      ESYS_TR_PASSWORD, ESYS_TR_NONE, ESYS_TR_NONE,
      &sensitive, &public_template, &outside, &pcrs,
      private_blob.out(), public_blob.out(), creation_data.out(),
      creation_hash.out(), creation_ticket.out());
  if (status != TSS2_RC_SUCCESS) ThrowTss("create the Linux TPM key", status);
  if (!private_blob.get() || !public_blob.get()) {
    throw std::runtime_error("Linux TPM did not return the sealed key blobs.");
  }
  const auto& area = public_blob.get()->publicArea;
  if (area.type != TPM2_ALG_ECC ||
      area.parameters.eccDetail.curveID != TPM2_ECC_NIST_P256) {
    throw std::runtime_error("Linux TPM returned an unexpected public-key format.");
  }
  const std::string key_id = NewKeyId(scope);
  WriteBlob(key_id, {*private_blob.get(), *public_blob.get()});
  return {
      key_id,
      scope,
      label,
      Coordinate(area.unique.ecc.x),
      Coordinate(area.unique.ecc.y),
      "linux_tpm",
      kDetail,
  };
}

CreatedSignature Sign(
    const std::string& key_id,
    const std::string& challenge) {
  if (challenge.empty() || challenge.size() > 16384) {
    throw std::runtime_error("Invalid platform signing challenge.");
  }
  const KeyBlobs blobs = ReadBlob(key_id);
  EsysContext context;
  auto parent = CreateParent(context.get());
  TransientHandle key(context.get());
  TSS2_RC status = Esys_Load(
      context.get(), parent.get(),
      ESYS_TR_PASSWORD, ESYS_TR_NONE, ESYS_TR_NONE,
      &blobs.private_blob, &blobs.public_blob, key.out());
  if (status != TSS2_RC_SUCCESS) ThrowTss("load the sealed Linux TPM key", status);

  const auto hash = Sha256(challenge);
  TPM2B_DIGEST digest{};
  digest.size = static_cast<UINT16>(hash.size());
  std::memcpy(digest.buffer, hash.data(), hash.size());
  TPMT_SIG_SCHEME scheme{};
  scheme.scheme = TPM2_ALG_ECDSA;
  scheme.details.ecdsa.hashAlg = TPM2_ALG_SHA256;
  TPMT_TK_HASHCHECK validation{};
  validation.tag = TPM2_ST_HASHCHECK;
  validation.hierarchy = TPM2_RH_NULL;
  EsysValue<TPMT_SIGNATURE> signature;
  status = Esys_Sign(
      context.get(), key.get(),
      ESYS_TR_PASSWORD, ESYS_TR_NONE, ESYS_TR_NONE,
      &digest, &scheme, &validation, signature.out());
  if (status != TSS2_RC_SUCCESS) ThrowTss("sign with the Linux TPM key", status);
  if (!signature.get() || signature.get()->sigAlg != TPM2_ALG_ECDSA) {
    throw std::runtime_error("Linux TPM returned an invalid P-256 signature.");
  }
  const auto& ecdsa = signature.get()->signature.ecdsa;
  auto r = Coordinate(ecdsa.signatureR);
  const auto s = Coordinate(ecdsa.signatureS);
  r.insert(r.end(), s.begin(), s.end());
  return {r, false};
}

void DeleteKey(const std::string& key_id) {
  std::error_code error;
  const bool removed = std::filesystem::remove(BlobPath(key_id), error);
  if (error && !removed) {
    throw std::runtime_error("Could not delete the sealed Linux TPM key.");
  }
}

}  // namespace faultline
