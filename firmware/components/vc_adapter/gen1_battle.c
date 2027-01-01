/* Copyright 2026 Gr3nSkyDragon. Licensed under GPLv3 or any later version.
 *
 * Standalone Gen 1 cartridge <-> 3DS VC battle synchronization. The physical
 * Game Boy stays stock. During the Colosseum table exchange the board gives
 * the 3DS the matching language trigger in place of the Game Boy's party,
 * records the Game Boy's real party, and then installs the paged VC payload
 * over the board's raw UDS transport. The list carried by the peer exchange is
 * restored after setup: a Game Boy Player 1's list when the VC is Player 2, or
 * the same VC Player 1 list that reached the Game Boy. Both games finish the
 * table as ordinary battle peers and continue over the normal wire. */
#include "gen1_battle.h"

#include <stdarg.h>
#include <stdio.h>
#include <string.h>

#include "gen1_payload_data.h"
#include <mgba/internal/gb/sio/uds-wire.h>

#define GEN1_PARTY_LENGTH 418u
#define GEN1_PATCH_LENGTH 197u
#define GEN1_RNG_LIST_LENGTH 10u
#define GEN1_JP_PARTY_LENGTH 353u
#define GEN1_RAW_WINDOW 16u
#define GEN1_LOADER_WINDOW 1u
#define GEN1_WRITE_CHUNK 512u
#define GEN1_GAP 32u
#define GEN1_READ_GAP 48u
#define GEN1_LOADER_WAIT_MS 60000u
#define GEN1_PHASE_WAIT_MS 8000u
#define GEN1_SETTLE_MS 25u
/* The game takes its last byte a second time when the next one is more than about 0.7 s late, so a pause of the wireless link
 * damages the block it falls into. The loader answers a block with its sum and then waits for the next command: a damaged one goes
 * again. The wait covers a late answer and ends before the game takes a byte twice. */
#define GEN1_ANSWER_WAIT_MS 250u
#define GEN1_LOADER_ATTEMPTS 5u
#define GEN1_FD 0xFDu
#define GEN1_NO_DATA 0xFEu
#define GEN1_BATTLE_ACTION 0x60u
#define GEN1_TRADE_CENTER_SELECT 0u
#define GEN1_COLOSSEUM_SELECT 0x01u

enum command_kind {
    CMD_NONE = 0,
    CMD_LOADER,
    CMD_SELECT,
    CMD_WRITE,
    CMD_READ_COMMAND,
    CMD_READ_DATA,
    CMD_EXEC,
};

enum payload_step {
    STEP_WAIT_LOADER = 0,
    STEP_LOADER,
    STEP_CHECKSUM_COMMAND,
    STEP_CHECKSUM_READ,
    STEP_SETUP_MAP,
    STEP_SETUP,
    STEP_SETUP_EXEC,
    STEP_READY_COMMAND,
    STEP_READY_READ,
    STEP_RNG_LIST,
    STEP_PARTY,
    STEP_PAGE_SELECT,
    STEP_PAGE_WRITE,
    STEP_RUNTIME,
    STEP_EXIT,
    STEP_LAUNCH,
    STEP_LAUNCH_EXEC,
    STEP_DONE,
    STEP_FAILED,
};

enum capture_phase {
    CAPTURE_WAIT_FD = 0,
    CAPTURE_RANDOM,
    CAPTURE_PARTY,
    CAPTURE_PATCH_PREAMBLE,
    CAPTURE_PATCH,
    CAPTURE_DONE,
};

enum vc_rng_capture {
    VC_RNG_WAIT = 0,
    VC_RNG_PREAMBLE,
    VC_RNG_NUMBERS,
    VC_RNG_DONE,
};

struct raw_command {
    enum command_kind kind;
    uint8_t bank;
    uint16_t address;
    uint16_t length;
    uint16_t after;
    const uint8_t *data;
    uint16_t data_length;
    uint16_t sum;
};

struct gen1_battle {
    struct UDSWire *wire;
    bool installed;
    bool eligible;
    bool trading; /* the Trade Center was picked: its table exchange is the Game Boy's own */
    bool vc_p1;
    enum gen1_battle_stage stage;
    bool config_reported;
    bool reported_eligible;
    uint8_t reported_language;
    uint32_t reported_comm_id;
    uint8_t language;
    uint32_t comm_id;
    const Gen1ColosseumProfile *trigger;
    const Gen1VcProfile *profile;

    uint8_t rng_list[GEN1_RNG_LIST_LENGTH];
    uint8_t rng_at;
    uint8_t vc_rng_list[GEN1_RNG_LIST_LENGTH];
    uint8_t vc_rng_at;
    enum vc_rng_capture vc_rng_capture;
    uint8_t raw_party[GEN1_PARTY_LENGTH];
    uint16_t party_at;
    uint8_t raw_patches[GEN1_PATCH_LENGTH];
    uint16_t patch_at;
    enum capture_phase capture_phase;
    bool replacement_valid;
    bool replacement_patch;
    uint8_t replacement;
    uint16_t party_sent;
    uint16_t patch_sent;

    uint16_t enemy_party_length;
    uint8_t setup_map;

    enum payload_step step;
    uint8_t attempt;
    struct raw_command command;
    uint16_t command_length;
    uint16_t command_at;
    uint8_t replies[128];
    uint16_t reply_length;
    uint8_t status_tail[4];
    uint8_t status_tail_length;
    bool status_seen;
    bool read_seen;
    bool waiting_write;
    uint8_t read_value[16];
    uint8_t read_length;
    uint16_t write_at;
    uint16_t write_length;
    uint8_t overlay_index;
    uint32_t phase_started_ms;
    uint32_t settled_at_ms;
    bool phase_settled;
    bool phase_ready;
    uint32_t loader_started_ms;
};

static struct gen1_battle g;

static void trace(struct UDSWire *wire, const char *format, ...)
{
    if (!wire || !wire->cable.port.trace) return;
    char line[180];
    va_list args;
    va_start(args, format);
    vsnprintf(line, sizeof(line), format, args);
    va_end(args);
    wire->cable.port.trace(wire->cable.port.context, line);
}

static const uint8_t *blob_at(uint32_t offset)
{
    return offset < gen1_payload_blob_size ? gen1_payload_blob + offset : NULL;
}

