import CryptoKit
import Foundation
import LocalAuthentication

private enum EnclaveError: Error {
    case unavailable, invalidStore, invalidKey, storageFailure
}

private func store(_ root: String) throws -> String {
    guard root.hasPrefix("/"), !root.contains("\0"),
          !root.split(separator: "/").contains("..") else {
        throw EnclaveError.invalidStore
    }
    let path = root + "/secure-enclave-keys"
    try FileManager.default.createDirectory(
        atPath: path, withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700])
    var info = stat()
    guard lstat(path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR,
          info.st_uid == geteuid(), info.st_mode & 0o077 == 0 else {
        throw EnclaveError.invalidStore
    }
    return path
}

private func keyPath(_ root: String, _ handle: String) throws -> String {
    guard handle.range(of: "^faultline-se-(device|developer|intake)-[a-f0-9]{32}$",
                       options: .regularExpression) != nil else {
        throw EnclaveError.invalidKey
    }
    return try store(root) + "/" + handle
}

private func readKey(_ path: String) throws -> Data {
    let fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { throw EnclaveError.storageFailure }
    defer { close(fd) }
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
          info.st_uid == geteuid(), info.st_mode & 0o077 == 0,
          info.st_nlink == 1, info.st_size > 0, info.st_size <= 16384 else {
        throw EnclaveError.invalidStore
    }
    var data = Data(count: Int(info.st_size))
    let count = data.withUnsafeMutableBytes { read(fd, $0.baseAddress!, $0.count) }
    guard count == data.count else { throw EnclaveError.storageFailure }
    return data
}

private func context() -> LAContext {
    let context = LAContext()
    context.interactionNotAllowed = true
    return context
}

private func restore(_ path: String) throws -> SecureEnclave.P256.Signing.PrivateKey {
    try SecureEnclave.P256.Signing.PrivateKey(
        dataRepresentation: readKey(path), authenticationContext: context())
}

private func result(_ failureOutput: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>,
                    _ operation: () throws -> Data) -> UnsafeMutablePointer<CChar>? {
    do {
        return strdup(try operation().base64EncodedString())
    } catch let failure as EnclaveError {
        failureOutput.pointee = strdup("Secure Enclave operation failed: \(failure).")
    } catch {
        // Do not expose CryptoKit input or sealed key material through errors.
        let code = (error as NSError).code
        failureOutput.pointee = strdup("Secure Enclave operation failed with platform code \(code).")
    }
    return nil
}

@_cdecl("FaultlineEnclaveCreate")
public func create(_ root: UnsafePointer<CChar>, _ handle: UnsafePointer<CChar>,
                   _ failure: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>)
    -> UnsafeMutablePointer<CChar>? {
    result(failure) {
        guard SecureEnclave.isAvailable else { throw EnclaveError.unavailable }
        let path = try keyPath(String(cString: root), String(cString: handle))
        var accessError: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage,
            &accessError) else { throw EnclaveError.unavailable }
        let key = try SecureEnclave.P256.Signing.PrivateKey(
            accessControl: access, authenticationContext: context())
        let sealed = key.dataRepresentation
        let fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw EnclaveError.storageFailure }
        var saved = false
        defer { close(fd); if !saved { unlink(path) } }
        let written = sealed.withUnsafeBytes { write(fd, $0.baseAddress!, $0.count) }
        guard written == sealed.count, fsync(fd) == 0 else {
            throw EnclaveError.storageFailure
        }
        let restored = try restore(path)
        let challenge = Data("faultline-secure-enclave-create".utf8)
        let signature = try restored.signature(for: challenge)
        guard key.publicKey.isValidSignature(signature, for: challenge) else {
            throw EnclaveError.invalidKey
        }
        saved = true
        return key.publicKey.x963Representation
    }
}

@_cdecl("FaultlineEnclaveSign")
public func sign(_ root: UnsafePointer<CChar>, _ handle: UnsafePointer<CChar>,
                 _ message: UnsafePointer<UInt8>, _ count: Int,
                 _ failure: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>)
    -> UnsafeMutablePointer<CChar>? {
    result(failure) {
        let path = try keyPath(String(cString: root), String(cString: handle))
        return try restore(path).signature(for: Data(bytes: message, count: count)).derRepresentation
    }
}

@_cdecl("FaultlineEnclaveDelete")
public func delete(_ root: UnsafePointer<CChar>, _ handle: UnsafePointer<CChar>,
                   _ failure: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>)
    -> UnsafeMutablePointer<CChar>? {
    result(failure) {
        let path = try keyPath(String(cString: root), String(cString: handle))
        guard unlink(path) == 0 || errno == ENOENT else { throw EnclaveError.storageFailure }
        return Data()
    }
}
