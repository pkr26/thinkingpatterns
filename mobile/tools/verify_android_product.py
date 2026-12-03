"""Verify the native ELF and ZIP alignment of a built Android APK."""
import argparse
import hashlib
import json
import struct
import zipfile
from pathlib import Path


def require(condition, message):
    if not condition:
        raise ValueError(message)


def check_library(handle, info, page_size):
    header = handle.read(64)
    require(len(header) == 64 and header[:4] == b'\x7fELF', f'{info.filename}: missing ELF header')
    require(header[4] == 2 and header[5] in (1, 2), f'{info.filename}: expected a 64-bit ELF library')
    endian = '<' if header[5] == 1 else '>'
    fields = struct.unpack(endian + 'HHIQQQIHHHHHH', header[16:])
    offset, entry_size, count = fields[4], fields[8], fields[9]
    require(entry_size >= 56 and 0 < count <= 4096, f'{info.filename}: invalid ELF program headers')
    require(offset + entry_size * count <= info.file_size, f'{info.filename}: truncated ELF program headers')
    handle.seek(offset)
    segments = 0
    for _ in range(count):
        entry = handle.read(entry_size)
        require(len(entry) == entry_size, f'{info.filename}: truncated ELF segment')
        kind, _, file_offset, address, _, file_size, _, alignment = struct.unpack(endian + 'IIQQQQQQ', entry[:56])
        if kind != 1:  # PT_LOAD: the operating system maps these segments.
            continue
        require(alignment >= page_size and alignment & (alignment - 1) == 0,
                f'{info.filename}: load segment alignment {alignment} is below {page_size}')
        require(file_offset % page_size == address % page_size,
                f'{info.filename}: load segment offsets cannot be mapped on {page_size}-byte pages')
        require(file_size == 0 or file_offset + file_size <= info.file_size, f'{info.filename}: load segment exceeds its file')
        segments += 1
    require(segments, f'{info.filename}: no loadable ELF segment')
    return segments


def check_product(apk, page_size=16384, expected_abis=()):
    require(page_size > 0 and page_size & (page_size - 1) == 0, 'Page size must be a positive power of two')
    libraries = []
    with apk.open('rb') as raw, zipfile.ZipFile(raw) as archive:
        entries = [info for info in archive.infolist()
                   if info.filename.startswith(('lib/arm64-v8a/', 'lib/x86_64/')) and info.filename.endswith('.so')]
        require(entries, 'APK lacks the expected 64-bit native application libraries')
        actual_abis = {info.filename.split('/')[1] for info in entries}
        require(set(expected_abis) <= actual_abis, f'Missing requested native ABIs: {set(expected_abis) - actual_abis}')
        for info in entries:
            with archive.open(info) as library:
                segments = check_library(library, info, page_size)
            # Compressed libraries are extracted before loading. Only an
            # uncompressed .so is mapped straight out of the APK's ZIP data.
            if info.compress_type == zipfile.ZIP_STORED:
                raw.seek(info.header_offset)
                header = raw.read(30)
                require(len(header) == 30 and header[:4] == b'PK\x03\x04', f'{info.filename}: invalid ZIP local header')
                name_length, extra_length = struct.unpack('<HH', header[26:30])
                data_offset = info.header_offset + 30 + name_length + extra_length
                require(data_offset % page_size == 0,
                        f'{info.filename}: uncompressed ZIP data is not aligned to {page_size} bytes')
            libraries.append({'name': info.filename, 'loadSegments': segments,
                              'storedInApk': info.compress_type == zipfile.ZIP_STORED})
    digest = hashlib.sha256()
    with apk.open('rb') as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(block)
    return {'apkSha256': digest.hexdigest(), 'pageSize': page_size, 'abis': sorted(actual_abis), 'libraries': libraries}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('apk', type=Path)
    parser.add_argument('--page-size', type=int, default=16384)
    parser.add_argument('--abi', action='append', default=[])
    args = parser.parse_args()
    print(json.dumps(check_product(args.apk, args.page_size, args.abi), sort_keys=True))
