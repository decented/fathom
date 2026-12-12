"""Independent standard-library oracle; --record explicitly replaces golden data."""

import argparse
import hashlib
import json
from pathlib import Path


def varint(value: int) -> bytes:
    digits = [value % 128]
    value //= 128
    while value:
        digits.append(128 + value % 128)
        value //= 128
    return bytes(reversed(digits))


def vectors() -> dict:
    integers = [0, 1, 127, 128, 16383, 16384, 2**31, 2**32, 2**32 + 1, 2**53 - 1, 2**64 - 1]
    sets = [
        [], ["00" * 32], ["ff" * 32],
        ["ff" * 32, "01" + "00" * 31],
        ["01" + "00" * 31, "02" + "00" * 31],
        ["ab" * 32, "cd" * 32, "ef" * 32],
    ]
    fingerprints = []
    for ids in sets:
        total = sum(int.from_bytes(bytes.fromhex(item), "little") for item in ids) % 2**256
        digest = hashlib.sha256(total.to_bytes(32, "little") + varint(len(ids))).hexdigest()[:32]
        fingerprints.append({"ids": ids, "fingerprint": digest})
    return {
        "provenance": "Independent Python3 int.from_bytes/little modulo2**256 and hashlib.sha256; hand-specified integer inputs; generated2026-10-19. No production imports.",
        "integers": [{"value": str(value), "hex": varint(value).hex()} for value in integers],
        "fingerprints": fingerprints,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--record", action="store_true")
    args = parser.parse_args()
    target = Path(__file__).resolve().parents[1] / "src/lib/core/sync/negentropy/fixtures/primitives.json"
    generated = json.dumps(vectors(), indent=2) + "\n"
    if args.record:
        target.write_text(generated)
        print("Explicitly regenerated independent primitive vectors; review changes.")
    elif target.read_text() != generated:
        raise SystemExit("Primitive vectors differ; review before explicit --record.")
    else:
        print("Independent Python primitives reproduce the exact golden vectors.")


if __name__ == "__main__":
    main()
