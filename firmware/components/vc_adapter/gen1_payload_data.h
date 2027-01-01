/* Copyright 2026 Gr3nSkyDragon. Licensed under GPLv3 or any later version.
 * Generated VC-side payload catalogue interface for standalone Gen 1 battles. */
#ifndef GEN1_PAYLOAD_DATA_H
#define GEN1_PAYLOAD_DATA_H

#include <stddef.h>
#include <stdint.h>

enum gen1_battle_language {
    GEN1_LANGUAGE_JA = 1,
    GEN1_LANGUAGE_EN = 2,
    GEN1_LANGUAGE_FR = 3,
    GEN1_LANGUAGE_IT = 4,
    GEN1_LANGUAGE_DE = 5,
    GEN1_LANGUAGE_ES = 7,
};

#define GEN1_VC_OVERLAY_BANKS 12u

typedef struct {
    uint8_t bank;
    uint16_t address;
    uint16_t length;
    uint16_t offset;
} Gen1OverlaySlice;

typedef struct {
    uint8_t language;
    uint32_t party_offset;
    uint16_t party_length;
    uint32_t patches_offset;
    uint16_t patches_length;
    uint8_t trigger[16];
} Gen1ColosseumProfile;

typedef struct {
    uint16_t title_id;
    uint16_t checksum;
    uint8_t language;
    uint8_t language_code;
    uint8_t trainer_name_length;
    uint8_t monster_name_length;
    uint16_t party_data_length;
    uint16_t serial_party_write_length;
    uint16_t serial_enemy_party_address;
    uint16_t setup_map_address;
    uint16_t setup_address;
    uint16_t launch_address;
    uint16_t exit_runtime_address;
    uint16_t overlay_runtime_address;
    uint16_t shared_rng_list_address;
    uint16_t shared_rng_list_index_address;
    uint16_t page_window_address;
    uint16_t page_window_size;
    uint8_t page_count;
    uint8_t overlay_bank_count;
    uint32_t overlay_offset;
    uint16_t overlay_length;
    uint32_t overlay_runtime_offset;
    uint16_t overlay_runtime_length;
    uint32_t setup_offset;
    uint16_t setup_length;
    uint32_t setup_p1_offset;
    uint16_t setup_p1_length;
    uint32_t launch_offset;
    uint16_t launch_length;
    uint32_t exit_offset;
    uint16_t exit_length;
    Gen1OverlaySlice overlay_banks[GEN1_VC_OVERLAY_BANKS];
} Gen1VcProfile;

extern const uint8_t gen1_payload_blob[];
extern const uint32_t gen1_payload_blob_size;
extern const uint32_t gen1_payload_resident_loader_offset;
extern const uint16_t gen1_payload_resident_loader_length;
extern const Gen1ColosseumProfile gen1_colosseum_profiles[];
extern const size_t gen1_colosseum_profile_count;
extern const Gen1VcProfile gen1_vc_profiles[];
extern const size_t gen1_vc_profile_count;

#endif
