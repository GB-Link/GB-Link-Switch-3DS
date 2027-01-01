/* Host test for the standalone VC-side Gen 1 battle controller and payload catalogue.
 *
 * From firmware/:
 *   G=components/vc_adapter; cc -std=gnu17 -Wall -Wextra -Werror -Wno-unused-function \
 *      -I "$G" -I "$G/gbwrap/include" tools/gen1_vc_battle_test.c \
 *      "$G/gen1_payload_data.c" "$G/gbwrap/uds-wire.c" "$G/gbwrap/uds-cable.c" \
 *      -o build/host-tests/gen1_vc_battle_test && build/host-tests/gen1_vc_battle_test
 */
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../components/vc_adapter/gen1_battle.c"

#define SIM_UNITS 65536u
#define TEST_PATCH_LENGTH 0xC5u
#define TEST_PARTY_LENGTH 0x1A2u

static int checks;
static int failures;

#define CHECK(condition, ...) \
    do { \
        ++checks; \
        if (!(condition)) { \
            ++failures; \
            printf("FAIL %s:%d: ", __FILE__, __LINE__); \
            printf(__VA_ARGS__); \
            printf("\n"); \
        } \
    } while (0)

struct sim_wire {
    struct UDSWire wire;
    bool ready;
    uint8_t out[SIM_UNITS];
    unsigned out_at;
    uint8_t in[SIM_UNITS];
    unsigned in_at;
    unsigned in_count;
    uint32_t now;
    bool ack_pushed;
};

static bool sim_ready(void *context)
{
    return ((struct sim_wire *)context)->ready;
}

static bool sim_queue(void *context, uint8_t byte)
{
    struct sim_wire *sim = context;
    if (sim->out_at >= SIM_UNITS) return false;
    sim->out[sim->out_at++] = byte;
    return true;
}

static void sim_flush(void *context) { (void)context; }

static bool sim_pop(void *context, uint8_t *byte)
{
    struct sim_wire *sim = context;
    if (!sim->in_count) return false;
    *byte = sim->in[sim->in_at];
    sim->in_at = (sim->in_at + 1) % SIM_UNITS;
    --sim->in_count;
    return true;
}

static bool sim_peek(void *context, uint8_t *byte)
{
    struct sim_wire *sim = context;
    if (!sim->in_count) return false;
    *byte = sim->in[sim->in_at];
    return true;
}

static size_t sim_waiting(void *context)
{
    return ((struct sim_wire *)context)->in_count;
}

static void sim_trace(void *context, const char *line)
{
    (void)context;
    if (getenv("GEN1_TRACE")) puts(line);
}

static void sim_push(struct sim_wire *sim, uint8_t byte)
{
    if (sim->in_count >= SIM_UNITS) {
        CHECK(false, "simulation input overflow");
        return;
    }
    sim->in[(sim->in_at + sim->in_count) % SIM_UNITS] = byte;
    ++sim->in_count;
}

static void sim_push_bytes(struct sim_wire *sim, const uint8_t *bytes, unsigned length)
{
    for (unsigned i = 0; i < length; ++i) sim_push(sim, bytes[i]);
}

static uint8_t test_table_byte(struct sim_wire *sim, uint8_t block, uint8_t byte)
{
    uint8_t replacement = byte;
    if (kHook.tableByte(NULL, &sim->wire, block, byte, &replacement)) return replacement;
    return byte;
}

static void sim_push_n(struct sim_wire *sim, uint8_t byte, unsigned count)
{
    while (count--) sim_push(sim, byte);
}

static uint8_t sim_exchange(struct sim_wire *sim, uint8_t physical, unsigned wait_ms)
{
    ++sim->now;
    udsWirePoll(&sim->wire, sim->now);
    const uint8_t reply = udsWirePreload(&sim->wire);
    sim->now += wait_ms;
    udsWireExchanged(&sim->wire, sim->now, physical);
    return reply;
}

static void sim_init(struct sim_wire *sim, int family, uint32_t comm_id)
{
    memset(sim, 0, sizeof(*sim));
    sim->ready = true;
    sim->now = 1000;
    struct UDSUnitPort port = {
        .context = sim,
        .ready = sim_ready,
        .queue = sim_queue,
        .flush = sim_flush,
        .pop = sim_pop,
        .peek = sim_peek,
        .waiting = sim_waiting,
        .trace = sim_trace,
    };
    udsWireInit(&sim->wire, &port);
    udsWireSetGeneration(&sim->wire, 1);
    udsWireSetFamily(&sim->wire, family);
    udsWireSetCartEcho(&sim->wire, true);
    gen1BattleAttach(&sim->wire);
    gen1BattleConfigure(&sim->wire, true, comm_id);
}

static const Gen1VcProfile *find_profile(const char *id, size_t *index)
{
    static const struct { const char *id; uint16_t checksum; } names[] = {
        {"yellow_en", 0x047c}, {"blue_es", 0x14d7}, {"blue_de", 0x2ebc}, {"red_es", 0x384a},
        {"yellow_it", 0x4e8f}, {"yellow_es", 0x5637}, {"blue_fr", 0x56a4}, {"red_de", 0x5cdc},
        {"blue_it", 0x5e9c}, {"yellow_de", 0x66fb}, {"red_fr", 0x7afc}, {"red_it", 0x89d2},
        {"red_en", 0x91e6}, {"blue_en", 0x9d0a}, {"yellow_fr", 0xb7c1}, {"red_jp_11", 0xb866},
        {"yellow_jp_13", 0xd984}, {"blue_jp", 0xdc36}, {"green_jp_11", 0xf547},
    };
    for (size_t i = 0; i < gen1_vc_profile_count; ++i) {
        for (size_t n = 0; n < sizeof(names) / sizeof(names[0]); ++n) {
            if (strcmp(names[n].id, id) || gen1_vc_profiles[i].checksum != names[n].checksum) continue;
            if (index) *index = i;
            return &gen1_vc_profiles[i];
        }
    }
    return NULL;
}

static void patch_party(const uint8_t raw[TEST_PARTY_LENGTH], uint8_t patched[TEST_PARTY_LENGTH],
                        uint8_t patches[TEST_PATCH_LENGTH])
{
    memcpy(patched, raw, TEST_PARTY_LENGTH);
    memset(patches, 0, TEST_PATCH_LENGTH);
    unsigned base = 0x13;
    unsigned start = 7;
    unsigned sets = 2;
    unsigned at = 0;
    unsigned index = 0;
    while (sets && start + at < TEST_PATCH_LENGTH && base + index < TEST_PARTY_LENGTH) {
        if (patched[base + index] == 0xFE) {
            patched[base + index] = 0xFF;
            patches[start + at++] = (uint8_t)(index + 1);
        }
        if (++index == 0xFC) {
            base += 0xFC;
            index = 0;
            if (start + at < TEST_PATCH_LENGTH) patches[start + at] = 0xFF;
            ++at;
            --sets;
        }
    }
    if (index) {
        if (start + at >= TEST_PATCH_LENGTH) at = TEST_PATCH_LENGTH - start - 1;
        patches[start + at] = 0xFF;
    }
}

static void sample_party(uint8_t out[TEST_PARTY_LENGTH])
{
    memset(out, 0, TEST_PARTY_LENGTH);
    out[0] = 0x80;
    memset(out + 1, 0x50, 10);
    out[11] = 2;
    out[12] = 0x60;
    out[18] = 0xFF;
    out[19] = 0xFE;
    for (unsigned i = 0; i < 6; ++i) {
        memset(out + 283 + i * 11, 0x50, 11);
        memset(out + 349 + i * 11, 0x50, 11);
        out[283 + i * 11] = (uint8_t)(0x80 + i);
        out[349 + i * 11] = (uint8_t)(0x90 + i);
    }
}

static uint16_t compact_party(const uint8_t normalized[TEST_PARTY_LENGTH], uint8_t out[TEST_PARTY_LENGTH])
{
    unsigned at = 0;
    memcpy(out + at, normalized, 5);
    at += 5;
    out[at++] = normalized[10];
    memcpy(out + at, normalized + 11, 1u + 7u + 6u * 44u);
    at += 1u + 7u + 6u * 44u;
    for (unsigned base = 283; base < 415; base += 11) {
        memcpy(out + at, normalized + base, 5);
        at += 5;
        out[at++] = normalized[base + 10];
    }
    memcpy(out + at, normalized + 415, 3);
    return (uint16_t)(at + 3);
}

static uint16_t expected_enemy_party(const Gen1VcProfile *profile, const uint8_t normalized[TEST_PARTY_LENGTH],
                                     uint8_t out[TEST_PARTY_LENGTH])
{
    const uint16_t expected = (uint16_t)(11u + profile->party_data_length);
    if (profile->trainer_name_length == 11) {
        memcpy(out, normalized, expected);
        return expected;
    }
    memset(out, 0x50, expected);
    bool ok = narrow_name(out, normalized, 0);
    CHECK(ok, "Western name compacts into the VC buffer");
    memcpy(out + 11, normalized + 11, 1u + 7u + 6u * 44u);
    unsigned at = 283;
    for (unsigned base = 283; base < 415; base += 11) {
        ok = narrow_name(out + at, normalized, base);
        CHECK(ok, "Japanese party name compacts into the VC buffer");
        at += 6;
    }
    CHECK(at == expected, "compact enemy party has the manifest length");
    return expected;
}