uint8_t gen1BattleLanguageFromRoom(uint32_t comm_id)
{
    const uint16_t title = (uint16_t)((comm_id >> 8) & 0xFFFFu);
    if (title >= 0x170Cu && title <= 0x170Fu) return GEN1_LANGUAGE_JA;
    if (title < 0x1710u || title > 0x171Eu) return 0;
    static const uint8_t western[] = {
        GEN1_LANGUAGE_EN, GEN1_LANGUAGE_DE, GEN1_LANGUAGE_FR, GEN1_LANGUAGE_ES, GEN1_LANGUAGE_IT,
    };
    return western[(title - 0x1710u) / 3u];
}

static const Gen1ColosseumProfile *trigger_for(uint8_t language)
{
    for (size_t i = 0; i < gen1_colosseum_profile_count; ++i) {
        if (gen1_colosseum_profiles[i].language == language) return &gen1_colosseum_profiles[i];
    }
    return NULL;
}

static const Gen1VcProfile *profile_for_checksum(uint16_t checksum)
{
    for (size_t i = 0; i < gen1_vc_profile_count; ++i) {
        if (gen1_vc_profiles[i].checksum == checksum) return &gen1_vc_profiles[i];
    }
    return NULL;
}

static uint16_t sum16(const uint8_t *data, unsigned length)
{
    uint16_t sum = 0;
    for (unsigned i = 0; i < length; ++i) sum = (uint16_t)(sum + data[i]);
    return sum;
}

static void fail_battle(const char *why)
{
    if (g.stage == GEN1_BATTLE_FAILED) return;
    g.stage = GEN1_BATTLE_FAILED;
    g.step = STEP_FAILED;
    trace(g.wire, "gen1: standalone VC payload stopped: %s", why);
    if (g.wire) udsWireSetRawAfterBlocks(g.wire, false);
}

static uint8_t trigger_party_byte(uint16_t at)
{
    if (!g.trigger || at >= g.trigger->party_length) return GEN1_FD;
    return blob_at(g.trigger->party_offset)[at];
}

static uint8_t trigger_patch_byte(uint16_t at)
{
    if (!g.trigger || at >= g.trigger->patches_length) return 0;
    return blob_at(g.trigger->patches_offset)[at];
}

static void reset_capture(void)
{
    memset(g.rng_list, 0, sizeof(g.rng_list));
    memset(g.vc_rng_list, 0, sizeof(g.vc_rng_list));
    g.vc_rng_at = 0;
    g.vc_rng_capture = VC_RNG_WAIT;
    memset(g.raw_party, 0, sizeof(g.raw_party));
    memset(g.raw_patches, 0, sizeof(g.raw_patches));
    g.rng_at = 0;
    g.party_at = 0;
    g.patch_at = 0;
    g.capture_phase = CAPTURE_WAIT_FD;
    g.replacement_valid = false;
    g.replacement_patch = false;
    g.replacement = GEN1_NO_DATA;
    g.party_sent = 0;
    g.patch_sent = 0;
}

static bool narrow_name(uint8_t out[6], const uint8_t *wire, unsigned at)
{
    if (at + 11 > GEN1_PARTY_LENGTH) return false;
    memcpy(out, wire + at, 5);
    out[5] = wire[at + 10];
    return true;
}

static void expand_japanese_party(void)
{
    memmove(g.raw_party + 415, g.raw_party + 350, 3);
    for (unsigned i = 6; i-- > 0;) {
        memmove(g.raw_party + 349 + i * 11, g.raw_party + 314 + i * 6, 6);
        memset(g.raw_party + 349 + i * 11 + 6, 0x50, 5);
    }
    for (unsigned i = 6; i-- > 0;) {
        memmove(g.raw_party + 283 + i * 11, g.raw_party + 278 + i * 6, 6);
        memset(g.raw_party + 283 + i * 11 + 6, 0x50, 5);
    }
    memmove(g.raw_party + 11, g.raw_party + 6, 1u + 7u + 6u * 44u);
    const uint8_t sixth = g.raw_party[5];
    memset(g.raw_party + 5, 0x50, 5);
    g.raw_party[10] = sixth;
}

static void restore_party_bytes(void)
{
    unsigned base = 0x13;
    unsigned start = 7;
    unsigned sets = 2;
    for (unsigned at = start; sets && at < GEN1_PATCH_LENGTH;) {
        const uint8_t position = g.raw_patches[at++];
        if (position == 0xFF) {
            base += 0xFC;
            --sets;
        } else if (position && base + position - 1 < GEN1_PARTY_LENGTH) {
            g.raw_party[base + position - 1] = 0xFE;
        }
    }
}

static bool capture_is_complete(void)
{
    const uint16_t party_length = g.wire && g.wire->family == UDS_WIRE_FAMILY_JP
                                ? GEN1_JP_PARTY_LENGTH : GEN1_PARTY_LENGTH;
    return g.capture_phase == CAPTURE_DONE && g.rng_at == GEN1_RNG_LIST_LENGTH &&
           g.party_at == party_length && g.patch_at == GEN1_PATCH_LENGTH;
}

static bool patch_terminators_captured(void)
{
    unsigned terminators = 0;
    for (unsigned at = 7; at < g.patch_at && at < GEN1_PATCH_LENGTH; ++at) {
        if (g.raw_patches[at] == 0xFF && ++terminators == 2) return true;
    }
    return false;
}

static bool prepare_game_boy_party(void)
{
    if (!capture_is_complete()) return false;
    if (g.wire->family == UDS_WIRE_FAMILY_JP) expand_japanese_party();
    restore_party_bytes();
    const uint8_t count = g.raw_party[11];
    if (count < 1 || count > 6) return false;
    return true;
}

static bool prepare_enemy_party(void)
{
    const Gen1VcProfile *profile = g.profile;
    if (!profile) return false;
    const unsigned expected = 11u + profile->party_data_length;
    if (expected != profile->serial_party_write_length || expected > GEN1_PARTY_LENGTH) return false;
    g.enemy_party_length = (uint16_t)expected;
    if (profile->trainer_name_length == 11 && profile->monster_name_length == 11) {
        /* Western serial parties are the first 415 bytes of the normalized
         * image and are already in place. */
        return true;
    }
    if (profile->trainer_name_length != 6 || profile->monster_name_length != 6) return false;
    if (expected != 355u) return false;
    uint8_t trainer[6];
    if (!narrow_name(trainer, g.raw_party, 0)) return false;
    /* Compact the two name tables in place. Destinations are always below
     * their sources, so forward copies preserve every later source. */
    for (unsigned i = 0; i < 6; ++i) {
        memmove(g.raw_party + 283 + i * 6, g.raw_party + 283 + i * 11, 6);
    }
    for (unsigned i = 0; i < 6; ++i) {
        memmove(g.raw_party + 319 + i * 6, g.raw_party + 349 + i * 11, 6);
    }
    memcpy(g.raw_party, trainer, sizeof(trainer));
    memset(g.raw_party + 6, 0x50, 5);
    return true;
}

