#!/usr/bin/env python3
"""Generate the standalone VC-side Gen 1 payload catalogue.

The inputs are the Player 2 and Player 1 paged Virtual Console distributions
produced by gen1-vc-battle-sync/payload/build.py --all-vc --vc-player 1|2. The
firmware embeds every setup, launch, exit, paged overlay, runtime image, and the
six language triggers; the physical Game Boy is never patched.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path


LANGUAGE_IDS = {"ja": 1, "en": 2, "fr": 3, "it": 4, "de": 5, "es": 7}
PATCH_LENGTH = 0xC5
PARTY_LENGTH = 0x1A2

# Every commercial Gen 1 Virtual Console title in the web catalogue.
VC_TITLES = {
    "red_jp_11": (0x170C, 1),
    "green_jp_11": (0x170D, 1),
    "blue_jp": (0x170E, 1),
    "yellow_jp_13": (0x170F, 1),
    "red_en": (0x1710, 2),
    "blue_en": (0x1711, 2),
    "yellow_en": (0x1712, 2),
    "red_de": (0x1713, 5),
    "blue_de": (0x1714, 5),
    "yellow_de": (0x1715, 5),
    "red_fr": (0x1716, 3),
    "blue_fr": (0x1717, 3),
    "yellow_fr": (0x1718, 3),
    "red_es": (0x1719, 7),
    "blue_es": (0x171A, 7),
    "yellow_es": (0x171B, 7),
    "red_it": (0x171C, 4),
    "blue_it": (0x171D, 4),
    "yellow_it": (0x171E, 4),
}


def patch_party(party: bytes) -> tuple[bytes, bytes]:
    """RBYUtils.createPatchesData: replace FE with FF and index its offsets."""
    data = bytearray(party)
    patches = bytearray(PATCH_LENGTH)
    base = 0x13
    start = 7
    sets = 2
    at = 0
    index = 0
    while sets > 0 and start + at < len(patches) and base + index < len(data):
        if data[base + index] == 0xFE:
            data[base + index] = 0xFF
            patches[start + at] = index + 1
            at += 1
        index += 1
        if index == 0xFC:
            base += 0xFC
            index = 0
            if start + at < len(patches):
                patches[start + at] = 0xFF
            at += 1
            sets -= 1
    if index:
        at = min(at, len(patches) - start - 1)
        patches[start + at] = 0xFF
    return bytes(data), bytes(patches)


def colosseum_party(raw: bytes, profile: dict) -> bytes:
    """Compact a normalized trigger into the Japanese link layout when needed."""
    if profile["trainerNameLength"] == 11 and profile["monsterNameLength"] == 11:
        return raw
    if profile["trainerNameLength"] != 6 or profile["monsterNameLength"] != 6 or len(raw) != PARTY_LENGTH:
        raise SystemExit("unsupported Colosseum trigger party layout")
    out = bytearray(profile["cartridgeLength"])
    out[0:5] = raw[0:5]
    out[5] = raw[10]
    out[6:278] = raw[11:283]
    at = 278
    for base in (283, 349):
        for index in range(6):
            source = base + index * 11
            out[at : at + 5] = raw[source : source + 5]
            at += 5
            out[at] = raw[source + 10]
            at += 1
    out[at : at + 3] = raw[415:418]
    at += 3
    if at != len(out):
        raise SystemExit("Japanese Colosseum trigger party has the wrong length")
    return bytes(out)


def file_bytes(dist: Path, files: dict, name: str) -> bytes:
    info = files[name]
    data = (dist / info["file"]).read_bytes()
    if len(data) != info["size"]:
        raise SystemExit(f"{info['file']}: size mismatch")
    if hashlib.sha256(data).hexdigest() != info["sha256"]:
        raise SystemExit(f"{info['file']}: SHA-256 mismatch")
    return data


def c_bytes(data: bytes, indent: str = "    ") -> list[str]:
    return [
        indent + ", ".join(f"0x{byte:02x}" for byte in data[at : at + 16]) + ","
        for at in range(0, len(data), 16)
    ]


def generate(manifest_path: Path, p1_manifest_path: Path, output: Path) -> None:
    manifest = json.loads(manifest_path.read_text())
    dist = manifest_path.parent
    if manifest.get("format") != 2:
        raise SystemExit("expected payload manifest format 2")

    p1_manifest = json.loads(p1_manifest_path.read_text())
    p1_dist = p1_manifest_path.parent
    if p1_manifest.get("format") != 2 or p1_manifest.get("vcPlayer") != 1:
        raise SystemExit("expected a Player 1 VC payload manifest")
    if manifest.get("vcPlayer", 2) != 2:
        raise SystemExit("expected a Player 2 VC payload manifest")

    records = list(manifest["variants"].values())
    ids = {record["id"] for record in records}
    if ids != set(VC_TITLES):
        missing = ", ".join(sorted(set(VC_TITLES) - ids))
        extra = ", ".join(sorted(ids - set(VC_TITLES)))
        raise SystemExit(f"manifest does not match the 19 VC titles (missing: {missing}; extra: {extra})")
    p1_records = {record["id"]: record for record in p1_manifest["variants"].values()}
    if set(p1_records) != ids:
        raise SystemExit("Player 1 manifest does not match the 19 VC titles")

    blob = bytearray()
    images: dict[tuple[str, str], tuple[int, int]] = {}

    def add(name: str, data: bytes, digest: str) -> tuple[int, int]:
        key = (name, digest)
        if key in images:
            return images[key]
        offset = len(blob)
        blob.extend(data)
        images[key] = (offset, len(data))
        return offset, len(data)

    loader_slices = set()
    prepared = []
    for record in sorted(records, key=lambda item: VC_TITLES[item["id"]][0]):
        files = record["files"]
        loader = file_bytes(dist, files, "loader")
        if len(loader) != 256:
            raise SystemExit(f"{record['id']}: resident loader is not 256 bytes")
        loader_slices.add(add("loader", loader, files["loader"]["sha256"]))
        parts = {}
        for name in ("overlay", "overlayRuntime", "setup", "launch", "exit"):
            data = file_bytes(dist, files, name)
            parts[name] = add(name, data, files[name]["sha256"])
        p1_record = p1_records[record["id"]]
        if p1_record["checksum"] != record["checksum"] or p1_record["language"] != record["language"]:
            raise SystemExit(f"{record['id']}: Player 1 manifest metadata mismatch")
        for name in ("loader", "overlay", "overlayRuntime", "launch", "exit"):
            if p1_record["files"][name]["sha256"] != files[name]["sha256"]:
                raise SystemExit(f"{record['id']}: unexpected role difference in {name}")
        p1_setup = file_bytes(p1_dist, p1_record["files"], "setup")
        parts["setup_p1"] = add("setup", p1_setup, p1_record["files"]["setup"]["sha256"])
        if len(record.get("overlayBanks", [])) > 12:
            raise SystemExit(f"{record['id']}: more than 12 overlay slices")
        if record.get("layout") != "paged-wram":
            raise SystemExit(f"{record['id']}: expected the paged VC layout")
        prepared.append((record, parts))
    if len(loader_slices) != 1:
        raise SystemExit("VC profiles do not share one resident loader")
    loader_offset, loader_length = next(iter(loader_slices))

    triggers = []
    for language, profile in sorted(manifest["colosseum"].items(), key=lambda item: LANGUAGE_IDS[item[0]]):
        party = bytes(profile["party"])
        if len(party) != PARTY_LENGTH:
            raise SystemExit(f"{language}: trigger party size mismatch")
        patched, patches = patch_party(party)
        encoded = colosseum_party(patched, profile)
        party_slice = add("trigger-party", encoded, hashlib.sha256(encoded).hexdigest())
        patch_slice = add("trigger-patches", patches, hashlib.sha256(patches).hexdigest())
        triggers.append((language, profile, party_slice, patch_slice))

    out = [
        "/* Generated by tools/gen_gen1_vc_payload.py. Do not edit by hand. */",
        '#include "gen1_payload_data.h"',
        "",
        f"const uint32_t gen1_payload_resident_loader_offset = {loader_offset}u;",
        f"const uint16_t gen1_payload_resident_loader_length = {loader_length}u;",
        "",
        f"const uint8_t gen1_payload_blob[{len(blob)}] = {{",
        *c_bytes(bytes(blob)),
        "};",
        f"const uint32_t gen1_payload_blob_size = {len(blob)}u;",
        "",
        "const Gen1ColosseumProfile gen1_colosseum_profiles[] = {",
    ]
    for language, profile, party_slice, patch_slice in triggers:
        trigger = list(profile["trigger"])
        if len(trigger) > 16:
            raise SystemExit(f"{language}: trigger metadata is longer than 16 bytes")
        trigger += [0] * (16 - len(trigger))
        out += [
            "    {",
            f"        .language = {LANGUAGE_IDS[language]}u, /* {language} */",
            f"        .party_offset = {party_slice[0]}u,",
            f"        .party_length = {party_slice[1]}u,",
            f"        .patches_offset = {patch_slice[0]}u,",
            f"        .patches_length = {patch_slice[1]}u,",
            "        .trigger = { " + ", ".join(f"0x{byte:02x}" for byte in trigger[:14]) + " },",
            "    },",
        ]
    out.extend([
        "};",
        f"const size_t gen1_colosseum_profile_count = {len(triggers)}u;",
        "",
        "const Gen1VcProfile gen1_vc_profiles[] = {",
    ])
    for record, parts in prepared:
        title_id, language_code = VC_TITLES[record["id"]]
        out += [
            "    {",
            f"        .title_id = 0x{title_id:04x}u, /* {record['id']} */",
            f"        .checksum = 0x{record['checksum']:04x}u,",
            f"        .language = {LANGUAGE_IDS[record['language']]}u,",
            f"        .language_code = {language_code}u,",
            f"        .trainer_name_length = {record['trainerNameLength']}u,",
            f"        .monster_name_length = {record['monsterNameLength']}u,",
            f"        .party_data_length = {record['partyDataLength']}u,",
            f"        .serial_party_write_length = {record['serialPartyWriteLength']}u,",
            f"        .serial_enemy_party_address = 0x{record['serialEnemyPartyAddress']:04x}u,",
            f"        .setup_map_address = 0x{record['setupMapAddress']:04x}u,",
            f"        .setup_address = 0x{record['setupAddress']:04x}u,",
            f"        .launch_address = 0x{record['launchAddress']:04x}u,",
            f"        .exit_runtime_address = 0x{record['exitRuntimeAddress']:04x}u,",
            f"        .overlay_runtime_address = 0x{record['overlayRuntimeAddress']:04x}u,",
            f"        .shared_rng_list_address = 0x{record['sharedRngListAddress']:04x}u,",
            f"        .shared_rng_list_index_address = 0x{record['sharedRngListIndexAddress']:04x}u,",
            f"        .page_window_address = 0x{record['pageWindowAddress']:04x}u,",
            f"        .page_window_size = {record['pageWindowSize']}u,",
            f"        .page_count = {record['pageCount']}u,",
            f"        .overlay_bank_count = {len(record['overlayBanks'])}u,",
            f"        .overlay_offset = {parts['overlay'][0]}u,",
            f"        .overlay_length = {parts['overlay'][1]}u,",
            f"        .overlay_runtime_offset = {parts['overlayRuntime'][0]}u,",
            f"        .overlay_runtime_length = {parts['overlayRuntime'][1]}u,",
            f"        .setup_offset = {parts['setup'][0]}u,",
            f"        .setup_length = {parts['setup'][1]}u,",
            f"        .setup_p1_offset = {parts['setup_p1'][0]}u,",
            f"        .setup_p1_length = {parts['setup_p1'][1]}u,",
            f"        .launch_offset = {parts['launch'][0]}u,",
            f"        .launch_length = {parts['launch'][1]}u,",
            f"        .exit_offset = {parts['exit'][0]}u,",
            f"        .exit_length = {parts['exit'][1]}u,",
            "        .overlay_banks = {",
        ]
        for part in record["overlayBanks"]:
            out.append(
                f"            {{ {part['bank']}u, 0x{part['address']:04x}u, {part['length']}u, {part['offset']}u }},"
            )
        out += ["        },", "    },"]
    out += [
        "};",
        f"const size_t gen1_vc_profile_count = {len(prepared)}u;",
        "",
    ]

    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text("\n".join(out))
    print(
        f"wrote {output}: {len(prepared)} VC profiles, "
        f"{len(triggers)} triggers, {len(blob)} blob bytes"
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--p1-manifest", type=Path, required=True)
    parser.add_argument(
        "-o",
        "--output",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "components/vc_adapter/gen1_payload_data.c",
    )
    args = parser.parse_args()
    generate(args.manifest.resolve(), args.p1_manifest.resolve(), args.output.resolve())


if __name__ == "__main__":
    main()