static unsigned ref_fill(uint8_t *out, unsigned at, uint8_t value, unsigned count)
{
    memset(out + at, value, count);
    return at + count;
}

static unsigned ref_write(uint8_t *out, unsigned at, uint16_t address, const uint8_t *data, uint16_t length)
{
    at = ref_fill(out, at, GEN1_NO_DATA, GEN1_GAP);
    out[at++] = GEN1_FD; out[at++] = 1;
    out[at++] = (uint8_t)address; out[at++] = (uint8_t)(address >> 8);
    out[at++] = (uint8_t)length; out[at++] = (uint8_t)(length >> 8);
    at = ref_fill(out, at, GEN1_NO_DATA, GEN1_GAP);
    out[at++] = GEN1_FD;
    memcpy(out + at, data, length); at += length;
    at = ref_fill(out, at, GEN1_NO_DATA, GEN1_GAP);
    out[at++] = GEN1_FD;
    at = ref_fill(out, at, 0, 5);
    return at;
}

static unsigned ref_select(uint8_t *out, unsigned at, uint8_t bank)
{
    at = ref_fill(out, at, GEN1_NO_DATA, GEN1_GAP);
    out[at++] = GEN1_FD; out[at++] = 0; out[at++] = 0x0A; out[at++] = bank; out[at++] = 0; out[at++] = 0;
    return at;
}

static unsigned ref_exec(uint8_t *out, unsigned at, uint16_t address, uint8_t after)
{
    at = ref_fill(out, at, GEN1_NO_DATA, GEN1_GAP);
    out[at++] = GEN1_FD; out[at++] = 3;
    out[at++] = (uint8_t)address; out[at++] = (uint8_t)(address >> 8);
    out[at++] = 0; out[at++] = 0;
    at = ref_fill(out, at, GEN1_NO_DATA, after);
    return at;
}

static unsigned ref_read(uint8_t *out, unsigned at, uint16_t address, uint8_t length)
{
    at = ref_fill(out, at, GEN1_NO_DATA, GEN1_READ_GAP);
    out[at++] = GEN1_FD; out[at++] = 2;
    out[at++] = (uint8_t)address; out[at++] = (uint8_t)(address >> 8);
    out[at++] = length; out[at++] = 0;
    out[at++] = GEN1_FD;
    at = ref_fill(out, at, 0, length + 1u);
    at = ref_fill(out, at, GEN1_NO_DATA, GEN1_READ_GAP);
    return at;
}

static unsigned expected_stream(const Gen1VcProfile *profile, const uint8_t enemy[TEST_PARTY_LENGTH],
                                uint16_t enemy_length, const uint8_t *shared_rng, uint8_t shared_rng_length,
                                bool vc_p1, uint8_t *out)
{
    unsigned at = 0;
    memcpy(out, blob_at(gen1_payload_resident_loader_offset), gen1_payload_resident_loader_length);
    at += gen1_payload_resident_loader_length;
    at = ref_fill(out, at, GEN1_NO_DATA, 2u * GEN1_READ_GAP);
    at = ref_read(out, at, 0x014E, 2);
    const uint8_t map = 0xF0;
    at = ref_write(out, at, profile->setup_map_address, &map, 1);
    at = ref_write(out, at, profile->setup_address,
                   blob_at(vc_p1 ? profile->setup_p1_offset : profile->setup_offset) + 1,
                   (uint16_t)((vc_p1 ? profile->setup_p1_length : profile->setup_length) - 1));
    at = ref_exec(out, at, profile->setup_address, GEN1_READ_GAP);
    at = ref_read(out, at, profile->setup_map_address, 1);
    at = ref_write(out, at, profile->shared_rng_list_address, shared_rng, shared_rng_length);
    at = ref_write(out, at, profile->serial_enemy_party_address, enemy, enemy_length);
    for (unsigned i = 0; i < profile->overlay_bank_count; ++i) {
        const Gen1OverlaySlice *part = &profile->overlay_banks[i];
        at = ref_select(out, at, part->bank);
        for (unsigned offset = 0; offset < part->length; offset += GEN1_WRITE_CHUNK) {
            const unsigned chunk = part->length - offset > GEN1_WRITE_CHUNK ? GEN1_WRITE_CHUNK : part->length - offset;
            at = ref_write(out, at, (uint16_t)(part->address + offset),
                           blob_at(profile->overlay_offset) + part->offset + offset, (uint16_t)chunk);
        }
    }
    at = ref_write(out, at, profile->overlay_runtime_address, blob_at(profile->overlay_runtime_offset),
                   profile->overlay_runtime_length);
    at = ref_write(out, at, profile->exit_runtime_address, blob_at(profile->exit_offset) + 1,
                   (uint16_t)(profile->exit_length - 1));
    at = ref_write(out, at, profile->launch_address, blob_at(profile->launch_offset) + 1,
                   (uint16_t)(profile->launch_length - 1));
    at = ref_exec(out, at, profile->launch_address, 0);
    return at;
}

static uint32_t fnv1a(const uint8_t *data, unsigned length)
{
    uint32_t hash = 2166136261u;
    for (unsigned i = 0; i < length; ++i) {
        hash ^= data[i];
        hash *= 16777619u;
    }
    return hash;
}

static bool contains_bytes(const uint8_t *haystack, unsigned haystack_length,
                           const uint8_t *needle, unsigned needle_length)
{
    if (!needle_length || needle_length > haystack_length) return false;
    for (unsigned at = 0; at + needle_length <= haystack_length; ++at) {
        if (!memcmp(haystack + at, needle, needle_length)) return true;
    }
    return false;
}

static void test_catalogue(void)
{
    CHECK(gen1_vc_profile_count == 19, "19 commercial VC profiles");
    CHECK(gen1_colosseum_profile_count == 6, "six language trigger profiles");
    CHECK(gen1_payload_resident_loader_length == 256, "one 256-byte resident loader");
    CHECK(gen1BattleLanguageFromRoom(0x00170C90u) == GEN1_LANGUAGE_JA, "Japanese room");
    CHECK(gen1BattleLanguageFromRoom(0x00171010u) == GEN1_LANGUAGE_EN, "English room");
    CHECK(gen1BattleLanguageFromRoom(0x00171310u) == GEN1_LANGUAGE_DE, "German room");
    CHECK(gen1BattleLanguageFromRoom(0x00171610u) == GEN1_LANGUAGE_FR, "French room");
    CHECK(gen1BattleLanguageFromRoom(0x00171910u) == GEN1_LANGUAGE_ES, "Spanish room");
    CHECK(gen1BattleLanguageFromRoom(0x00171E10u) == GEN1_LANGUAGE_IT, "Italian room");
    for (size_t i = 0; i < gen1_vc_profile_count; ++i) {
        const Gen1VcProfile *profile = &gen1_vc_profiles[i];
        CHECK(profile->title_id >= 0x170C && profile->title_id <= 0x171E, "title id in the VC range");
        CHECK(profile->page_count > 0 && profile->page_count <= profile->overlay_bank_count, "paged overlay has banks");
        CHECK(profile->setup_length > 1 && profile->launch_length > 1 && profile->exit_length > 1,
              "profile images carry their bootstrap byte");
        CHECK(profile->setup_p1_length > 1 &&
                  blob_at(profile->setup_p1_offset) &&
                  profile->setup_p1_offset + profile->setup_p1_length <= gen1_payload_blob_size,
              "profile has a complete Player 1 setup image");
        CHECK(profile->setup_p1_length != profile->setup_length ||
                  memcmp(blob_at(profile->setup_offset), blob_at(profile->setup_p1_offset),
                         profile->setup_length) != 0,
              "Player 1 setup restores a different seat");
        const uint8_t *setup_p2 = blob_at(profile->setup_offset);
        const uint8_t *setup_p1 = blob_at(profile->setup_p1_offset);
        CHECK(setup_p1 && setup_p1[83] == 0x3E && setup_p1[84] == 0x03 && setup_p1[85] == 0xEA &&
                  setup_p1[93] == 0x3E && setup_p1[94] == 0x01 && setup_p1[95] == 0xEA,
              "Player 1 setup writes the (3,4) seat and block");
        CHECK(setup_p2 && setup_p2[83] == 0x3E && setup_p2[84] == 0x06 && setup_p2[85] == 0xEA &&
                  setup_p2[93] == 0xAF,
              "Player 2 setup writes the friend's (6,4) seat and block");
    }
    static const struct { uint8_t language; unsigned length; uint32_t hash; } triggers[] = {
        {GEN1_LANGUAGE_EN, 644, 0x36eb74dbu},
        {GEN1_LANGUAGE_DE, 644, 0xdcf56b98u},
        {GEN1_LANGUAGE_FR, 644, 0xdd9fe1a5u},
        {GEN1_LANGUAGE_ES, 644, 0xb98d639cu},
        {GEN1_LANGUAGE_IT, 644, 0xdd9fe1a5u},
        {GEN1_LANGUAGE_JA, 579, 0x2a9968f4u},
    };
    for (unsigned i = 0; i < sizeof(triggers) / sizeof(triggers[0]); ++i) {
        const Gen1ColosseumProfile *trigger = trigger_for(triggers[i].language);
        CHECK(trigger != NULL, "language %u has a trigger", triggers[i].language);
        if (!trigger) continue;
        uint8_t block[700];
        unsigned at = 0;
        memset(block + at, GEN1_FD, 8); at += 8;
        memset(block + at, 0x11, 10); at += 10;
        memset(block + at, GEN1_FD, 7); at += 7;
        memcpy(block + at, blob_at(trigger->party_offset), trigger->party_length);
        at += trigger->party_length;
        memset(block + at, GEN1_FD, 4); at += 4;
        memcpy(block + at, blob_at(trigger->patches_offset), trigger->patches_length);
        at += trigger->patches_length;
        CHECK(at == triggers[i].length && fnv1a(block, at) == triggers[i].hash,
              "language %u matches the browser Colosseum block (len %u, hash %08X)",
              triggers[i].language, at, fnv1a(block, at));
    }
}