static uint32_t command_length(const struct raw_command *command)
{
    switch (command->kind) {
    case CMD_LOADER: return gen1_payload_resident_loader_length + 2u * GEN1_READ_GAP;
    case CMD_SELECT: return GEN1_GAP + 6u;
    case CMD_WRITE: return GEN1_GAP + 6u + GEN1_GAP + 1u + command->length + GEN1_GAP + 6u;
    case CMD_READ_COMMAND: return GEN1_READ_GAP + 6u;
    case CMD_READ_DATA: return 1u + command->length + 1u + GEN1_READ_GAP;
    case CMD_EXEC: return GEN1_GAP + 6u + command->after;
    case CMD_NONE:
    default: return 0;
    }
}

static uint8_t command_byte(const struct raw_command *command, uint32_t at)
{
    const uint8_t a_lo = (uint8_t)command->address;
    const uint8_t a_hi = (uint8_t)(command->address >> 8);
    const uint8_t l_lo = (uint8_t)command->length;
    const uint8_t l_hi = (uint8_t)(command->length >> 8);
    switch (command->kind) {
    case CMD_LOADER:
        if (at < gen1_payload_resident_loader_length) {
            return blob_at(gen1_payload_resident_loader_offset)[at];
        }
        return GEN1_NO_DATA;
    case CMD_SELECT:
        if (at < GEN1_GAP) return GEN1_NO_DATA;
        at -= GEN1_GAP;
        switch (at) {
        case 0: return GEN1_FD;
        case 1: return 0;
        case 2: return 0x0A;
        case 3: return command->bank;
        default: return 0;
        }
    case CMD_WRITE: {
        uint32_t header = GEN1_GAP;
        if (at < header) return GEN1_NO_DATA;
        if (at < header + 6) {
            static const uint8_t base[] = {GEN1_FD, 1};
            const unsigned index = (unsigned)(at - header);
            if (index < 2) return base[index];
            if (index == 2) return a_lo;
            if (index == 3) return a_hi;
            if (index == 4) return l_lo;
            return l_hi;
        }
        at -= header + 6;
        if (at < GEN1_GAP) return GEN1_NO_DATA;
        at -= GEN1_GAP;
        if (at == 0) return GEN1_FD;
        at -= 1;
        if (at < command->length) return command->data[at];
        at -= command->length;
        if (at < GEN1_GAP) return GEN1_NO_DATA;
        at -= GEN1_GAP;
        return at == 0 ? GEN1_FD : 0;
    }
    case CMD_READ_COMMAND:
        if (at < GEN1_READ_GAP) return GEN1_NO_DATA;
        at -= GEN1_READ_GAP;
        switch (at) {
        case 0: return GEN1_FD;
        case 1: return 2;
        case 2: return a_lo;
        case 3: return a_hi;
        case 4: return l_lo;
        default: return l_hi;
        }
    case CMD_READ_DATA: {
        if (at == 0) return GEN1_FD;
        at -= 1;
        if (at < command->length + 1u) return 0;
        return GEN1_NO_DATA;
    }
    case CMD_EXEC:
        if (at < GEN1_GAP) return GEN1_NO_DATA;
        at -= GEN1_GAP;
        switch (at) {
        case 0: return GEN1_FD;
        case 1: return 3;
        case 2: return a_lo;
        case 3: return a_hi;
        default: return at < 6 ? 0 : GEN1_NO_DATA;
        }
    case CMD_NONE:
    default:
        return GEN1_NO_DATA;
    }
}

static bool has_write_status(uint16_t sum)
{
    const uint8_t low = (uint8_t)sum;
    const uint8_t high = (uint8_t)(sum >> 8);
    if (g.reply_length < 4) return false;
    for (unsigned at = 0; at + 4 <= g.reply_length; ++at) {
        const uint8_t *p = g.replies + at;
        if (p[0] == 0 && p[1] == low && p[2] == high && p[3] == 0) return true;
    }
    return false;
}

static bool decode_read(uint8_t *out, uint8_t length)
{
    if (!g.command.length || length > g.command.length || length > sizeof(g.read_value)) return false;
    const uint8_t pattern[4] = {
        2, (uint8_t)g.command.address, (uint8_t)(g.command.address >> 8), (uint8_t)g.command.length,
    };
    for (unsigned at = 0; at + 4 + length + 1 <= g.reply_length; ++at) {
        if (memcmp(g.replies + at, pattern, sizeof(pattern))) continue;
        const uint8_t *tail = g.replies + at + 4;
        if (tail[0] != tail[1]) continue;
        memcpy(out, tail + 1, length);
        return true;
    }
    return false;
}

static bool contains_checksum(const Gen1VcProfile *profile)
{
    const uint8_t hi = (uint8_t)(profile->checksum >> 8);
    const uint8_t lo = (uint8_t)profile->checksum;
    for (unsigned at = 0; at < g.reply_length; ++at) {
        if (g.replies[at] != hi) continue;
        if (at + 2 < g.reply_length && g.replies[at + 1] == hi && g.replies[at + 2] == lo) return true;
        if (at + 1 < g.reply_length && g.replies[at + 1] == lo) return true;
    }
    return false;
}

static bool decoded_checksum(uint16_t *checksum)
{
    uint8_t bytes[2];
    if (decode_read(bytes, 2) && g.command.length == 2) {
        *checksum = (uint16_t)((bytes[0] << 8) | bytes[1]);
        return true;
    }
    const Gen1VcProfile *match = NULL;
    for (size_t i = 0; i < gen1_vc_profile_count; ++i) {
        if (g.language && gen1_vc_profiles[i].language != g.language) continue;
        if (!contains_checksum(&gen1_vc_profiles[i])) continue;
        if (match) return false;
        match = &gen1_vc_profiles[i];
    }
    if (!match) return false;
    *checksum = match->checksum;
    return true;
}

