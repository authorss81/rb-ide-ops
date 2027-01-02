#!/usr/bin/env python3
"""Generate deterministic adversarial fixtures for rb-lsp-diag tests.

The fixture is produced by an independent Python reference model of the
documented policies:

  * RFC 3986 decode-once file path validation (raw path bytes, percent
    escapes, strict UTF-8 scalar decoding, Windows device/trailing aliases,
    and dot-segment traversal).
  * Deterministic maximal-subpart malformed UTF-8 byte sanitization (drop
    malformed lead/continuation bytes, preserve following ASCII bytes).

The Redblue tests compare the module against this external oracle. The
reference deliberately does not import or execute Redblue code.
"""
from __future__ import annotations

import json
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / "tests" / "fixtures" / "rb_lsp_diag_adversarial_corpus.json"

MAX_URI_LENGTH = 8192

RAW_FORBIDDEN = {
    32,
    34,
    35,
    60,
    62,
    63,
    92,
    94,
    96,
    123,
    124,
    125,
}
PERCENT_ASCII_FORBIDDEN = {
    34,
    47,
    58,
    60,
    62,
    63,
    92,
    94,
    96,
    123,
    124,
    125,
}
DEVICE_NAMES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    "CLOCK$",
    "CONIN$",
    "CONOUT$",
    *{f"COM{i}" for i in range(1, 10)},
    *{f"LPT{i}" for i in range(1, 10)},
}
ALIAS_CODEPOINTS = {
    8228,
    8229,
    8230,
    8260,
    8725,
    12290,
    65377,
    65378,
    65379,
    65294,
    65295,
    65340,
    65306,
    65072,
}


def is_ascii_letter(ch: str) -> bool:
    return len(ch) == 1 and ("A" <= ch <= "Z" or "a" <= ch <= "z")


def raw_byte_forbidden(b: int) -> bool:
    return (
        b < 32
        or b == 127
        or b >= 128
        or b in RAW_FORBIDDEN
    )


def allowed_ascii(b: int) -> bool:
    return 32 <= b <= 126 and b not in PERCENT_ASCII_FORBIDDEN


def forbidden_sanitizer_cp(cp: int) -> bool:
    if cp < 0 or cp > 1114111:
        return True
    if cp < 32 or 127 <= cp <= 159:
        return True
    if 55296 <= cp <= 57343:
        return True
    if 64976 <= cp <= 65007:
        return True
    if cp % 65536 in (65534, 65535):
        return True
    if cp in (8232, 8233, 173):
        return True
    if 1536 <= cp <= 1541 or cp in (1564, 1757, 1807, 2220, 2274):
        return True
    if 2192 <= cp <= 2193:
        return True
    if 6155 <= cp <= 6159:
        return True
    if 8203 <= cp <= 8207 or 8234 <= cp <= 8238 or 8288 <= cp <= 8303:
        return True
    if cp == 65279 or 65520 <= cp <= 65531 or cp == 65532:
        return True
    if cp in (69821, 69837) or 78896 <= cp <= 78933:
        return True
    if 113824 <= cp <= 113827 or 119155 <= cp <= 119162:
        return True
    if 917504 <= cp <= 917631:
        return True
    if cp == 847 or 65024 <= cp <= 65039 or 917760 <= cp <= 917999:
        return True
    return False


def nfkc_unsafe(cp: int) -> bool:
    if 55296 <= cp <= 57343:
        return True
    ch = chr(cp)
    if unicodedata.category(ch) == "Cn":
        return True
    return unicodedata.normalize("NFKC", ch) != ch


def forbidden_uri_decoded_cp(cp: int) -> bool:
    if cp < 0 or cp > 1114111:
        return True
    if forbidden_sanitizer_cp(cp):
        return True
    if cp in ALIAS_CODEPOINTS:
        return True
    if 65040 <= cp <= 65135:
        return True
    if nfkc_unsafe(cp):
        return True
    if cp in (160, 5760, 8239, 8232, 8233, 8287, 12288):
        return True
    if 8192 <= cp <= 8202:
        return True
    return False