static void test_capture_and_substitution(const char *id, int family, const uint8_t normalized[TEST_PARTY_LENGTH])
{
    const Gen1VcProfile *profile = find_profile(id, NULL);
    CHECK(profile != NULL, "%s exists", id);
    if (!profile) return;
    uint32_t comm_id = ((uint32_t)profile->title_id << 8) | 0x10u;
    struct sim_wire sim;
    sim_init(&sim, family, comm_id);
    udsWireSetMaster(&sim.wire, true);
    CHECK(g.stage == GEN1_BATTLE_WAITING && g.trigger != NULL, "%s capture armed", id);
    sim.wire.cartPress = true;
    sim.wire.menuCart = 0xD5;
    kHook.menuDone(NULL, &sim.wire);
    CHECK(sim.wire.rawAfterBlocks, "%s arms raw mode for the table", id);
    CHECK(!g.vc_p1, "%s uses the Game Boy's shared random list", id);

    uint8_t patched[TEST_PARTY_LENGTH], patches[TEST_PATCH_LENGTH], device[TEST_PARTY_LENGTH];
    patch_party(normalized, patched, patches);
    const uint16_t device_length = family == UDS_WIRE_FAMILY_JP ? compact_party(patched, device)
                                                                : (memcpy(device, patched, TEST_PARTY_LENGTH), TEST_PARTY_LENGTH);
    const uint8_t random[10] = {0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2A};
    kHook.passByte(NULL, &sim.wire, sim.now, GEN1_FD);
    for (unsigned i = 0; i < 10; ++i) {
        kHook.passByte(NULL, &sim.wire, sim.now, random[i]);
        CHECK(test_table_byte(&sim, 0, random[i]) == random[i], "random list passes through");
    }
    for (unsigned i = 0; i < 6; ++i) kHook.passByte(NULL, &sim.wire, sim.now, GEN1_FD);
    for (unsigned i = 0; i < device_length; ++i) {
        kHook.passByte(NULL, &sim.wire, sim.now, device[i]);
        const uint8_t sent = test_table_byte(&sim, 1, device[i]);
        CHECK(sent == trigger_party_byte((uint16_t)i), "%s party byte %u is replaced", id, i);
    }
    for (unsigned i = 0; i < 3; ++i) {
        kHook.passByte(NULL, &sim.wire, sim.now, GEN1_FD);
        CHECK(test_table_byte(&sim, 2, GEN1_FD) == GEN1_FD, "patch preamble passes");
    }
    for (unsigned i = 0; i < TEST_PATCH_LENGTH; ++i) {
        kHook.passByte(NULL, &sim.wire, sim.now, patches[i]);
        const uint8_t sent = test_table_byte(&sim, 2, patches[i]);
        CHECK(sent == trigger_patch_byte((uint16_t)i), "%s patch byte %u is replaced", id, i);
    }
    CHECK(capture_is_complete(), "%s captures all table data", id);
    CHECK(!memcmp(g.rng_list, random, sizeof(random)), "%s captures the Game Boy random list", id);
    CHECK(prepare_game_boy_party(), "%s decodes the Game Boy party", id);
    CHECK(g.raw_party[19] == 0xFE && g.raw_party[11] == 2, "%s restores the party's FE marker", id);
}

static void test_wire_table_exchange(bool player1)
{
    uint8_t normalized[TEST_PARTY_LENGTH], patched[TEST_PARTY_LENGTH], patches[TEST_PATCH_LENGTH];
    sample_party(normalized);
    patch_party(normalized, patched, patches);
    struct sim_wire sim;
    sim_init(&sim, UDS_WIRE_FAMILY_INTL, 0x00171010u);
    udsWireSetMaster(&sim.wire, player1);
    sim.wire.cable.firstUnit = player1 ? 0x00 : 0xEF;
    sim_push(&sim, sim.wire.cable.firstUnit);
    ++sim.now;
    udsWirePoll(&sim.wire, sim.now);
    CHECK(sim_exchange(&sim, 0x01, 1) == 0x02 && sim.wire.phase == UDS_WIRE_IDLE,
          "%s: the standalone wire completes the role handshake", player1 ? "P1" : "P2");

    sim.wire.cartPress = true;
    sim.wire.menuCart = 0xD5;
    kHook.menuDone(NULL, &sim.wire);
    CHECK(g.vc_p1 == !player1, "%s: the 3DS is the correct player", player1 ? "P1" : "P2");
    sim.wire.phase = UDS_WIRE_PASS;
    sim.wire.syncDone = true;
    const unsigned table_out = sim.out_at;

    const uint8_t random[10] = {0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2A};
    sim_push_n(&sim, GEN1_FD, 8);
    const unsigned vc_rng_count = player1 ? 10 : 9; // the 3DS Player 1 stream ends one number before its party
    for (unsigned i = 0; i < vc_rng_count; ++i) sim_push(&sim, (uint8_t)(0x20 + i));
    sim_push_n(&sim, GEN1_FD, 6);
    sim_push_bytes(&sim, patched, TEST_PARTY_LENGTH);
    sim_push(&sim, GEN1_FD);
    sim_push_n(&sim, GEN1_FD, 4);
    sim_push_bytes(&sim, patches, TEST_PATCH_LENGTH);

    const unsigned sizes[] = {17, 424, 200};
    for (unsigned block = 0; block < 3; ++block) {
        unsigned tries = 0;
        uint8_t reply;
        do {
            reply = sim_exchange(&sim, GEN1_FD, 2);
        } while (reply != GEN1_FD && ++tries < 1000);
        CHECK(reply == GEN1_FD, "%s: table block %u opens", player1 ? "P1" : "P2", block);
        for (unsigned i = 0; i < sizes[block]; ++i) {
            uint8_t physical = 0x50;
            if (block == 0) physical = i < 7 ? GEN1_FD : random[i - 7];
            else if (block == 1) physical = i < 6 ? GEN1_FD : patched[i - 6];
            else physical = i < 3 ? GEN1_FD : patches[i - 3];
            (void)sim_exchange(&sim, physical, 2);
        }
    }
    CHECK(sim.wire.phase == UDS_WIRE_RAW, "%s: the table exchange hands over to raw mode (phase %d)",
          player1 ? "P1" : "P2", sim.wire.phase);
    CHECK(capture_is_complete() && g.rng_at == 10 && g.party_at == TEST_PARTY_LENGTH &&
              g.patch_at == TEST_PATCH_LENGTH,
          "%s: the complete Game Boy table reaches the VC hook (%u, %u, %u)",
          player1 ? "P1" : "P2", g.rng_at, g.party_at, g.patch_at);
    if (player1) {
        CHECK(!memcmp(g.rng_list, random, sizeof(random)), "the real Game Boy random list was captured");
    } else {
        bool unused = true;
        for (unsigned i = 0; i < sizeof(g.rng_list); ++i) {
            if (g.rng_list[i]) unused = false;
        }
        CHECK(unused, "the Game Boy's own Player 2 list is not used as the VC seed");
        bool vc_list_captured = g.vc_rng_at == 9;
        for (unsigned i = 0; i < 9; ++i) {
            if (g.vc_rng_list[i] != (uint8_t)(0x20 + i)) vc_list_captured = false;
        }
        CHECK(vc_list_captured, "the list sent by the 3DS Player 1 is captured for setup (%u bytes)", g.vc_rng_at);
    }
    CHECK(g.raw_party[19] == patched[19] && g.raw_patches[7] == patches[7],
          "%s: the real Game Boy party and patches were captured (%02X/%02X, %02X/%02X)",
          player1 ? "P1" : "P2", g.raw_party[19], patched[19], g.raw_patches[7], patches[7]);
    const uint16_t party_sent_before = g.party_sent;
    const uint16_t patch_sent_before = g.patch_sent;
    udsWirePoll(&sim.wire, ++sim.now);
    uint8_t trigger_party[TEST_PARTY_LENGTH], trigger_patches[TEST_PATCH_LENGTH];
    for (unsigned i = 0; i < TEST_PARTY_LENGTH; ++i) trigger_party[i] = trigger_party_byte((uint16_t)i);
    for (unsigned i = 0; i < TEST_PATCH_LENGTH; ++i) trigger_patches[i] = trigger_patch_byte((uint16_t)i);
    CHECK(contains_bytes(sim.out + table_out, sim.out_at - table_out, trigger_party, TEST_PARTY_LENGTH),
          "%s: the complete trigger party reaches the 3DS", player1 ? "P1" : "P2");
    const bool patch_sequence = contains_bytes(sim.out + table_out, sim.out_at - table_out,
                                                trigger_patches, TEST_PATCH_LENGTH);
    unsigned best_at = 0, best_length = 0, best_expected = 0, best_got = 0;
    if (!patch_sequence) {
        for (unsigned at = table_out; at < sim.out_at; ++at) {
            unsigned matched = 0;
            while (matched < TEST_PATCH_LENGTH && at + matched < sim.out_at &&
                   sim.out[at + matched] == trigger_patches[matched]) ++matched;
            if (matched > best_length) {
                best_length = matched;
                best_at = at;
                best_expected = matched < TEST_PATCH_LENGTH ? trigger_patches[matched] : 0;
                best_got = at + matched < sim.out_at ? sim.out[at + matched] : 0;
            }
        }
    }
    CHECK(patch_sequence,
          "%s: the complete trigger patch list reaches the 3DS (best %u at %u, %u/%02X, table %u, sent %u/%u)",
          player1 ? "P1" : "P2", best_length, best_at, best_got, best_expected, sim.out_at - table_out,
          party_sent_before, patch_sent_before);
    CHECK(sim.out_at > table_out && sim.out[sim.out_at - TEST_PATCH_LENGTH] == trigger_patch_byte(0),
          "%s: the tail sent to the 3DS is the language trigger patch block", player1 ? "P1" : "P2");
}

