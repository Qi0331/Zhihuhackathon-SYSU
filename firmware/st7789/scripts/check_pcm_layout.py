"""Reject mixed ST7789 PCM objects before flashing (ESP-IDF, DWARF enabled)."""
import argparse
import os
from pathlib import Path
import re
import subprocess


def layout(path, readelf):
    dump = subprocess.check_output([readelf, "-wi", str(path)], env={**os.environ, "LC_ALL": "C"})
    text = dump.decode("utf-8", errors="replace")
    # ESP32-S3 GCC describes the global class at depth 1 and its fields at 2.
    for entry in re.split(r"(?m)^ *<1><", text):
        header, *members = re.split(r"(?m)^ *<2><", entry)
        if "DW_TAG_class_type" not in header or not re.search(r"DW_AT_name .*: RealtimePcmSink\s*$", header, re.M):
            continue
        size = re.search(r"DW_AT_byte_size\s*:\s*(\d+)", header)
        for member in members:
            if "DW_TAG_member" not in member or not re.search(r"DW_AT_name .*: callback_\s*$", member, re.M):
                continue
            offset = re.search(r"DW_AT_data_member_location\s*:\s*(\d+)", member)
            if size and offset:
                return int(size[1]), int(offset[1])
    raise SystemExit(f"Missing PCM layout in {path}. Check debug info and the MOSS build configuration.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="e.g. build/esp-idf/main")
    parser.add_argument("--readelf", default="xtensa-esp32s3-elf-readelf")
    args = parser.parse_args()
    layouts = set()
    for name in ("application", "box_audio_codec", "moss_protocol", "realtime_pcm_sink"):
        paths = list(args.directory.rglob(name + ".cc.obj"))
        if len(paths) != 1:
            raise SystemExit(f"Expected a single {name}.cc.obj under {args.directory}")
        size, offset = layout(paths[0], args.readelf)
        print(f"{name}  sizeof={size}  callback_offset={offset}")
        layouts.add((size, offset))
    if len(layouts) != 1:
        raise SystemExit("Inconsistent PCM layouts. Rebuild in a fresh directory before flashing.")


if __name__ == "__main__":
    main()