def ref_sanitize_bytes(values: list[int], limit: int, cap: int) -> list[int]:
    out: list[int] = []
    n = min(len(values), limit, cap)
    i = 0
    while i < n:
        b = values[i]
        if b < 32 or b == 127:
            i += 1
            continue
        if b < 128:
            out.append(b)
            i += 1
            continue
        if 194 <= b <= 223:
            expected = 2
        elif 224 <= b <= 239:
            expected = 3
        elif 240 <= b <= 244:
            expected = 4
        else:
            i += 1
            continue
        seq = values[i : i + expected]
        valid = len(seq) == expected
        cp = -1
        if valid:
            try:
                decoded = bytes(seq).decode("utf-8", errors="strict")
                valid = len(decoded) == 1
                if valid:
                    cp = ord(decoded)
            except UnicodeDecodeError:
                valid = False
        if valid and not forbidden_sanitizer_cp(cp):
            out.extend(seq)
            i += expected
        else:
            # Maximal-subpart policy: discard only the malformed lead byte;
            # following continuation bytes are examined and discarded in turn
            # while ASCII bytes are always preserved.
            i += 1
    return out


def _hex_byte(text: str, index: int) -> int | None:
    if index + 2 >= len(text) or text[index] != "%":
        return None
    h = text[index + 1 : index + 3]
    if len(h) != 2 or any(c not in "0123456789abcdefABCDEF" for c in h):
        return None
    return int(h, 16)


def ref_decode_segment(segment: str) -> str | None:
    raw = bytearray()
    i = 0
    while i < len(segment):
        ch = segment[i]
        if ch == "%":
            b = _hex_byte(segment, i)
            if b is None:
                return None
            raw.append(b)
            i += 3
        else:
            b = ord(ch)
            if b >= 128:
                return None
            raw.append(b)
            i += 1
    try:
        return raw.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        return None


def ref_decoded_segment_forbidden(decoded: str) -> bool:
    raw = decoded.encode("utf-8")
    i = 0
    while i < len(raw):
        b = raw[i]
        if b < 128:
            if not allowed_ascii(b):
                return True
            if b == 37:
                if i + 2 < len(raw):
                    h1 = chr(raw[i + 1])
                    h2 = chr(raw[i + 2])
                    if h1 in "0123456789abcdefABCDEF" and h2 in "0123456789abcdefABCDEF":
                        return True
            i += 1
            continue
        if 194 <= b <= 223:
            expected = 2
        elif 224 <= b <= 239:
            expected = 3
        elif 240 <= b <= 244:
            expected = 4
        else:
            return True
        seq = raw[i : i + expected]
        if len(seq) != expected:
            return True
        try:
            ch = bytes(seq).decode("utf-8", errors="strict")
        except UnicodeDecodeError:
            return True
        if len(ch) != 1 or forbidden_uri_decoded_cp(ord(ch)):
            return True
        i += expected
    return False


def ref_windows_device_segment(segment: str) -> bool:
    candidate = segment
    if "%" in segment:
        decoded = ref_decode_segment(segment)
        if decoded is None or decoded == "":
            return True
        candidate = decoded
    base = candidate.upper().split(".", 1)[0]
    while base and base[-1] in (" ", "."):
        base = base[:-1]
    return base in DEVICE_NAMES


def _is_raw_drive_segment(segment: str) -> bool:
    return len(segment) == 2 and segment[1] == ":" and is_ascii_letter(segment[0])


def _is_encoded_drive_segment(segment: str) -> bool:
    if len(segment) != 4 or segment[1] != "%" or not is_ascii_letter(segment[0]):
        return False
    b = _hex_byte(segment, 1)
    return b == 58