/* The Trade Center's table: the wrapper configures the controller again on every pass, and the 3DS is to get the Game Boy's own party. */
static void test_trade_center_party(bool player1)
{
    uint8_t normalized[TEST_PARTY_LENGTH], patched[TEST_PARTY_LENGTH], patches[TEST_PATCH_LENGTH], trigger[TEST_PARTY_LENGTH];
    sample_party(normalized);
    patch_party(normalized, patched, patches);
    static struct sim_wire sim;
    sim_init(&sim, UDS_WIRE_FAMILY_INTL, 0x00171010u);
    udsWireSetMaster(&sim.wire, player1);
    sim.wire.cable.firstUnit = player1 ? 0x00 : 0xEF;
    sim_push(&sim, sim.wire.cable.firstUnit);
    ++sim.now;
    udsWirePoll(&sim.wire, sim.now);
    (void)sim_exchange(&sim, 0x01, 1);
    sim.wire.cartPress = true;
    sim.wire.menuCart = 0xD4;
    kHook.menuDone(NULL, &sim.wire);
    gen1BattleConfigure(&sim.wire, true, 0x00171010u);
    CHECK(g.stage == GEN1_BATTLE_OFF, "%s: the Trade Center leaves the controller off", player1 ? "P1" : "P2");
    sim.wire.phase = UDS_WIRE_PASS;
    sim.wire.syncDone = true;
    const unsigned table_out = sim.out_at;
    sim_push_n(&sim, GEN1_FD, 8);
    for (unsigned i = 0; i < (player1 ? 10u : 9u); ++i) sim_push(&sim, (uint8_t)(0x20 + i));
    sim_push_n(&sim, GEN1_FD, 6);
    sim_push_bytes(&sim, patched, TEST_PARTY_LENGTH);
    sim_push_n(&sim, GEN1_FD, 5);
    sim_push_bytes(&sim, patches, TEST_PATCH_LENGTH);
    const unsigned sizes[] = {17, 424, 200};
    for (unsigned block = 0; block < 3; ++block) {
        unsigned tries = 0;
        while (sim_exchange(&sim, GEN1_FD, 2) != GEN1_FD && ++tries < 1000) gen1BattleConfigure(&sim.wire, true, 0x00171010u);
        for (unsigned i = 0; i < sizes[block]; ++i) {
            uint8_t physical;
            if (block == 0) physical = i < 7 ? GEN1_FD : (uint8_t)(0x21 + i - 7);
            else if (block == 1) physical = i < 6 ? GEN1_FD : patched[i - 6];
            else physical = i < 3 ? GEN1_FD : patches[i - 3];
            (void)sim_exchange(&sim, physical, 2);
            gen1BattleConfigure(&sim.wire, true, 0x00171010u);
        }
    }
    for (unsigned i = 0; i < TEST_PARTY_LENGTH; ++i) trigger[i] = trigger_party_byte((uint16_t)i);
    CHECK(contains_bytes(sim.out + table_out, sim.out_at - table_out, patched, TEST_PARTY_LENGTH - 3),
          "%s: the 3DS gets the Game Boy's party in the Trade Center", player1 ? "P1" : "P2");
    CHECK(!contains_bytes(sim.out + table_out, sim.out_at - table_out, trigger, 64),
          "%s: no battle party in the Trade Center", player1 ? "P1" : "P2");
    CHECK(sim.wire.phase != UDS_WIRE_RAW, "%s: the Trade Center stays on the wire's own exchange", player1 ? "P1" : "P2");
    sim.wire.menuCart = 0xD5;
    kHook.menuDone(NULL, &sim.wire);
    CHECK(g.stage == GEN1_BATTLE_WAITING, "%s: the Colosseum picked after a trade arms the controller", player1 ? "P1" : "P2");
}

/* The 3DS's player takes three minutes over a choice and its game sends nothing meanwhile: the choice still arrives. */
static void test_slow_player(int generation, uint8_t high, bool player1)
{
    static struct sim_wire sim;
    sim_init(&sim, UDS_WIRE_FAMILY_INTL, 0x00171010u);
    udsWireSetHook(&sim.wire, NULL);
    udsWireSetGeneration(&sim.wire, generation);
    udsWireSetMaster(&sim.wire, player1);
    sim.wire.cable.firstUnit = player1 ? 0x00 : 0xEF;
    sim_push(&sim, sim.wire.cable.firstUnit);
    ++sim.now;
    udsWirePoll(&sim.wire, sim.now);
    (void)sim_exchange(&sim, 0x01, 1);
    for (unsigned frame = 0; frame < 180000u / 17u; ++frame) (void)sim_exchange(&sim, high | 2, 16);
    CHECK(sim.wire.phase == UDS_WIRE_SYNC, "Gen %d %02X %s: the link waits for the 3DS's player (phase %d)", generation, high,
          player1 ? "P1" : "P2", sim.wire.phase);
    unsigned seen = 0;
    for (unsigned frame = 0; frame < 120; ++frame) {
        if (frame < 60) sim_push(&sim, high | 1);
        if (sim_exchange(&sim, high | 2, 16) == (high | 1)) ++seen;
    }
    CHECK(seen, "Gen %d %02X %s: the late choice reaches the Game Boy", generation, high, player1 ? "P1" : "P2");
}

static void test_board_hosted_menu_echo(void)
{
    struct sim_wire sim;
    sim_init(&sim, UDS_WIRE_FAMILY_INTL, 0x00171010u);
    udsWireSetMaster(&sim.wire, false);
    sim.wire.cable.firstUnit = 0xEF;

    /* The board is the Pia host and clocks the Game Boy.  The 3DS's
     * Start unit is discarded before its game stream begins. */
    sim_push(&sim, 0x01);
    ++sim.now;
    udsWirePoll(&sim.wire, sim.now);
    CHECK(sim.wire.phase == UDS_WIRE_ROLE && sim.wire.cable.firstUnit == 0xEF &&
              sim.wire.cable.discardFirst,
          "board host: the link opens and waits to discard the 3DS Start");
    ++sim.now;
    udsWirePoll(&sim.wire, sim.now);
    CHECK(!sim.wire.cable.discardFirst,
          "board host: the 3DS Start is discarded before its game stream");

    /* This is the wire's replay of the Game Boy's receptionist sequence. */
    udsWireExchanged(&sim.wire, sim.now, 0x01);
    udsWireExchanged(&sim.wire, sim.now, 0x00);
    udsWireExchanged(&sim.wire, sim.now, 0x60);
    for (unsigned i = 0; i < UDS_WIRE_LOOP3_ZEROS; ++i) {
        udsWireExchanged(&sim.wire, sim.now, 0x00);
    }
    CHECK(sim.wire.phase == UDS_WIRE_SYNC && sim.wire.syncPart == UDS_WIRE_SYNC_DONE &&
              !sim.wire.syncDone,
          "board host: the replayed receptionist sequence waits for the 3DS sync");

    sim_push_n(&sim, 0x60, 12);
    udsWirePoll(&sim.wire, sim.now);
    sim.now += UDS_CABLE_SYNC_TAIL_QUIET_MS + 1;
    udsWirePoll(&sim.wire, sim.now);
    CHECK(sim.wire.syncDone, "board host: the 3DS sync completes");

    const unsigned menu_out = sim.out_at;
    udsWireExchanged(&sim.wire, sim.now, 0xD0);
    for (unsigned i = 0; i + 1 < UDS_WIRE_MENU_AHEAD; ++i) {
        udsWireExchanged(&sim.wire, sim.now, 0xD1);
    }
    CHECK(sim.wire.readDebt == UDS_WIRE_MENU_AHEAD,
          "board host: the menu fills the send-ahead window (%u owed)", sim.wire.readDebt);

    const unsigned selection_out = sim.out_at;
    udsWireExchanged(&sim.wire, sim.now, 0xD5);
    CHECK(sim.wire.readDebt == UDS_WIRE_MENU_AHEAD + 1 &&
              sim.out_at > selection_out && sim.out[selection_out] == 0xD5,
          "board host: a Colosseum press still reaches the 3DS with its window full (%u owed, %02X out)",
          sim.wire.readDebt, sim.out_at > selection_out ? sim.out[selection_out] : 0);

    /* The GB leaves its menu once its local A press is accepted, while a
     * queued run of the 3DS's unpressed D0 menu units is still arriving.  The
     * echo has to answer all but the one unit that paid the sent-unit debt;
     * the following sync must not consume the rest as its own units. */
    enum { QUEUED_MENU_UNITS = 32 };
    sim_push_n(&sim, 0xD0, QUEUED_MENU_UNITS);
    const unsigned echo_out = sim.out_at;
    udsWireExchanged(&sim.wire, sim.now, 0x60);
    CHECK(sim.wire.readDebt == 1 && sim.out_at == echo_out + 1 && sim.out[echo_out] == 0xD5,
          "board host: leaving the menu sends the extra D5 choice (%u owed, %02X out)",
          sim.wire.readDebt, sim.out_at > echo_out ? sim.out[echo_out] : 0);
    ++sim.now;
    udsWirePoll(&sim.wire, sim.now);

    unsigned d5_out = 0;
    for (unsigned i = menu_out; i < sim.out_at; ++i) {
        if (sim.out[i] == 0xD5) ++d5_out;
    }
    CHECK(sim.wire.cable.echoActive && sim.wire.cable.echoByte == 0xD5 &&
              sim.wire.cable.echoCount == QUEUED_MENU_UNITS - (UDS_WIRE_MENU_AHEAD + 2) &&
              d5_out == QUEUED_MENU_UNITS - UDS_WIRE_MENU_AHEAD,
          "board host: the 3DS's queued menu units are all answered with D5 (%u echoed, %u D5 sent)",
          sim.wire.cable.echoCount, d5_out);
    CHECK(sim.wire.cable.syncRecvN == 0,
          "board host: the following sync does not consume the 3DS's menu units (%u consumed)",
          sim.wire.cable.syncRecvN);
}