static void begin_command(struct UDSWire *wire)
{
    g.command_at = 0;
    g.reply_length = 0;
    memset(g.status_tail, 0, sizeof(g.status_tail));
    g.status_tail_length = 0;
    g.status_seen = false;
    g.read_seen = false;
    g.waiting_write = false;
    g.phase_started_ms = 0;
    g.settled_at_ms = 0;
    g.phase_settled = false;
    g.phase_ready = false;
    memset(&g.command, 0, sizeof(g.command));

    const Gen1VcProfile *profile = g.profile;
    uint8_t kind = CMD_NONE;
    uint16_t address = 0;
    uint16_t total = 0;
    uint16_t offset = g.write_at;
    const uint8_t *data = NULL;
    uint8_t bank = 0;
    uint16_t after = 0;

    switch (g.step) {
    case STEP_LOADER:
        kind = CMD_LOADER;
        break;
    case STEP_CHECKSUM_COMMAND:
        udsWireRawClear(wire);
        g.reply_length = 0;
        kind = CMD_READ_COMMAND;
        address = 0x014E;
        total = 2;
        break;
    case STEP_CHECKSUM_READ:
        kind = CMD_READ_DATA;
        address = 0x014E;
        total = 2;
        break;
    case STEP_SETUP_MAP:
        udsWireRawClear(wire);
        g.reply_length = 0;
        g.setup_map = 0xF0;
        kind = CMD_WRITE;
        address = profile->setup_map_address;
        data = &g.setup_map;
        total = 1;
        offset = 0;
        break;
    case STEP_SETUP:
        udsWireRawClear(wire);
        g.reply_length = 0;
        kind = CMD_WRITE;
        address = profile->setup_address;
        data = blob_at(g.vc_p1 ? profile->setup_p1_offset : profile->setup_offset) + 1;
        total = (uint16_t)((g.vc_p1 ? profile->setup_p1_length : profile->setup_length) - 1);
        offset = 0;
        break;
    case STEP_SETUP_EXEC:
        kind = CMD_EXEC;
        address = profile->setup_address;
        after = GEN1_READ_GAP;
        break;
    case STEP_READY_COMMAND:
        udsWireRawClear(wire);
        g.reply_length = 0;
        kind = CMD_READ_COMMAND;
        address = profile->setup_map_address;
        total = 1;
        break;
    case STEP_READY_READ:
        kind = CMD_READ_DATA;
        address = profile->setup_map_address;
        total = 1;
        break;
    case STEP_RNG_LIST:
        udsWireRawClear(wire);
        g.reply_length = 0;
        kind = CMD_WRITE;
        address = profile->shared_rng_list_address;
        data = g.vc_p1 ? g.vc_rng_list : g.rng_list;
        total = g.vc_p1 ? g.vc_rng_at : GEN1_RNG_LIST_LENGTH;
        offset = 0;
        break;
    case STEP_PARTY:
        udsWireRawClear(wire);
        g.reply_length = 0;
        kind = CMD_WRITE;
        address = profile->serial_enemy_party_address;
        data = g.raw_party;
        total = g.enemy_party_length;
        offset = 0;
        break;
    case STEP_PAGE_SELECT: {
        udsWireRawClear(wire);
        g.reply_length = 0;
        const Gen1OverlaySlice *part = &profile->overlay_banks[g.overlay_index];
        kind = CMD_SELECT;
        bank = part->bank;
        break;
    }
    case STEP_PAGE_WRITE: {
        udsWireRawClear(wire);
        g.reply_length = 0;
        const Gen1OverlaySlice *part = &profile->overlay_banks[g.overlay_index];
        kind = CMD_WRITE;
        bank = part->bank;
        address = (uint16_t)(part->address + g.write_at);
        data = blob_at(profile->overlay_offset) + part->offset;
        total = part->length;
        offset = g.write_at;
        break;
    }
    case STEP_RUNTIME:
        udsWireRawClear(wire);
        g.reply_length = 0;
        kind = CMD_WRITE;
        address = profile->overlay_runtime_address;
        data = blob_at(profile->overlay_runtime_offset);
        total = profile->overlay_runtime_length;
        offset = 0;
        break;
    case STEP_EXIT:
        udsWireRawClear(wire);
        g.reply_length = 0;
        kind = CMD_WRITE;
        address = profile->exit_runtime_address;
        data = blob_at(profile->exit_offset) + 1;
        total = (uint16_t)(profile->exit_length - 1);
        offset = 0;
        break;
    case STEP_LAUNCH:
        udsWireRawClear(wire);
        g.reply_length = 0;
        kind = CMD_WRITE;
        address = profile->launch_address;
        data = blob_at(profile->launch_offset) + 1;
        total = (uint16_t)(profile->launch_length - 1);
        offset = 0;
        break;
    case STEP_LAUNCH_EXEC:
        kind = CMD_EXEC;
        address = profile->launch_address;
        break;
    case STEP_WAIT_LOADER:
    case STEP_DONE:
    case STEP_FAILED:
    default:
        return;
    }

    g.write_length = total;
    if (kind == CMD_WRITE) {
        const uint16_t remaining = (uint16_t)(total - offset);
        const uint16_t chunk = remaining > GEN1_WRITE_CHUNK ? GEN1_WRITE_CHUNK : remaining;
        g.command.kind = kind;
        g.command.bank = bank;
        g.command.address = address;
        g.command.length = chunk;
        g.command.data = data + offset;
        g.command.data_length = chunk;
        g.command.sum = sum16(g.command.data, chunk);
        g.waiting_write = true;
    } else {
        g.command.kind = (enum command_kind)kind;
        g.command.bank = bank;
        g.command.address = address;
        g.command.length = total;
        g.command.after = after;
    }
    g.command_length = (uint16_t)command_length(&g.command);
    g.phase_started_ms = 0;
}

/* The loader has not confirmed the block, or its answer to a read did not come: again, with the command that leads to it. */
static bool send_again(struct UDSWire *wire)
{
    if (g.attempt >= GEN1_LOADER_ATTEMPTS) return false;
    ++g.attempt;
    trace(wire, "gen1: VC phase %u at $%04X+%u arrived damaged; sending it again", (unsigned)g.step,
          (unsigned)g.command.address, (unsigned)g.command.length);
    if (g.step == STEP_PAGE_WRITE) g.step = STEP_PAGE_SELECT;
    else if (g.step == STEP_CHECKSUM_READ) g.step = STEP_CHECKSUM_COMMAND;
    else if (g.step == STEP_READY_READ) g.step = STEP_READY_COMMAND;
    begin_command(wire);
    return true;
}