def _validate_percent_scalar(path: str, index: int) -> int | None:
    b = _hex_byte(path, index)
    if b is None:
        return None
    if b < 128:
        if not allowed_ascii(b):
            return None
        return index + 3
    if 194 <= b <= 223:
        expected = 2
    elif 224 <= b <= 239:
        expected = 3
    elif 240 <= b <= 244:
        expected = 4
    else:
        return None
    seq = [b]
    j = index + 3
    for _ in range(1, expected):
        nb = _hex_byte(path, j)
        if nb is None:
            return None
        seq.append(nb)
        j += 3
    try:
        ch = bytes(seq).decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        return None
    if len(ch) != 1 or forbidden_uri_decoded_cp(ord(ch)):
        return None
    return j


def ref_path_forbidden_percent(path: str) -> bool:
    if not isinstance(path, str) or path == "" or len(path) > MAX_URI_LENGTH:
        return True
    try:
        raw = path.encode("ascii")
    except UnicodeEncodeError:
        return True
    if len(raw) > MAX_URI_LENGTH:
        return True
    raw_colon_ok = -1
    if len(raw) >= 3 and raw[0] == 47 and (65 <= raw[1] <= 90 or 97 <= raw[1] <= 122) and raw[2] == 58:
        if len(raw) == 3 or raw[3] == 47:
            raw_colon_ok = 2
    for idx, b in enumerate(raw):
        if raw_byte_forbidden(b):
            return True
        if b == 58 and idx != raw_colon_ok:
            return True
    i = 0
    n = len(raw)
    if n >= 5 and raw[0] == 47 and (65 <= raw[1] <= 90 or 97 <= raw[1] <= 122):
        b = _hex_byte(path, 2)
        if b == 58 and (n == 5 or raw[5] == 47):
            i = 5
    while i < n:
        if path[i] == "%":
            nxt = _validate_percent_scalar(path, i)
            if nxt is None:
                return True
            i = nxt
        else:
            i += 1
    seen_nonempty = False
    for segment in path.split("/"):
        if len(segment) == 0:
            continue
        is_drive = _is_raw_drive_segment(segment) or _is_encoded_drive_segment(segment)
        if is_drive:
            if seen_nonempty:
                return True
            seen_nonempty = True
            continue
        seen_nonempty = True
        if "%" in segment:
            decoded = ref_decode_segment(segment)
            if decoded is None or decoded == "":
                return True
        else:
            decoded = segment
        if decoded in (".", ".."):
            return True
        if ref_decoded_segment_forbidden(decoded):
            return True
        if "%" not in decoded and ref_windows_device_segment(decoded):
            return True
        if decoded[-1] in (".", " "):
            return True
    return False


def ref_path_traversal(path: str) -> bool:
    if not isinstance(path, str) or path == "" or not path.startswith("/"):
        return True
    if len(path) > MAX_URI_LENGTH or "//" in path:
        return True
    try:
        raw = path.encode("ascii")
    except UnicodeEncodeError:
        return True
    if len(raw) > MAX_URI_LENGTH:
        return True
    for b in raw:
        if raw_byte_forbidden(b):
            return True
    if ref_path_forbidden_percent(path):
        return True
    seen_nonempty = False
    for segment in path.split("/"):
        if segment in (".", ".."):
            return True
        if len(segment) == 0:
            continue
        trim = segment
        while len(trim) >= 3 and trim[-3:] == "%20":
            trim = trim[:-3]
        if len(trim) != len(segment):
            return True
        if segment[-1] == ".":
            return True
        decoded = ref_decode_segment(segment)
        if decoded is None:
            return True
        if decoded in (".", ".."):
            return True
        if _is_raw_drive_segment(segment) or _is_encoded_drive_segment(segment):
            if seen_nonempty:
                return True
            seen_nonempty = True
            continue
        if ref_decoded_segment_forbidden(decoded):
            return True
        if ":" in segment:
            return True
        if ref_windows_device_segment(segment):
            return True
        if "%" not in decoded and ref_windows_device_segment(decoded):
            return True
        if "/" in decoded or "\\" in decoded or ":" in decoded:
            return True
        if decoded[-1] in (".", " "):
            return True
        seen_nonempty = True
    return False