/* The next table's blocks are placed by the units sent and received: a payload's units and the answers to them, the ones that come
 * late included, leave the two counts as far apart as they were. */
static void test_raw_units_are_counted(void)
{
    enum { PAYLOAD_UNITS = 11000, LATE_ANSWERS = 64 };
    static struct sim_wire sim;
    sim_init(&sim, UDS_WIRE_FAMILY_INTL, 0x00171010u);
    udsWireSetHook(&sim.wire, NULL);
    udsWireSetMaster(&sim.wire, true);
    sim.wire.cable.firstUnit = 0x00;
    sim_push(&sim, 0x00);
    ++sim.now;
    udsWirePoll(&sim.wire, sim.now);
    CHECK(sim_exchange(&sim, 0x01, 1) == 0x02, "raw units: the link is up");
    udsWireSetRawAfterBlocks(&sim.wire, true);
    sim.wire.phase = UDS_WIRE_RAW;
    const long lead = (long)sim.wire.sentUnits - (long)sim.wire.recvUnits;
    const unsigned first = sim.wire.sentUnits;
    for (unsigned i = 0; i < PAYLOAD_UNITS; ++i) {
        udsWireExchanged(&sim.wire, ++sim.now, 0x55);
        if (i >= LATE_ANSWERS) sim_push(&sim, GEN1_NO_DATA);
        if (i == PAYLOAD_UNITS / 2) udsWireRawClear(&sim.wire);
        udsWirePoll(&sim.wire, sim.now);
    }
    CHECK(sim.wire.sentUnits - first == PAYLOAD_UNITS, "raw units: the payload goes out (%u units)", sim.wire.sentUnits - first);
    udsWireSetRawAfterBlocks(&sim.wire, false);
    sim_push_n(&sim, GEN1_NO_DATA, LATE_ANSWERS);
    uint8_t unit = 0;
    enum UDSWirePeek peeked = udsWirePeek(&sim.wire, 0x60, true, &unit);
    sim_push(&sim, 0x61);
    for (unsigned i = 0; i < 4 && peeked != UDS_WIRE_PEEK_LEFT; ++i) peeked = udsWirePeek(&sim.wire, 0x60, true, &unit);
    CHECK(peeked == UDS_WIRE_PEEK_LEFT && unit == 0x61, "raw units: the battle's first action comes after them (%d, %02X)", peeked, unit);
    /* The late answers were each answered in turn, and the action waits on the port */
    const long after = (long)sim.wire.sentUnits - (long)sim.wire.recvUnits;
    CHECK(after == lead + LATE_ANSWERS, "raw units: the counts moved apart by %ld, not by the %d answers sent", after - lead, LATE_ANSWERS);
}

static void test_raw_boundary_truncation(void)
{
    const Gen1VcProfile *profile = find_profile("red_en", NULL);
    CHECK(profile != NULL, "red_en exists for the truncated-table boundary");
    if (!profile) return;

    uint8_t normalized[TEST_PARTY_LENGTH], patched[TEST_PARTY_LENGTH], patches[TEST_PATCH_LENGTH];
    sample_party(normalized);
    patch_party(normalized, patched, patches);
    const unsigned cutoff = TEST_PATCH_LENGTH - 3;
    unsigned terminators = 0;
    for (unsigned at = 7; at < cutoff; ++at) {
        if (patches[at] == 0xFF) ++terminators;
    }
    CHECK(terminators >= 2, "the truncation keeps both patch-list terminators (found %u)", terminators);

    struct sim_wire sim;
    sim_init(&sim, UDS_WIRE_FAMILY_INTL, 0x00171010u);
    udsWireSetMaster(&sim.wire, true);
    sim.wire.cable.firstUnit = 0x00;
    sim_push(&sim, 0x00);
    ++sim.now;
    udsWirePoll(&sim.wire, sim.now);
    CHECK(sim_exchange(&sim, 0x01, 1) == 0x02 && sim.wire.phase == UDS_WIRE_IDLE,
          "P1: the standalone wire completes the role handshake before the truncated table");
    sim.wire.cartPress = true;
    sim.wire.menuCart = 0xD5;
    kHook.menuDone(NULL, &sim.wire);

    const uint8_t random[10] = {0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2A};
    kHook.passByte(NULL, &sim.wire, sim.now, GEN1_FD);
    for (unsigned i = 0; i < sizeof(random); ++i) {
        kHook.passByte(NULL, &sim.wire, sim.now, random[i]);
        CHECK(test_table_byte(&sim, 0, random[i]) == random[i], "truncated table passes random byte %u", i);
    }
    for (unsigned i = 0; i < 6; ++i) kHook.passByte(NULL, &sim.wire, sim.now, GEN1_FD);
    for (unsigned i = 0; i < TEST_PARTY_LENGTH; ++i) {
        kHook.passByte(NULL, &sim.wire, sim.now, patched[i]);
        CHECK(test_table_byte(&sim, 1, patched[i]) == trigger_party_byte((uint16_t)i),
              "truncated table replaces party byte %u", i);
    }
    for (unsigned i = 0; i < 3; ++i) {
        kHook.passByte(NULL, &sim.wire, sim.now, GEN1_FD);
        CHECK(test_table_byte(&sim, 2, GEN1_FD) == GEN1_FD, "truncated table passes patch preamble %u", i);
    }
    for (unsigned i = 0; i < cutoff; ++i) {
        kHook.passByte(NULL, &sim.wire, sim.now, patches[i]);
        CHECK(test_table_byte(&sim, 2, patches[i]) == trigger_patch_byte((uint16_t)i),
              "truncated table replaces patch byte %u", i);
    }
    CHECK(g.rng_at == 10 && g.party_at == TEST_PARTY_LENGTH && g.patch_at == cutoff &&
              g.capture_phase == CAPTURE_PATCH && !capture_is_complete(),
          "the physical Game Boy stops before the final three patch padding bytes");

    sim.out_at = 0;
    sim.wire.phase = UDS_WIRE_RAW;
    sim.wire.rawSent = sim.wire.rawReceived = 0;
    udsWirePoll(&sim.wire, ++sim.now);
    CHECK(capture_is_complete() && g.patch_at == TEST_PATCH_LENGTH,
          "the raw boundary fills the three missing patch padding bytes");
    bool padding_zero = true;
    for (unsigned at = cutoff; at < TEST_PATCH_LENGTH; ++at) {
        if (g.raw_patches[at]) padding_zero = false;
    }
    CHECK(padding_zero, "the filled patch tail is zero padding");
    CHECK(g.party_sent == TEST_PARTY_LENGTH && g.patch_sent == TEST_PATCH_LENGTH,
          "the raw boundary emits the rest of the language trigger (party %u, patches %u)",
          g.party_sent, g.patch_sent);
    uint8_t tail[TEST_PATCH_LENGTH];
    const unsigned tail_length = TEST_PATCH_LENGTH - cutoff;
    for (unsigned i = 0; i < tail_length; ++i) tail[i] = trigger_patch_byte((uint16_t)(cutoff + i));
    CHECK(sim.out_at == tail_length && !memcmp(sim.out, tail, tail_length),
          "the raw boundary sends the missing trigger patch bytes (%u sent)", sim.out_at);
    CHECK(g.stage == GEN1_BATTLE_RAW && g.step == STEP_WAIT_LOADER,
          "the trigger hands the raw stream to the VC loader");

    uint8_t enemy[TEST_PARTY_LENGTH], expected[SIM_UNITS];
    const uint16_t enemy_length = expected_enemy_party(profile, normalized, enemy);
    const unsigned expected_length = expected_stream(profile, enemy, enemy_length, random, sizeof(random), false, expected);
    const unsigned loader_start = sim.out_at;
    sim.ack_pushed = false;
    sim_push(&sim, 0xFF);
    for (unsigned pass = 0; pass < 50000 && g.stage != GEN1_BATTLE_DONE && g.stage != GEN1_BATTLE_FAILED; ++pass) {
        const unsigned before = sim.out_at;
        ++sim.now;
        udsWireExchanged(&sim.wire, sim.now, GEN1_BATTLE_ACTION);
        CHECK(sim.out_at == before, "the truncated capture keeps physical clocks out of the VC stream");
        udsWirePoll(&sim.wire, sim.now);
        const unsigned sent = sim.out_at - before;
        sim_push_n(&sim, GEN1_NO_DATA, sent);

        if (g.waiting_write && g.command_at == g.command_length && !g.status_seen && !sim.ack_pushed) {
            sim_push(&sim, 0);
            sim_push(&sim, (uint8_t)g.command.sum);
            sim_push(&sim, (uint8_t)(g.command.sum >> 8));
            sim_push(&sim, 0);
            sim.ack_pushed = true;
        }
        if (g.command.kind == CMD_READ_DATA && g.command_at == g.command_length &&
            !g.read_seen && !sim.ack_pushed) {
            const uint8_t length = (uint8_t)g.command.length;
            sim_push(&sim, 2);
            sim_push(&sim, (uint8_t)g.command.address);
            sim_push(&sim, (uint8_t)(g.command.address >> 8));
            sim_push(&sim, length);
            if (g.step == STEP_CHECKSUM_READ) {
                sim_push(&sim, (uint8_t)(profile->checksum >> 8));
                sim_push(&sim, (uint8_t)(profile->checksum >> 8));
                sim_push(&sim, (uint8_t)profile->checksum);
            } else {
                sim_push(&sim, 0xF0);
                sim_push(&sim, 0xF0);
            }
            sim.ack_pushed = true;
        }
        if (!g.waiting_write || g.status_seen || g.read_seen || !g.command.kind ||
            g.command_at < g.command_length) {
            sim.ack_pushed = false;
        }
    }
    CHECK(g.stage == GEN1_BATTLE_DONE, "the raw-boundary handoff installs the VC payload (stage %d, step %d)",
          (int)g.stage, (int)g.step);
    CHECK(sim.out_at - loader_start == expected_length &&
              !memcmp(sim.out + loader_start, expected, expected_length),
          "the raw-boundary handoff then emits the exact VC loader stream (%u/%u bytes)",
          sim.out_at - loader_start, expected_length);
}