static void advance_step(struct UDSWire *wire)
{
    if (g.step != STEP_DONE) trace(wire, "gen1: VC phase %u complete", (unsigned)g.step);
    if (g.status_seen || g.read_seen) g.attempt = 1;
    if (g.step == STEP_PAGE_WRITE) {
        const Gen1OverlaySlice *part = &g.profile->overlay_banks[g.overlay_index];
        g.write_at = (uint16_t)(g.write_at + g.command.length);
        if (g.write_at < part->length) {
            begin_command(wire);
            return;
        }
        g.write_at = 0;
        if (++g.overlay_index < g.profile->overlay_bank_count) {
            g.step = STEP_PAGE_SELECT;
        } else {
            g.step = STEP_RUNTIME;
        }
    } else if (g.step == STEP_WAIT_LOADER) {
        g.step = STEP_LOADER;
    } else {
        static const enum payload_step order[] = {
            [STEP_LOADER] = STEP_CHECKSUM_COMMAND,
            [STEP_CHECKSUM_COMMAND] = STEP_CHECKSUM_READ,
            [STEP_CHECKSUM_READ] = STEP_SETUP_MAP,
            [STEP_SETUP_MAP] = STEP_SETUP,
            [STEP_SETUP] = STEP_SETUP_EXEC,
            [STEP_SETUP_EXEC] = STEP_READY_COMMAND,
            [STEP_READY_COMMAND] = STEP_READY_READ,
            [STEP_READY_READ] = STEP_RNG_LIST,
            [STEP_RNG_LIST] = STEP_PARTY,
            [STEP_PARTY] = STEP_PAGE_SELECT,
            [STEP_PAGE_SELECT] = STEP_PAGE_WRITE,
            [STEP_RUNTIME] = STEP_EXIT,
            [STEP_EXIT] = STEP_LAUNCH,
            [STEP_LAUNCH] = STEP_LAUNCH_EXEC,
            [STEP_LAUNCH_EXEC] = STEP_DONE,
        };
        if ((size_t)g.step >= sizeof(order) / sizeof(order[0]) || order[g.step] == 0) {
            fail_battle("payload step has no successor");
            return;
        }
        g.step = order[g.step];
        if (g.step == STEP_PAGE_SELECT) {
            g.overlay_index = 0;
            g.write_at = 0;
        }
    }

    if (g.step == STEP_DONE) {
        g.stage = GEN1_BATTLE_DONE;
        udsWireSetRawAfterBlocks(wire, false);
        trace(wire, "gen1: VC payload installed; returning to the battle action sync");
        return;
    }
    begin_command(wire);
}

static void drain_replies(struct UDSWire *wire)
{
    for (;;) {
        const int value = udsWireRawRead(wire);
        if (value < 0) break;
        const uint8_t byte = (uint8_t)value;
        if (g.reply_length < sizeof(g.replies)) {
            g.replies[g.reply_length++] = byte;
        } else {
            /* The loader can spend thousands of exchanges in its battle intro
             * before returning its first FF. Keep the newest replies so that
             * the ready byte cannot fall off behind the idle FE stream. */
            memmove(g.replies, g.replies + 1, sizeof(g.replies) - 1);
            g.replies[sizeof(g.replies) - 1] = byte;
        }
        if (g.waiting_write && !g.status_seen) {
            if (g.status_tail_length < sizeof(g.status_tail)) {
                g.status_tail[g.status_tail_length++] = byte;
            } else {
                memmove(g.status_tail, g.status_tail + 1, sizeof(g.status_tail) - 1);
                g.status_tail[sizeof(g.status_tail) - 1] = byte;
            }
            if (g.status_tail_length == sizeof(g.status_tail)) {
                const uint16_t sum = g.command.sum;
                if (g.status_tail[0] == 0 && g.status_tail[1] == (uint8_t)sum &&
                    g.status_tail[2] == (uint8_t)(sum >> 8) && g.status_tail[3] == 0) {
                    g.status_seen = true;
                }
            }
        }
    }
    if (g.waiting_write && !g.status_seen && has_write_status(g.command.sum)) {
        g.status_seen = true;
    }
}

static bool read_expected(void)
{
    uint8_t value[16];
    const uint8_t length = (uint8_t)g.command.length;
    if (!decode_read(value, length)) {
        if (length == 1 && g.step == STEP_READY_READ) {
            /* As with the checksum probe, UDS pairing can shift the echoed
             * command away and leave the loader's repeated data byte. */
            for (unsigned at = 0; at + 1 < g.reply_length; ++at) {
                if (g.replies[at] == 0xF0 && g.replies[at + 1] == 0xF0) {
                    g.read_value[0] = 0xF0;
                    g.read_length = 1;
                    g.read_seen = true;
                    trace(g.wire, "gen1: 3DS VC setup returned to the Colosseum from the raw reply");
                    return true;
                }
            }
        }
        return false;
    }
    bool matches = length == 1 ? value[0] == 0xF0 : false;
    if (length == 2) {
        uint16_t old_value = 0;
        if (decoded_checksum(&old_value)) {
            const Gen1VcProfile *profile = profile_for_checksum(old_value);
            matches = profile && profile->language == g.language;
            if (!matches && profile && profile->language != g.language) {
                fail_battle("the 3DS VC ROM language does not match the linked room");
                return false;
            }
            if (matches) g.profile = profile;
        }
    }
    if (!matches) return false;
    memcpy(g.read_value, value, length);
    g.read_length = length;
    g.read_seen = true;
    return true;
}

static void trace_replies(struct UDSWire *wire, const char *label)
{
    static const char hex_digits[] = "0123456789ABCDEF";
    for (unsigned at = 0; at < g.reply_length; at += 64) {
        const unsigned count = g.reply_length - at > 64 ? 64 : g.reply_length - at;
        char hex[129];
        for (unsigned i = 0; i < count; ++i) {
            const uint8_t byte = g.replies[at + i];
            hex[2 * i] = hex_digits[byte >> 4];
            hex[2 * i + 1] = hex_digits[byte & 0x0F];
        }
        hex[2 * count] = 0;
        trace(wire, "%s %u: %s", label, at, hex);
    }
}

