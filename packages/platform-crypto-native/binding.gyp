{
  "targets": [
    {
      "target_name": "faultline_platform_crypto",
      "sources": [
        "src/addon.cc",
        "src/encoding.cc",
        "src/unsupported-provider.cc"
      ],
      "conditions": [
        [
          "OS=='win'",
          {
            "sources!": ["src/unsupported-provider.cc"],
            "sources": ["src/windows-provider.cc"],
            "libraries": ["-lncrypt.lib", "-lbcrypt.lib"]
          }
        ],
        [
          "OS=='linux'",
          {
            "sources!": ["src/unsupported-provider.cc"],
            "sources": ["src/linux-storage.cc", "src/linux-provider.cc"],
            "libraries": [
              "-ltss2-esys",
              "-ltss2-sys",
              "-ltss2-tctildr",
              "-Wl,--no-as-needed",
              "-ltss2-tcti-device",
              "-Wl,--as-needed",
              "-ltss2-mu",
              "-ltss2-rc",
              "-lcrypto"
            ],
            "ldflags": ["-Wl,--disable-new-dtags,-rpath,'$$ORIGIN'"]
          }
        ],
        [
          "OS=='mac'",
          {
            "sources!": ["src/unsupported-provider.cc"],
            "sources": ["src/macos-provider.mm"],
            "variables": { "swift_target_arch": "<(target_arch)" },
            "conditions": [["target_arch=='x64'", { "variables": { "swift_target_arch": "x86_64" } }]],
            "actions": [{
              "action_name": "compile_secure_enclave_bridge",
              "inputs": ["src/macos-enclave.swift"],
              "outputs": ["<(INTERMEDIATE_DIR)/macos-enclave.o"],
              "action": ["xcrun", "swiftc", "-parse-as-library", "-O", "-target", "<(swift_target_arch)-apple-macosx12.0", "-emit-object", "src/macos-enclave.swift", "-o", "<(INTERMEDIATE_DIR)/macos-enclave.o"]
            }],
            "libraries": [
              "<(INTERMEDIATE_DIR)/macos-enclave.o",
              "-L<!(xcrun --show-sdk-path)/usr/lib/swift",
              "-lswiftCore",
              "-framework Foundation",
              "-framework CryptoKit",
              "-framework LocalAuthentication",
              "-framework Security",
              "-framework CoreFoundation"
            ],
            "xcode_settings": {
              "CLANG_CXX_LANGUAGE_STANDARD": "c++20",
              "GCC_ENABLE_CPP_EXCEPTIONS": "YES",
              "MACOSX_DEPLOYMENT_TARGET": "12.0"
            }
          }
        ]
      ],
      "cflags!": ["-fno-exceptions"],
      "cflags_cc!": ["-fno-exceptions"],
      "cflags_cc": ["-std=c++20", "-fexceptions"],
      "msvs_settings": {
        "VCCLCompilerTool": {
          "AdditionalOptions": ["/std:c++20"],
          "ExceptionHandling": 1
        }
      }
    }
  ]
}