static void test_loader_ready_after_long_intro(void)
{
    struct sim_wire sim;
    sim_init(&sim, UDS_WIRE_FAMILY_INTL, 0x00171010u);
    sim.wire.phase = UDS_WIRE_RAW;
    g.stage = GEN1_BATTLE_OFF;
    g.reply_length = 0;

    sim_push_n(&sim, GEN1_NO_DATA, 180);
    sim_push(&sim, 0xFF);
    udsWirePoll(&sim.wire, ++sim.now);
    drain_replies(&sim.wire);
    CHECK(g.reply_length == sizeof(g.replies) && g.replies[g.reply_length - 1] == 0xFF,
          "the reply window keeps the newest loader byte");

    g.reply_length = 0;
    g.stage = GEN1_BATTLE_RAW;
    g.step = STEP_WAIT_LOADER;
    g.loader_started_ms = sim.now;
    sim_push_n(&sim, GEN1_NO_DATA, 180);
    sim_push(&sim, 0xFF);
    udsWirePoll(&sim.wire, ++sim.now);
    CHECK(g.step == STEP_LOADER,
          "the loader ready byte is retained after 180 idle replies (step %d, replies %u)",
          (int)g.step, g.reply_length);

    sim_init(&sim, UDS_WIRE_FAMILY_INTL, 0x00171010u);
    sim.wire.phase = UDS_WIRE_RAW;
    g.stage = GEN1_BATTLE_RAW;
    g.step = STEP_WAIT_LOADER;
    g.loader_started_ms = sim.now;
    g.reply_length = 0;
    udsWirePoll(&sim.wire, ++sim.now);
    CHECK(udsWireRawOutstanding(&sim.wire) == GEN1_LOADER_WINDOW,
          "the loader wait keeps one idle FE unit in flight (%u)",
          udsWireRawOutstanding(&sim.wire));
}

static void test_read_phase_waits_for_settle(void)
{
    const Gen1VcProfile *profile = find_profile("red_en", NULL);
    CHECK(profile != NULL, "red_en exists for raw phase settling");
    if (!profile) return;

    struct sim_wire sim;
    sim_init(&sim, UDS_WIRE_FAMILY_INTL, 0x00171010u);
    sim.wire.phase = UDS_WIRE_RAW;
    g.stage = GEN1_BATTLE_RAW;
    g.step = STEP_CHECKSUM_COMMAND;
    g.profile = profile;
    g.reply_length = 0;
    begin_command(&sim.wire);

    for (unsigned pass = 0; pass < 2000 && !g.phase_settled && g.stage != GEN1_BATTLE_FAILED; ++pass) {
        const unsigned before = sim.out_at;
        ++sim.now;
        udsWirePoll(&sim.wire, sim.now);
        sim_push_n(&sim, GEN1_NO_DATA, sim.out_at - before);
    }
    CHECK(g.phase_settled && g.step == STEP_CHECKSUM_COMMAND,
          "the checksum command waits for its outstanding units before advancing");
    const unsigned command_output = sim.out_at;
    sim.now += GEN1_SETTLE_MS - 1;
    udsWirePoll(&sim.wire, sim.now);
    CHECK(g.step == STEP_CHECKSUM_COMMAND && sim.out_at == command_output,
          "the checksum read preamble is held during the phase settle");

    ++sim.now;
    udsWirePoll(&sim.wire, sim.now);
    CHECK(g.step == STEP_CHECKSUM_READ,
          "the checksum command advances only after the full settle");
    const unsigned read_output = sim.out_at;
    ++sim.now;
    udsWirePoll(&sim.wire, sim.now);
    CHECK(sim.out_at > read_output && sim.out[read_output] == GEN1_FD,
          "the checksum read phase begins after the command has settled");
}

static void test_shifted_setup_read_fallback(void)
{
    const Gen1VcProfile *profile = find_profile("yellow_en", NULL);
    CHECK(profile != NULL, "yellow_en exists for shifted setup reads");
    if (!profile) return;

    struct sim_wire sim;
    sim_init(&sim, UDS_WIRE_FAMILY_INTL, 0x00171210u);
    g.step = STEP_READY_READ;
    memset(&g.command, 0, sizeof(g.command));
    g.command.kind = CMD_READ_DATA;
    g.command.address = profile->setup_map_address;
    g.command.length = 1;
    g.reply_length = 0;
    g.read_length = 0;
    g.read_seen = false;
    const uint8_t shifted[] = {0xFE, 0x00, 0xFE, 0xF0, 0xF0, 0xFE};
    memcpy(g.replies, shifted, sizeof(shifted));
    g.reply_length = sizeof(shifted);

    CHECK(read_expected(), "a shifted setup reply still proves the loader returned to the map");
    CHECK(g.read_seen && g.read_length == 1 && g.read_value[0] == 0xF0,
          "the shifted setup reply resolves to 0xF0");
}

static void test_stalled_read_times_out(void)
{
    const Gen1VcProfile *profile = find_profile("yellow_en", NULL);
    CHECK(profile != NULL, "yellow_en exists for stalled setup reads");
    if (!profile) return;

    struct sim_wire sim;
    sim_init(&sim, UDS_WIRE_FAMILY_INTL, 0x00171210u);
    sim.wire.phase = UDS_WIRE_RAW;
    g.stage = GEN1_BATTLE_RAW;
    g.step = STEP_READY_READ;
    g.attempt = 1;
    g.profile = profile;
    g.reply_length = 0;
    begin_command(&sim.wire);
    for (unsigned pass = 0; pass < 2000 && !g.phase_settled && g.stage != GEN1_BATTLE_FAILED; ++pass) {
        const unsigned before = sim.out_at;
        ++sim.now;
        udsWirePoll(&sim.wire, sim.now);
        sim_push_n(&sim, GEN1_NO_DATA, sim.out_at - before);
    }
    CHECK(g.phase_settled && g.stage != GEN1_BATTLE_FAILED,
          "the setup read phase settles after all of its units return");
    unsigned reads = 1;
    enum payload_step step = g.step;
    for (unsigned pass = 0; pass < 10000 && g.stage != GEN1_BATTLE_FAILED; ++pass) {
        const unsigned before = sim.out_at;
        udsWirePoll(&sim.wire, ++sim.now);
        sim_push_n(&sim, GEN1_NO_DATA, sim.out_at - before);
        if (g.step == STEP_READY_READ && step != STEP_READY_READ) ++reads;
        step = g.step;
    }
    CHECK(g.stage == GEN1_BATTLE_FAILED && reads == GEN1_LOADER_ATTEMPTS,
          "a setup read that never produces a value ends the load after %u tries (stage %d, %u reads)",
          GEN1_LOADER_ATTEMPTS, (int)g.stage, reads);
}

/* A load whose units are all answered, with one phase that arrives damaged a number of times: a block's sum is wrong, or the answer to
 * a read does not come. */
struct damaged_phase {
    enum payload_step step;
    uint8_t overlay_index;
    uint16_t write_at;
    unsigned times;
    unsigned seen;
    unsigned ends[8]; /* where each sending of the phase ends in the output */
    uint16_t length;
};