static void raw_poll(struct UDSWire *wire, uint32_t now_ms)
{
    if (wire->phase != UDS_WIRE_RAW) return;
    drain_replies(wire);

    if (g.step == STEP_WAIT_LOADER) {
        for (unsigned i = 0; i < g.reply_length; ++i) {
            if (g.replies[i] == 0xFF) {
                trace(wire, "gen1: 3DS loader ready");
                udsWireRawClear(wire);
                g.step = STEP_LOADER;
                begin_command(wire);
                return;
            }
        }
        if (now_ms - g.loader_started_ms >= GEN1_LOADER_WAIT_MS) {
            fail_battle("the 3DS did not reach the Colosseum ACE loader");
            return;
        }
        /* The loader's Serial_ExchangeBytes ignores non-FD bytes before its
         * preamble. Keep the original single in-flight idle clock here; the
         * pipelined variant is deliberately left out so hardware timing can be
         * compared with the one-at-a-time path. */
        while (udsWireRawOutstanding(wire) < GEN1_LOADER_WINDOW) {
            udsWireExchangedRaw(wire, now_ms, GEN1_NO_DATA);
            if (udsWireRawRefused(wire)) break;
        }
        return;
    }

    if (g.phase_started_ms == 0) g.phase_started_ms = now_ms;
    while (g.command_at < g.command_length && udsWireRawOutstanding(wire) < GEN1_RAW_WINDOW) {
        udsWireExchangedRaw(wire, now_ms, command_byte(&g.command, g.command_at));
        if (udsWireRawRefused(wire)) return;
        ++g.command_at;
    }
    drain_replies(wire);
    if (g.step == STEP_LAUNCH_EXEC && g.command_at == g.command_length) {
        /* The launcher jumps into the game and never returns to the loader,
         * so its final command byte has no reply.  Waiting for one let the
         * 3DS run the battle intro alone until the phase timeout; complete as
         * soon as every byte is queued and resume both battle clocks together. */
        trace(wire, "gen1: launch command sent; entering the battle sync");
        advance_step(wire);
        return;
    }
    if (g.command_at < g.command_length) {
        if (now_ms - g.phase_started_ms >= GEN1_PHASE_WAIT_MS) {
            trace(wire, "gen1: send timeout step %u at $%04X+%u, sent %u/%u, outstanding %u",
                  (unsigned)g.step, (unsigned)g.command.address, (unsigned)g.command.length,
                  g.command_at, g.command_length, udsWireRawOutstanding(wire));
            fail_battle("the 3DS stopped consuming the VC loader stream");
        }
        return;
    }

    if (udsWireRawOutstanding(wire) != 0) {
        g.phase_settled = false;
        g.settled_at_ms = 0;
        if (now_ms - g.phase_started_ms >= GEN1_PHASE_WAIT_MS) {
            trace(wire, "gen1: phase timeout step %u at $%04X+%u, outstanding %u, %u replies",
                  (unsigned)g.step, (unsigned)g.command.address, (unsigned)g.command.length,
                  udsWireRawOutstanding(wire), g.reply_length);
            fail_battle("the 3DS did not consume a VC loader phase");
        }
        return;
    } else {
        if (!g.phase_settled) {
            g.phase_settled = true;
            g.settled_at_ms = now_ms;
            return;
        }
        if (now_ms - g.settled_at_ms < GEN1_SETTLE_MS) return;
        if (!g.phase_ready) {
            g.phase_ready = true;
            g.phase_started_ms = now_ms;
        }
    }

    if (g.waiting_write && !g.status_seen) {
        if (now_ms - g.phase_started_ms >= GEN1_ANSWER_WAIT_MS && !send_again(wire)) {
            trace(wire, "gen1: write timeout step %u at $%04X+%u, sum $%04X, %u replies",
                  (unsigned)g.step, (unsigned)g.command.address, (unsigned)g.command.length,
                  (unsigned)g.command.sum, (unsigned)g.reply_length);
            fail_battle("the 3DS VC loader rejected a write");
        }
        return;
    }
    if (g.command.kind == CMD_READ_DATA && !g.read_seen) {
        if (read_expected()) {
            if (g.step == STEP_CHECKSUM_READ && g.read_length == 2) {
                const uint16_t checksum = (uint16_t)((g.read_value[0] << 8) | g.read_value[1]);
                const Gen1VcProfile *profile = profile_for_checksum(checksum);
                if (!profile) {
                    fail_battle("unsupported 3DS VC ROM checksum");
                    return;
                }
                if (profile->language != g.language) {
                    fail_battle("the 3DS VC ROM language does not match the linked room");
                    return;
                }
                g.profile = profile;
                trace(wire, "gen1: identified 3DS VC ROM $%04X (%s)", checksum, profile->language == GEN1_LANGUAGE_JA ? "JP" : "INTL");
            } else if (g.step == STEP_READY_READ && g.read_length == 1) {
                trace(wire, "gen1: 3DS VC setup returned to the Colosseum");
            }
        } else {
            if (g.step == STEP_CHECKSUM_READ) {
                uint16_t checksum = 0;
                if (decoded_checksum(&checksum)) {
                    const Gen1VcProfile *profile = profile_for_checksum(checksum);
                    if (!profile || profile->language != g.language) {
                        fail_battle("unsupported 3DS VC ROM checksum");
                        return;
                    }
                    g.profile = profile;
                    g.read_value[0] = (uint8_t)(checksum >> 8);
                    g.read_value[1] = (uint8_t)checksum;
                    g.read_length = 2;
                    g.read_seen = true;
                    trace(wire, "gen1: identified 3DS VC ROM $%04X from the raw reply", checksum);
                }
            }
            if (!g.read_seen) {
                if (now_ms - g.phase_started_ms >= GEN1_ANSWER_WAIT_MS && !send_again(wire)) {
                    trace_replies(wire, g.step == STEP_CHECKSUM_READ
                                          ? "gen1: checksum replies"
                                          : "gen1: setup read replies");
                    fail_battle(g.step == STEP_CHECKSUM_READ
                                ? "the 3DS VC checksum reply was not decoded"
                                : "the 3DS VC setup did not return to the Colosseum");
                }
                return;
            }
        }
    }

    if (g.step == STEP_CHECKSUM_READ && !prepare_enemy_party()) {
        fail_battle("the captured Game Boy party does not fit the 3DS VC game");
        return;
    }
    advance_step(wire);
}

static void start_raw(struct UDSWire *wire, uint32_t now_ms)
{
    if (!prepare_game_boy_party()) {
        trace(wire, "gen1: incomplete table capture: random %u party %u patches %u phase %u",
              g.rng_at, g.party_at, g.patch_at, (unsigned)g.capture_phase);
        fail_battle("the Game Boy's table data was incomplete");
        return;
    }
    if (g.vc_p1 && g.vc_rng_at < GEN1_RNG_LIST_LENGTH - 1) {
        trace(wire, "gen1: incomplete VC Player 1 random list: %u/9", g.vc_rng_at);
        fail_battle("the VC Player 1 random list did not reach the Game Boy");
        return;
    }
    g.stage = GEN1_BATTLE_RAW;
    g.step = STEP_WAIT_LOADER;
    g.attempt = 1;
    g.loader_started_ms = now_ms;
    g.profile = NULL;
    memset(&g.command, 0, sizeof(g.command));
    g.reply_length = 0;
    trace(wire, "gen1: table complete; installing the VC-side battle payload (VC P%d)",
          g.vc_p1 ? 1 : 2);
}

