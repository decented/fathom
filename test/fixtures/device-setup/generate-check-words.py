"""Reproduce public device-check fixtures without the TypeScript implementation or its hash/curve libraries.

Run from any directory: python3 test/fixtures/device-setup/generate-check-words.py
Only hashlib, integer secp256k1 arithmetic and bit-string slicing compute the oracle.
The installed, pinned English vocabulary is data; its independently pinned hash must match.
"""
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SOURCE = ROOT / 'node_modules/@scure/bip39/wordlists/english.js'
WORDS = SOURCE.read_text().split('`')[1].splitlines()
WORDLIST_HASH = hashlib.sha256(('\n'.join(WORDS) + '\n').encode()).hexdigest()
assert len(WORDS) == 2048 and len(set(WORDS)) == 2048
assert WORDLIST_HASH == '2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda'
assert json.loads((SOURCE.parents[1] / 'package.json').read_text())['version'] == '2.0.1'

PRIME = 2**256 - 2**32 - 977
GENERATOR = (
    int('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 16),
    int('483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8', 16),
)


def add(a, b):
    if a is None:
        return b
    if b is None:
        return a
    x, y = a
    u, v = b
    if x == u and (y + v) % PRIME == 0:
        return None
    slope = ((3 * x * x) * pow(2 * y, -1, PRIME) if a == b else (v - y) * pow(u - x, -1, PRIME)) % PRIME
    result_x = (slope * slope - x - u) % PRIME
    return result_x, (slope * (x - result_x) - y) % PRIME


points = [GENERATOR, add(GENERATOR, GENERATOR), add(add(GENERATOR, GENERATOR), GENERATOR)]
vectors = []
for code, point in [('00' * 16, 0), ('00' * 16, 1), ('ff' * 16, 0), ('000102030405060708090a0b0c0d0e0f', 2)]:
    device = f'{points[point][0]:064x}'
    digest = hashlib.sha256(b'fathom:device-check:v1:' + bytes.fromhex(code) + bytes.fromhex(device)).digest()
    bits = ''.join(f'{byte:08b}' for byte in digest)
    indices = [int(bits[offset:offset + 11], 2) for offset in range(0, 44, 11)]
    vectors.append(dict(code=code, device=device, sha256=digest.hex(), indices=indices, words=[WORDS[i] for i in indices]))

result = dict(oracle='Python hashlib SHA256 + independent integer secp256k1 affine doubling/addition + bit-string slicing',
              wordlist='@scure/bip39 2.0.1 English', wordlistSha256=WORDLIST_HASH, vectors=vectors)
Path(__file__).with_name('check-words.json').write_text(json.dumps(result, indent=2) + '\n')