static void run_damaged_load(struct sim_wire *sim, const Gen1VcProfile *profile, const uint8_t party[TEST_PARTY_LENGTH],
                             struct damaged_phase *phases, unsigned count)
{
    sim_init(sim, UDS_WIRE_FAMILY_INTL, ((uint32_t)profile->title_id << 8) | 0x10u);
    udsWireSetMaster(&sim->wire, true);
    sim->wire.cartPress = true;
    sim->wire.menuCart = 0xD5;
    kHook.menuDone(NULL, &sim->wire);
    memcpy(g.raw_party, party, TEST_PARTY_LENGTH);
    g.rng_at = GEN1_RNG_LIST_LENGTH;
    g.party_at = g.party_sent = TEST_PARTY_LENGTH;
    g.patch_at = g.patch_sent = TEST_PATCH_LENGTH;
    g.capture_phase = CAPTURE_DONE;
    sim->wire.phase = UDS_WIRE_RAW;
    sim_push(sim, 0xFF);
    bool answered = false;
    for (unsigned pass = 0; pass < 50000 && g.stage != GEN1_BATTLE_DONE && g.stage != GEN1_BATTLE_FAILED; ++pass) {
        const unsigned before = sim->out_at;
        udsWirePoll(&sim->wire, ++sim->now);
        sim_push_n(sim, GEN1_NO_DATA, sim->out_at - before);
        const bool answers = g.waiting_write || g.command.kind == CMD_READ_DATA;
        if (!answers || g.command_at < g.command_length) {
            answered = false;
            continue;
        }
        if (answered) continue;
        answered = true;
        bool damaged = false;
        for (unsigned i = 0; i < count; ++i) {
            struct damaged_phase *phase = &phases[i];
            if (g.step != phase->step) continue;
            if (g.step == STEP_PAGE_WRITE && (g.overlay_index != phase->overlay_index || g.write_at != phase->write_at)) continue;
            if (phase->seen < sizeof(phase->ends) / sizeof(phase->ends[0])) phase->ends[phase->seen] = sim->out_at;
            phase->length = g.command_length;
            damaged = phase->seen++ < phase->times;
        }
        if (g.waiting_write) {
            const uint16_t sum = (uint16_t)(g.command.sum + (damaged ? 0x55 : 0));
            const uint8_t status[] = {0, (uint8_t)sum, (uint8_t)(sum >> 8), 0};
            sim_push_bytes(sim, status, sizeof(status));
        } else if (!damaged) {
            const bool checksum = g.step == STEP_CHECKSUM_READ;
            const uint8_t high = checksum ? (uint8_t)(profile->checksum >> 8) : 0xF0;
            const uint8_t reply[] = {2, (uint8_t)g.command.address, (uint8_t)(g.command.address >> 8), (uint8_t)g.command.length,
                                     high, high, checksum ? (uint8_t)profile->checksum : (uint8_t)GEN1_NO_DATA};
            sim_push_bytes(sim, reply, sizeof(reply));
        }
    }
}

static void test_damaged_blocks(void)
{
    const Gen1VcProfile *profile = find_profile("yellow_en", NULL);
    CHECK(profile != NULL, "yellow_en exists for damaged blocks");
    if (!profile) return;
    uint8_t party[TEST_PARTY_LENGTH];
    static uint8_t lead[128], clean[SIM_UNITS];
    static struct sim_wire sim;
    sample_party(party);
    run_damaged_load(&sim, profile, party, NULL, 0);
    CHECK(g.stage == GEN1_BATTLE_DONE, "a load without damage installs");
    const unsigned clean_length = sim.out_at;
    memcpy(clean, sim.out, clean_length);

    struct {
        const char *name;
        struct damaged_phase phase;
    } cases[] = {
        {"the party", {.step = STEP_PARTY, .times = 1}},
        {"the first block of a page", {.step = STEP_PAGE_WRITE, .overlay_index = 0, .times = 1}},
        {"a later block of a page", {.step = STEP_PAGE_WRITE, .overlay_index = 1, .write_at = GEN1_WRITE_CHUNK, .times = 2}},
        {"the launcher", {.step = STEP_LAUNCH, .times = 4}},
        {"the checksum read", {.step = STEP_CHECKSUM_READ, .times = 1}},
        {"the read after the setup", {.step = STEP_READY_READ, .times = 3}},
    };
    for (unsigned i = 0; i < sizeof(cases) / sizeof(cases[0]); ++i) {
        struct damaged_phase *phase = &cases[i].phase;
        unsigned lead_length = 0;
        if (phase->step == STEP_PAGE_WRITE) {
            CHECK(profile->overlay_banks[phase->overlay_index].length > phase->write_at, "%s exists", cases[i].name);
            lead_length = ref_select(lead, 0, profile->overlay_banks[phase->overlay_index].bank);
        } else if (phase->step == STEP_CHECKSUM_READ || phase->step == STEP_READY_READ) {
            const bool checksum = phase->step == STEP_CHECKSUM_READ;
            uint8_t whole[128];
            (void)ref_read(whole, 0, checksum ? 0x014E : profile->setup_map_address, checksum ? 2 : 1);
            lead_length = GEN1_READ_GAP + 6u;
            memcpy(lead, whole, lead_length);
        }
        run_damaged_load(&sim, profile, party, phase, 1);
        CHECK(g.stage == GEN1_BATTLE_DONE && phase->seen == phase->times + 1,
              "%s arrives damaged %u times and still installs (stage %d, sent %u times)", cases[i].name, phase->times,
              (int)g.stage, phase->seen);
        if (g.stage != GEN1_BATTLE_DONE || phase->seen != phase->times + 1) continue;
        const unsigned again = lead_length + phase->length;
        bool repeats = true;
        for (unsigned n = 1; n < phase->seen; ++n) {
            const unsigned end = phase->ends[n - 1];
            if (phase->ends[n] - end != again || memcmp(sim.out + end, lead, lead_length) ||
                memcmp(sim.out + end + lead_length, sim.out + phase->ends[0] - phase->length, phase->length)) repeats = false;
        }
        CHECK(repeats, "%s goes again whole, with the command that leads to it", cases[i].name);
        const unsigned first = phase->ends[0], last = phase->ends[phase->seen - 1];
        CHECK(sim.out_at == clean_length + phase->times * again && !memcmp(sim.out, clean, first) &&
                  !memcmp(sim.out + last, clean + first, clean_length - first),
              "%s is the only thing sent again (%u units, %u without damage)", cases[i].name, sim.out_at, clean_length);
    }

    struct damaged_phase several[] = {
        {.step = STEP_RNG_LIST, .times = GEN1_LOADER_ATTEMPTS - 1},
        {.step = STEP_PAGE_WRITE, .overlay_index = 0, .times = GEN1_LOADER_ATTEMPTS - 1},
        {.step = STEP_PAGE_WRITE, .overlay_index = 0, .write_at = GEN1_WRITE_CHUNK, .times = GEN1_LOADER_ATTEMPTS - 1},
        {.step = STEP_RUNTIME, .times = GEN1_LOADER_ATTEMPTS - 1},
    };
    run_damaged_load(&sim, profile, party, several, sizeof(several) / sizeof(several[0]));
    CHECK(g.stage == GEN1_BATTLE_DONE, "each block has its own tries (stage %d, step %d)", (int)g.stage, (int)g.step);

    struct damaged_phase lost = {.step = STEP_PAGE_WRITE, .overlay_index = 1, .times = 100};
    run_damaged_load(&sim, profile, party, &lost, 1);
    CHECK(g.stage == GEN1_BATTLE_FAILED && lost.seen == GEN1_LOADER_ATTEMPTS,
          "a block that never arrives ends the load after %u tries (stage %d, sent %u times)", GEN1_LOADER_ATTEMPTS,
          (int)g.stage, lost.seen);
}

static void test_rematch_and_cancel(void)
{
    struct sim_wire sim;
    sim_init(&sim, UDS_WIRE_FAMILY_INTL, 0x00171010u);
    g.stage = GEN1_BATTLE_DONE;
    g.rng_at = 7;
    g.party_at = 99;
    sim.wire.cartPress = true;
    sim.wire.menuCart = 0xD5;
    kHook.menuDone(NULL, &sim.wire);
    CHECK(g.stage == GEN1_BATTLE_WAITING && sim.wire.rawAfterBlocks &&
              g.rng_at == 0 && g.party_at == 0,
          "a rematch re-arms raw mode and clears the previous table capture");
    sim.wire.menuCart = 0xD4;
    kHook.menuDone(NULL, &sim.wire);
    CHECK(g.stage == GEN1_BATTLE_OFF && !sim.wire.rawAfterBlocks,
          "choosing the Trade Center leaves the normal wire untouched");

    // After the first battle the games return to the same room. Sitting at
    // the table again begins with a fresh 6x sync, without another room-menu
    // choice, so the controller has to re-arm on that sync itself.
    struct sim_wire again;
    sim_init(&again, UDS_WIRE_FAMILY_INTL, 0x00171010u);
    udsWireSetMaster(&again.wire, true);
    again.wire.phase = UDS_WIRE_IDLE;
    again.wire.postRawDrain = false;
    g.stage = GEN1_BATTLE_DONE;
    g.rng_at = 7;
    g.party_at = 99;

    kHook.exchanged(NULL, &again.wire, again.now, 0x80);
    CHECK(g.stage == GEN1_BATTLE_DONE && !again.wire.rawAfterBlocks,
          "an ordinary battle turn does not re-arm the Colosseum capture");

    sim_init(&again, UDS_WIRE_FAMILY_INTL, 0x00171010u);
    udsWireSetMaster(&again.wire, true);
    again.wire.phase = UDS_WIRE_IDLE;
    again.wire.postRawDrain = false;
    g.stage = GEN1_BATTLE_DONE;
    g.rng_at = 7;
    g.party_at = 99;
    kHook.exchanged(NULL, &again.wire, again.now, 0x60);
    CHECK(g.stage == GEN1_BATTLE_DONE && !again.wire.rawAfterBlocks,
          "a 6x battle action does not re-arm the Colosseum capture");
    kHook.exchanged(NULL, &again.wire, again.now, 0xFD);
    CHECK(g.stage == GEN1_BATTLE_WAITING && again.wire.rawAfterBlocks && !g.vc_p1
              && g.rng_at == 0 && g.party_at == 0,
          "the next table block preamble re-arms a same-room rematch");
}