static void observe_table_byte(void *context, struct UDSWire *wire, uint32_t now_ms, uint8_t byte)
{
    (void)context;
    (void)now_ms;
    g.replacement_valid = false;
    if (!g.installed || g.wire != wire || g.stage != GEN1_BATTLE_WAITING || !g.trigger) return;
    switch (g.capture_phase) {
    case CAPTURE_WAIT_FD:
        if (byte == GEN1_FD) g.capture_phase = CAPTURE_RANDOM;
        return;
    case CAPTURE_RANDOM:
        if (byte == GEN1_FD) return;
        if (wire->master && g.rng_at < GEN1_RNG_LIST_LENGTH) {
            g.rng_list[g.rng_at] = byte;
        }
        ++g.rng_at;
        if (g.rng_at == GEN1_RNG_LIST_LENGTH) g.capture_phase = CAPTURE_PARTY;
        return;
    case CAPTURE_PARTY: {
        if (g.party_at == 0 && byte == GEN1_FD) return;
        const uint16_t expected = wire->family == UDS_WIRE_FAMILY_JP ? GEN1_JP_PARTY_LENGTH : GEN1_PARTY_LENGTH;
        if (g.party_at < expected) {
            g.raw_party[g.party_at] = byte;
            g.replacement = trigger_party_byte(g.party_at++);
            g.replacement_valid = true;
            g.replacement_patch = false;
            if (g.party_at == expected) g.capture_phase = CAPTURE_PATCH_PREAMBLE;
        }
        return;
    }
    case CAPTURE_PATCH_PREAMBLE:
        if (byte == GEN1_FD) return;
        g.capture_phase = CAPTURE_PATCH;
        break;
    case CAPTURE_PATCH:
        break;
    case CAPTURE_DONE:
    default:
        return;
    }
    if (g.capture_phase == CAPTURE_PATCH && g.patch_at < GEN1_PATCH_LENGTH) {
        g.raw_patches[g.patch_at] = byte;
        g.replacement = trigger_patch_byte(g.patch_at++);
        g.replacement_valid = true;
        g.replacement_patch = true;
        if (g.patch_at == GEN1_PATCH_LENGTH) {
            g.capture_phase = CAPTURE_DONE;
        }
    }
}

/* The 3DS Player 1 list is what the board forwards to the Game Boy, but the
 * battle trigger can overwrite the 3DS's local copy before the payload runs.
 * Record the transmitted numbers so setup can restore the exact shared list. */
static void observe_host_byte(void *context, struct UDSWire *wire, uint32_t now_ms, uint8_t byte)
{
    (void)context;
    (void)now_ms;
    if (!g.installed || g.wire != wire || g.stage != GEN1_BATTLE_WAITING || !g.vc_p1 || wire->master ||
        wire->blockIndex % UDS_WIRE_BLOCKS != 0) {
        return;
    }
    switch (g.vc_rng_capture) {
    case VC_RNG_WAIT:
        if (byte == GEN1_FD) g.vc_rng_capture = VC_RNG_PREAMBLE;
        return;
    case VC_RNG_PREAMBLE:
        if (byte == GEN1_FD) return;
        g.vc_rng_capture = VC_RNG_NUMBERS;
        /* fall through */
    case VC_RNG_NUMBERS:
        if (byte == GEN1_FD || byte == GEN1_NO_DATA) {
            if (g.vc_rng_at) g.vc_rng_capture = VC_RNG_DONE;
            return;
        }
        if (g.vc_rng_at < GEN1_RNG_LIST_LENGTH) g.vc_rng_list[g.vc_rng_at++] = byte;
        if (g.vc_rng_at == GEN1_RNG_LIST_LENGTH) g.vc_rng_capture = VC_RNG_DONE;
        return;
    case VC_RNG_DONE:
    default:
        return;
    }
}

static bool table_byte(void *context, struct UDSWire *wire, uint8_t block, uint8_t byte,
                       uint8_t *replacement)
{
    (void)context;
    (void)block;
    (void)byte;
    if (!g.installed || g.wire != wire || g.stage != GEN1_BATTLE_WAITING || !g.trigger || !g.replacement_valid) {
        return false;
    }
    if (g.replacement_patch) {
        if (g.patch_sent < GEN1_PATCH_LENGTH) ++g.patch_sent;
    } else {
        const uint16_t expected = wire->family == UDS_WIRE_FAMILY_JP ? GEN1_JP_PARTY_LENGTH : GEN1_PARTY_LENGTH;
        if (g.party_sent < expected) ++g.party_sent;
    }
    *replacement = g.replacement;
    return true;
}

static void arm_colosseum_cycle(struct UDSWire *wire, const char *why)
{
    reset_capture();
    g.vc_p1 = !wire->master;
    g.stage = GEN1_BATTLE_WAITING;
    udsWireSetRawAfterBlocks(wire, true);
    trace(wire, "gen1: %s; preparing the VC-side trigger exchange", why);
}

static bool send_trigger_tail(struct UDSWire *wire, uint32_t now_ms)
{
    const uint16_t expected_party = wire->family == UDS_WIRE_FAMILY_JP ? GEN1_JP_PARTY_LENGTH : GEN1_PARTY_LENGTH;
    while (udsWireRawOutstanding(wire) < GEN1_RAW_WINDOW) {
        uint8_t byte;
        bool party = false;
        if (g.party_sent < expected_party) {
            byte = trigger_party_byte(g.party_sent);
            party = true;
        } else if (g.patch_sent < GEN1_PATCH_LENGTH) {
            byte = trigger_patch_byte(g.patch_sent);
        } else {
            return true;
        }
        trace(wire, "gen1: carrying trigger tail %s %u byte %02X", party ? "party" : "patches",
              party ? g.party_sent : g.patch_sent, byte);
        udsWireExchangedRaw(wire, now_ms, byte);
        if (udsWireRawRefused(wire)) return false;
        if (party) ++g.party_sent; else ++g.patch_sent;
    }
    return g.party_sent == expected_party && g.patch_sent == GEN1_PATCH_LENGTH;
}

