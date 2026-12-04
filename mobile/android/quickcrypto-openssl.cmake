# Build the same upstream OpenSSL used on iOS with the NDK and Android API
# selected by AGP. QuickCrypto localizes these static libraries' symbols.
include(ExternalProject)
find_program(OPENSSL_PERL perl REQUIRED)
find_program(OPENSSL_MAKE NAMES gmake make REQUIRED)
get_filename_component(ndk_bin "${CMAKE_C_COMPILER}" DIRECTORY)
set(openssl_targets_armeabi-v7a android-arm)
set(openssl_targets_arm64-v8a android-arm64)
set(openssl_targets_x86 android-x86)
set(openssl_targets_x86_64 android-x86_64)
set(openssl_target "${openssl_targets_${ANDROID_ABI}}")
if(NOT openssl_target)
  message(FATAL_ERROR "Unsupported QuickCrypto OpenSSL ABI: ${ANDROID_ABI}")
endif()

if(NOT ANDROID_PLATFORM MATCHES "^android-([0-9]+)$")
  message(FATAL_ERROR "Expected an Android API level, got ${ANDROID_PLATFORM}")
endif()
set(openssl_android_api "${CMAKE_MATCH_1}")

set(openssl_prefix "${CMAKE_CURRENT_BINARY_DIR}/fathom-openssl-3.6.5")
set(openssl_install "${openssl_prefix}/install")
file(MAKE_DIRECTORY "${openssl_install}/include")
ExternalProject_Add(fathom_openssl
  PREFIX "${openssl_prefix}"
  INSTALL_DIR "${openssl_install}"
  URL "https://github.com/openssl/openssl/releases/download/openssl-3.6.5/openssl-3.6.5.tar.gz"
  URL_HASH SHA256=a2157c2830efdec3788939b00c9b0638306d3f0bbb76dc4832ee503bb397df98
  TLS_VERIFY TRUE
  DOWNLOAD_NO_PROGRESS TRUE
  CONFIGURE_COMMAND "${CMAKE_COMMAND}" -E env "ANDROID_NDK_ROOT=${CMAKE_ANDROID_NDK}" "PATH=${ndk_bin}:$ENV{PATH}"
    "${OPENSSL_PERL}" <SOURCE_DIR>/Configure "${openssl_target}" "-D__ANDROID_API__=${openssl_android_api}"
    no-shared no-tests no-apps -fPIC --prefix=<INSTALL_DIR> --libdir=lib
  BUILD_COMMAND "${CMAKE_COMMAND}" -E env "PATH=${ndk_bin}:$ENV{PATH}" "${OPENSSL_MAKE}" -j4 build_libs
  INSTALL_COMMAND "${CMAKE_COMMAND}" -E env "PATH=${ndk_bin}:$ENV{PATH}" "${OPENSSL_MAKE}" install_dev
  BUILD_BYPRODUCTS "${openssl_install}/lib/libssl.a" "${openssl_install}/lib/libcrypto.a"
)
foreach(component IN ITEMS ssl crypto)
  add_library(opensslstatic::${component} STATIC IMPORTED)
  set_target_properties(opensslstatic::${component} PROPERTIES
    IMPORTED_LOCATION "${openssl_install}/lib/lib${component}.a"
    INTERFACE_INCLUDE_DIRECTORIES "${openssl_install}/include")
endforeach()
add_dependencies(${PACKAGE_NAME} fathom_openssl)