static void test_raw_profile(const char *id, const uint8_t normalized[TEST_PARTY_LENGTH], bool game_boy_p1)
{
    const char *role = game_boy_p1 ? "GB P1 / VC P2" : "GB P2 / VC P1";
    const Gen1VcProfile *profile = find_profile(id, NULL);
    CHECK(profile != NULL, "%s (%s) exists for the raw payload", id, role);
    if (!profile) return;
    const int family = profile->language == GEN1_LANGUAGE_JA ? UDS_WIRE_FAMILY_JP : UDS_WIRE_FAMILY_INTL;
    uint32_t comm_id = ((uint32_t)profile->title_id << 8) | 0x10u;
    struct sim_wire sim;
    sim_init(&sim, family, comm_id);
    udsWireSetMaster(&sim.wire, game_boy_p1);
    sim.wire.cartPress = true;
    sim.wire.menuCart = 0xD5;
    kHook.menuDone(NULL, &sim.wire);
    CHECK(g.vc_p1 == !game_boy_p1, "%s (%s): role selected", id, role);

    uint8_t patched[TEST_PARTY_LENGTH], patches[TEST_PATCH_LENGTH], device[TEST_PARTY_LENGTH];
    patch_party(normalized, patched, patches);
    const uint16_t device_length = family == UDS_WIRE_FAMILY_JP ? compact_party(patched, device)
                                                                : (memcpy(device, patched, TEST_PARTY_LENGTH), TEST_PARTY_LENGTH);
    const uint8_t random[10] = {0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2A};
    if (g.vc_p1) {
        kHook.hostByte(NULL, &sim.wire, sim.now, GEN1_FD);
        for (unsigned i = 0; i < 9; ++i) kHook.hostByte(NULL, &sim.wire, sim.now, random[i]);
    }
    kHook.passByte(NULL, &sim.wire, sim.now, GEN1_FD);
    for (unsigned i = 0; i < 10; ++i) kHook.passByte(NULL, &sim.wire, sim.now, random[i]);
    for (unsigned i = 0; i < 6; ++i) kHook.passByte(NULL, &sim.wire, sim.now, GEN1_FD);
    for (unsigned i = 0; i < device_length; ++i) {
        kHook.passByte(NULL, &sim.wire, sim.now, device[i]);
        (void)test_table_byte(&sim, 1, device[i]);
    }
    for (unsigned i = 0; i < 3; ++i) kHook.passByte(NULL, &sim.wire, sim.now, GEN1_FD);
    for (unsigned i = 0; i < TEST_PATCH_LENGTH; ++i) {
        kHook.passByte(NULL, &sim.wire, sim.now, patches[i]);
        (void)test_table_byte(&sim, 2, patches[i]);
    }
    uint8_t enemy[TEST_PARTY_LENGTH];
    const uint16_t enemy_length = expected_enemy_party(profile, normalized, enemy);
    uint8_t expected[SIM_UNITS];
    const uint8_t *shared_rng = g.vc_p1 ? g.vc_rng_list : random;
    const uint8_t shared_rng_length = g.vc_p1 ? g.vc_rng_at : (uint8_t)sizeof(random);
    const unsigned expected_length = expected_stream(profile, enemy, enemy_length, shared_rng, shared_rng_length, g.vc_p1, expected);

    sim.out_at = 0;
    sim.wire.phase = UDS_WIRE_RAW;
    g.stage = GEN1_BATTLE_WAITING;
    g.step = STEP_WAIT_LOADER;
    g.loader_started_ms = sim.now;
    g.profile = NULL;
    sim_push(&sim, 0xFF);
    for (unsigned pass = 0; pass < 50000 && g.stage != GEN1_BATTLE_DONE && g.stage != GEN1_BATTLE_FAILED; ++pass) {
        const unsigned before = sim.out_at;
        const bool launching = g.step == STEP_LAUNCH_EXEC;
        ++sim.now;
        udsWireExchanged(&sim.wire, sim.now, GEN1_BATTLE_ACTION);
        CHECK(sim.out_at == before, "%s (%s) keeps physical clocks out of the VC raw stream", id, role);
        udsWirePoll(&sim.wire, sim.now);
        const unsigned sent = sim.out_at - before;
        /* Executing the launcher transfers control into the battle; the loader
         * never sends a reply for the final command unit. */
        const bool launch_complete = launching && g.command_at == g.command_length;
        sim_push_n(&sim, GEN1_NO_DATA, sent - (launch_complete && sent ? 1u : 0u));

        if (g.waiting_write && g.command_at == g.command_length && !g.status_seen && !sim.ack_pushed) {
            sim_push(&sim, 0);
            sim_push(&sim, (uint8_t)g.command.sum);
            sim_push(&sim, (uint8_t)(g.command.sum >> 8));
            sim_push(&sim, 0);
            sim.ack_pushed = true;
        }
        if (g.command.kind == CMD_READ_DATA && g.command_at == g.command_length && !g.read_seen && !sim.ack_pushed) {
            const uint8_t length = (uint8_t)g.command.length;
            sim_push(&sim, 2);
            sim_push(&sim, (uint8_t)g.command.address);
            sim_push(&sim, (uint8_t)(g.command.address >> 8));
            sim_push(&sim, length);
            if (g.step == STEP_CHECKSUM_READ) {
                sim_push(&sim, (uint8_t)(profile->checksum >> 8));
                sim_push(&sim, (uint8_t)(profile->checksum >> 8));
                sim_push(&sim, (uint8_t)profile->checksum);
            } else {
                sim_push(&sim, 0xF0);
                sim_push(&sim, 0xF0);
            }
            sim.ack_pushed = true;
        }
        if (!g.waiting_write || g.status_seen || g.read_seen || !g.command.kind ||
            g.command_at < g.command_length) {
            sim.ack_pushed = false;
        }
    }
    CHECK(g.stage == GEN1_BATTLE_DONE, "%s (%s) reaches the launch (stage %d, step %d)",
          id, role, (int)g.stage, (int)g.step);
    CHECK(sim.out_at == expected_length && !memcmp(sim.out, expected, expected_length),
          "%s (%s) emits the exact VC loader stream (%u/%u bytes)",
          id, role, sim.out_at, expected_length);
    if (sim.out_at == expected_length && memcmp(sim.out, expected, expected_length)) {
        unsigned at = 0;
        while (at < expected_length && sim.out[at] == expected[at]) ++at;
            CHECK(false, "%s (%s) first stream mismatch at %u: %02X/%02X",
                  id, role, at, sim.out[at], expected[at]);
    }
    CHECK(!memcmp(g.raw_party, enemy, enemy_length) && g.enemy_party_length == enemy_length,
          "%s (%s) writes the normalized Game Boy party", id, role);

    sim_push(&sim, GEN1_BATTLE_ACTION);
    ++sim.now;
    udsWirePoll(&sim.wire, sim.now);
    CHECK(!sim.wire.postRawDrain && sim.in_count == 1,
          "%s (%s) leaves the first 3DS battle action for the normal relay", id, role);
}

int main(void)
{
    uint8_t normalized[TEST_PARTY_LENGTH];
    sample_party(normalized);
    test_catalogue();
    test_capture_and_substitution("red_en", UDS_WIRE_FAMILY_INTL, normalized);
    test_capture_and_substitution("green_jp_11", UDS_WIRE_FAMILY_JP, normalized);
    test_wire_table_exchange(false);
    test_wire_table_exchange(true);
    test_trade_center_party(false);
    test_trade_center_party(true);
    for (unsigned player = 0; player < 2; ++player) {
        test_slow_player(1, 0x60, player);
        test_slow_player(2, 0x70, player);
        test_slow_player(2, 0x80, player);
    }
    test_board_hosted_menu_echo();
    test_raw_units_are_counted();
    test_raw_boundary_truncation();
    test_loader_ready_after_long_intro();
    test_read_phase_waits_for_settle();
    test_shifted_setup_read_fallback();
    test_stalled_read_times_out();
    test_damaged_blocks();
    test_rematch_and_cancel();
    static const char *const ids[] = {
        "red_jp_11", "green_jp_11", "blue_jp", "yellow_jp_13",
        "red_en", "blue_en", "yellow_en",
        "red_de", "blue_de", "yellow_de",
        "red_fr", "blue_fr", "yellow_fr",
        "red_es", "blue_es", "yellow_es",
        "red_it", "blue_it", "yellow_it",
    };
    for (unsigned i = 0; i < sizeof(ids) / sizeof(ids[0]); ++i) {
        test_raw_profile(ids[i], normalized, true);
        test_raw_profile(ids[i], normalized, false);
    }
    printf("%d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
}