def _percent_encode(data: bytes) -> str:
    return "".join(f"%{b:02X}" for b in data)


def build_utf8_cases() -> list[dict]:
    cases: list[dict] = []

    def add(values: list[int], limit: int, cap: int, default_check: bool = False) -> None:
        cases.append(
            {
                "bytes": list(values),
                "limit": limit,
                "cap": cap,
                "kept": ref_sanitize_bytes(values, limit, cap),
                "default_check": default_check,
            }
        )

    for b in range(256):
        add([b], 8, 8, default_check=True)

    valid_and_forbidden_seqs = [
        [0xC3, 0xA9],  # U+00E9 é
        [0xE2, 0x82, 0xAC],  # U+20AC €
        [0xE4, 0xB8, 0xAD],  # U+4E2D 中
        [0xF0, 0x9F, 0x98, 0x80],  # U+1F600 😀
        [0xCC, 0x81],  # U+0301 combining acute
        [0xC2, 0x85],  # U+0085 C1 control (forbidden)
        [0xE2, 0x80, 0xA8],  # U+2028 line separator (forbidden)
        [0xE2, 0x80, 0x8B],  # U+200B zero-width space (forbidden)
        [0xEF, 0xBB, 0xBF],  # U+FEFF BOM (forbidden)
        [0xEF, 0xBF, 0xBE],  # U+FFFE noncharacter (forbidden)
        [0xF4, 0x8F, 0xBF, 0xBF],  # U+10FFFF noncharacter (forbidden)
        [0xED, 0xA0, 0x80],  # surrogate encoding (invalid UTF-8)
        [0xC3, 0x28],  # malformed continuation
        [0xE2, 0x82, 0x28],  # malformed 3-byte continuation
        [0xF0, 0x9F, 0x98, 0x28],  # malformed 4-byte continuation
        [0xC0, 0xAF],  # overlong 2-byte slash
        [0xC1, 0xBF],  # overlong 2-byte
        [0xE0, 0x80, 0xAF],  # overlong 3-byte slash
        [0xE0, 0x9F, 0xBF],  # overlong 3-byte
        [0xF0, 0x80, 0x80, 0xAF],  # overlong 4-byte slash
        [0xF0, 0x8F, 0xBF, 0xBF],  # overlong 4-byte
        [0xF4, 0x90, 0x80, 0x80],  # out of range scalar
        [0xF5, 0x80, 0x80, 0x80],  # invalid lead
        [0xFF],  # invalid lead
        [0x80],  # lone continuation
        [0xBF],  # lone continuation
        [0xC3],  # truncated 2-byte
        [0xE2, 0x82],  # truncated 3-byte
        [0xF0, 0x9F, 0x98],  # truncated 4-byte
    ]
    for seq in valid_and_forbidden_seqs:
        add(seq, 32, 32, default_check=True)
        add([0x41] + seq + [0x28, 0x42, 0x43, 0x29], 64, 64, default_check=True)
        add([0x41] + seq + [0x42], 64, 64, default_check=False)

    malformed_payload = [65, 195, 40, 66, 226, 130, 67, 240, 159, 152, 68, 237, 160, 128, 69]
    add(malformed_payload, 100, 100, default_check=True)
    add([192, 128, 224, 128, 128, 244, 144, 128, 128], 100, 100, default_check=True)

    # Tight logical window/cap boundaries must never emit bytes past the cap
    # or partially decode a multibyte scalar crossing it.
    for limit, cap in [(1, 99), (2, 99), (3, 99), (4, 99), (99, 2), (99, 3), (99, 4), (3, 3)]:
        add([65, 195, 169, 40], limit, cap, default_check=False)
        add([65, 240, 159, 152, 128, 66], limit, cap, default_check=False)
        add([65, 226, 130, 172, 66], limit, cap, default_check=False)

    return cases