static bool finish_capture_at_raw(struct UDSWire *wire)
{
    const uint16_t expected_party = wire->family == UDS_WIRE_FAMILY_JP ? GEN1_JP_PARTY_LENGTH : GEN1_PARTY_LENGTH;
    if (g.rng_at != GEN1_RNG_LIST_LENGTH || g.party_at != expected_party) {
        trace(wire, "gen1: raw boundary capture incomplete: random %u party %u/%u patches %u phase %u",
              g.rng_at, g.party_at, expected_party, g.patch_at, (unsigned)g.capture_phase);
        fail_battle("the Game Boy stopped before its table party was captured");
        return false;
    }
    if (!patch_terminators_captured()) {
        trace(wire, "gen1: raw boundary patch capture incomplete: patches %u phase %u",
              g.patch_at, (unsigned)g.capture_phase);
        fail_battle("the Game Boy stopped before its patch list was captured");
        return false;
    }
    const uint16_t filled = (uint16_t)(GEN1_PATCH_LENGTH - g.patch_at);
    if (filled) {
        /* The patch list ends with padding after its FF terminators. A Game Boy
         * entering its battle intro may stop clocking on the last byte. */
        memset(g.raw_patches + g.patch_at, 0, filled);
        g.patch_at = GEN1_PATCH_LENGTH;
    }
    g.capture_phase = CAPTURE_DONE;
    trace(wire, "gen1: raw boundary capture complete: random %u party %u patches %u filled %u",
          g.rng_at, g.party_at, g.patch_at, filled);
    return true;
}

static void hook_menu_done(void *context, struct UDSWire *wire)
{
    (void)context;
    if (!g.installed || g.wire != wire) return;
    const uint8_t selected = wire->cartPress ? wire->menuCart : wire->menuHost;
    const bool colosseum = g.eligible && g.trigger && (selected & 0x0Cu) && (selected & 0x03u) == GEN1_COLOSSEUM_SELECT;
    trace(wire, "gen1: menu done selection=%02X cartPressed=%d eligible=%d colosseum=%d", selected,
          wire->cartPress, g.eligible, colosseum);
    g.trading = (selected & 0x0Cu) && (selected & 0x03u) == GEN1_TRADE_CENTER_SELECT;
    if (colosseum) {
        arm_colosseum_cycle(wire, "Colosseum selected");
    } else if (g.stage == GEN1_BATTLE_WAITING) {
        udsWireSetRawAfterBlocks(wire, false);
        g.stage = GEN1_BATTLE_OFF;
    }
}

static void hook_exchanged(void *context, struct UDSWire *wire, uint32_t now_ms, uint8_t master_byte)
{
    (void)context;
    if (g.stage == GEN1_BATTLE_DONE && !wire->postRawDrain && master_byte == GEN1_FD &&
        (wire->phase == UDS_WIRE_IDLE || wire->phase == UDS_WIRE_SYNC || wire->phase == UDS_WIRE_PASS)) {
        /* A rematch in the same room starts the table blocks directly; the
         * room menu is not visited again. The first block preamble rather
         * than a 6x battle action marks the new table exchange, so re-arm
         * capture before its party bytes are passed through. */
        arm_colosseum_cycle(wire, "rematch table blocks");
    }
    if (g.stage == GEN1_BATTLE_WAITING && wire->phase == UDS_WIRE_RAW) {
        if (g.capture_phase != CAPTURE_DONE) {
            observe_table_byte(NULL, wire, now_ms, master_byte);
            const uint8_t sent = g.replacement_valid ? g.replacement : master_byte;
            udsWireExchangedRaw(wire, now_ms, sent);
        }
        return;
    }
    if (g.stage == GEN1_BATTLE_RAW && wire->phase == UDS_WIRE_RAW) {
        /* The physical Game Boy is in its ordinary battle. Its clock keeps running
         * with FE while the board drives the independent VC raw stream. */
        return;
    }
    udsWireExchangedRaw(wire, now_ms, master_byte);
}

static void hook_poll(void *context, struct UDSWire *wire, uint32_t now_ms)
{
    (void)context;
    if (g.stage == GEN1_BATTLE_WAITING && wire->phase == UDS_WIRE_RAW &&
        (capture_is_complete() || finish_capture_at_raw(wire)) && send_trigger_tail(wire, now_ms)) {
        trace(g.wire, "gen1: trigger delivered; board taking over the VC raw stream");
        start_raw(wire, now_ms);
        return;
    }
    if (g.stage == GEN1_BATTLE_RAW) {
        raw_poll(wire, now_ms);
    } else if (g.stage == GEN1_BATTLE_DONE && wire->postRawDrain) {
        uint8_t unit = 0;
        (void)udsWirePeek(wire, GEN1_BATTLE_ACTION, true, &unit);
    }
}

static const struct UDSWireHook kHook = {
    .passByte = observe_table_byte,
    .hostByte = observe_host_byte,
    .tableByte = table_byte,
    .exchanged = hook_exchanged,
    .poll = hook_poll,
    .menuDone = hook_menu_done,
};

void gen1BattleAttach(struct UDSWire *wire)
{
    memset(&g, 0, sizeof(g));
    g.wire = wire;
    g.installed = true;
    g.stage = GEN1_BATTLE_OFF;
    if (wire) udsWireSetHook(wire, &kHook);
}

void gen1BattleConfigure(struct UDSWire *wire, bool eligible, uint32_t comm_id)
{
    if (!g.installed || g.wire != wire) return;
    if (g.stage == GEN1_BATTLE_RAW) return;
    const uint8_t language = eligible ? gen1BattleLanguageFromRoom(comm_id) : 0;
    const Gen1ColosseumProfile *trigger = trigger_for(language);
    const bool usable = eligible && language && trigger;
    if (!g.config_reported || usable != g.reported_eligible || language != g.reported_language ||
        comm_id != g.reported_comm_id) {
        trace(wire, "gen1: config eligible=%d language=%u comm=%08lX usable=%d", eligible, language,
              (unsigned long)comm_id, usable);
        g.config_reported = true;
        g.reported_eligible = usable;
        g.reported_language = language;
        g.reported_comm_id = comm_id;
    }
    g.eligible = usable;
    g.comm_id = comm_id;
    if (!g.eligible) {
        if (g.stage != GEN1_BATTLE_DONE) g.stage = GEN1_BATTLE_OFF;
        g.language = 0;
        g.trigger = NULL;
        return;
    }
    g.language = language;
    g.trigger = trigger;
    if (g.stage == GEN1_BATTLE_DONE) return;
    if (g.stage == GEN1_BATTLE_OFF && !g.trading) g.stage = GEN1_BATTLE_WAITING;
}

enum gen1_battle_stage gen1BattleStage(const struct UDSWire *wire)
{
    return g.installed && g.wire == wire ? g.stage : GEN1_BATTLE_OFF;
}