def build_uri_cases() -> list[dict]:
    seen: set[str] = set()
    paths: list[str] = []

    def add_path(path: str) -> None:
        if path not in seen:
            seen.add(path)
            paths.append(path)

    # Every single-byte percent escape in an internal filename position.
    for code in range(256):
        add_path(f"/tmp/a%{code:02X}b.rbl")
    # Trailing escape aliases and device-name extensions.
    for code in (0x0, 0x9, 0xA, 0xD, 0x14, 0x17, 0x25, 0x2E, 0x2F, 0x3A, 0x3F, 0x5C, 0x7F, 0x80, 0xC0, 0xC3, 0xE2, 0xF0):
        add_path(f"/tmp/file%{code:02X}")

    malformed_sequences = [
        b"\x80",
        b"\xbf",
        b"\xc0\xaf",
        b"\xc1\xbf",
        b"\xc2",
        b"\xe0\x80\xaf",
        b"\xe0\x9f\xbf",
        b"\xed\xa0\x80",
        b"\xed\xbf\xbf",
        b"\xf0\x80\x80\xaf",
        b"\xf0\x8f\xbf\xbf",
        b"\xf4\x90\x80\x80",
        b"\xf5\x80\x80\x80",
        b"\xff",
        b"\xc3\x28",
        b"\xe2\x82\x28",
        b"\xe2\x28\xa1",
        b"\xf0\x9f\x98\x28",
        b"\xf0\x9f\x28\x8c",
        b"\xc3",
        b"\xe2\x82",
        b"\xf0\x9f\x98",
        "\u00e9".encode(),
        "\u4e2d".encode(),
        "\U0001f600".encode(),
        "\u0301".encode(),
        "\u00a0".encode(),
        "\u2024".encode(),
        "\u2028".encode(),
        "\u200b".encode(),
        "\ufeff".encode(),
        "\ufffe".encode(),
        "\U0010ffff".encode(),
        "\u00e9".encode() + b"/",
    ]
    for seq in malformed_sequences:
        add_path("/tmp/" + _percent_encode(seq) + ".rbl")
        add_path("/tmp/x-" + _percent_encode(seq).lower() + "-y.rbl")

    curated = [
        "",
        "/",
        "tmp/relative.rbl",
        "//tmp/double-slash.rbl",
        "/tmp/ok.rbl",
        "/tmp/a%20b.rbl",
        "/tmp/a%23b.rbl",
        "/tmp/a%25b.rbl",
        "/tmp/a%2520b.rbl",
        "/tmp/a%2525b.rbl",
        "/tmp/a%2Bb.rbl",
        "/tmp/a+b.rbl",
        "/tmp/a%3Fb.rbl",
        "/tmp/a%3Ab.rbl",
        "/tmp/a:b.rbl",
        "/tmp/a%2Fb.rbl",
        "/tmp/a%5Cb.rbl",
        "/tmp/a\\b.rbl",
        "/tmp/a%22b.rbl",
        "/tmp/a%3Cb.rbl",
        "/tmp/a%3Eb.rbl",
        "/tmp/a%7Cb.rbl",
        "/tmp/a%7Bb.rbl",
        "/tmp/a%7Db.rbl",
        "/tmp/a%5Eb.rbl",
        "/tmp/a%60b.rbl",
        "/tmp/a b.rbl",
        "/tmp/a#b.rbl",
        "/tmp/a?b.rbl",
        "/tmp/a\"b.rbl",
        "/tmp/a\tb.rbl",
        "/tmp/a\nb.rbl",
        "/tmp/caf\u00e9.rbl",
        "/tmp/caf%C3%A9.rbl",
        "/tmp/caf%c3%a9.rbl",
        "/tmp/%E4%B8%AD.rbl",
        "/tmp/%F0%9F%98%80.rbl",
        "/tmp/%E2%80%A4.rbl",
        "/tmp/%E2%80%A5.rbl",
        "/tmp/%EF%BC%8E.rbl",
        "/tmp/%E2%88%95.rbl",
        "/tmp/%E2%80%A8.rbl",
        "/tmp/%E2%80%8B.rbl",
        "/tmp/%EF%BB%BF.rbl",
        "/tmp/%C2%A0.rbl",
        "/tmp/%EF%BF%BE.rbl",
        "/tmp/%F0%9F%BF%BE.rbl",
        "/tmp/CON.rbl",
        "/tmp/con.rbl",
        "/tmp/CON.txt",
        "/tmp/CONSOLE.rbl",
        "/tmp/CON%2Etxt",
        "/tmp/CON%20.txt",
        "/tmp/CON%20SOLE.rbl",
        "/tmp/CON.",
        "/tmp/CON%2E",
        "/tmp/NUL",
        "/tmp/clocK$",
        "/tmp/COM1.rbl",
        "/tmp/COM9",
        "/tmp/COM0.rbl",
        "/tmp/LPT1.txt",
        "/tmp/LPT9",
        "/tmp/LPT10.rbl",
        "/tmp/PRN",
        "/tmp/AUX",
        "/tmp/CONIN$",
        "/tmp/CONOUT$",
        "/tmp/foo.",
        "/tmp/foo..",
        "/tmp/foo%2E",
        "/tmp/foo%20",
        "/tmp/foo%20%20",
        "/tmp/foo%2520",
        "/tmp/.",
        "/tmp/..",
        "/tmp/%2E",
        "/tmp/%2E%2E",
        "/tmp/%2e%2e/x.rbl",
        "/tmp/./x.rbl",
        "/tmp/../x.rbl",
        "/tmp/x/%2E%2E/y.rbl",
        "/C:/work/a.rbl",
        "/c:/work/a.rbl",
        "/C%3A/work/a.rbl",
        "/c%3a/work/a.rbl",
        "/C%3A",
        "/C%3Afoo",
        "/C%3Afoo/x.rbl",
        "/tmp/C:/x.rbl",
        "/tmp/C%3A/x.rbl",
        "/tmp/x%3Ay.rbl",
        "/tmp/a%00b.rbl",
        "/tmp/a%09b.rbl",
        "/tmp/a%0Ab.rbl",
        "/tmp/a%0Db.rbl",
        "/tmp/a%7Fb.rbl",
        "/tmp/%C3.rbl",
        "/tmp/%C3%28.rbl",
        "/tmp/%C3%A9%C3%A9.rbl",
        "/tmp/%C3%A9%2F.rbl",
        "/tmp/ok%20dir/file%20name.rbl",
        "/tmp/ok%23dir/file%25name.rbl",
    ]
    for path in curated:
        add_path(path)

    cases = []
    for path in paths:
        traversal = ref_path_traversal(path)
        percent_forbidden = ref_path_forbidden_percent(path)
        cases.append(
            {
                "path": path,
                "traversal": traversal,
                "percent_forbidden": percent_forbidden,
                "valid_uri": not traversal,
            }
        )
    return cases


def main() -> None:
    if unicodedata.unidata_version != "16.0.0":
        raise SystemExit(f"Expected Unicode 16.0.0, got {unicodedata.unidata_version}")
    word_fixture = json.loads(
        (ROOT / "tests" / "fixtures" / "rb_lsp_diag_word_unicode16.json").read_text(
            encoding="utf-8"
        )
    )
    payload = {
        "unicode_version": unicodedata.unidata_version,
        "description": (
            "Independent Python reference corpus for rb-lsp-diag URI "
            "decode-once policy and deterministic malformed UTF-8 sanitization."
        ),
        "word_ranges": word_fixture["word_ranges"],
        "utf8_cases": build_utf8_cases(),
        "uri_cases": build_uri_cases(),
    }
    FIXTURE.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE.write_text(
        json.dumps(payload, separators=(",", ":"), ensure_ascii=True) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    print(
        f"Generated adversarial fixture: {len(payload['utf8_cases'])} utf8 cases, "
        f"{len(payload['uri_cases'])} URI cases -> {FIXTURE}"
    )


if __name__ == "__main__":
    main()
