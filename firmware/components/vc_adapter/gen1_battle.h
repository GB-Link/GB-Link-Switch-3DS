/* Copyright 2026 Gr3nSkyDragon. Licensed under GPLv3 or any later version.
 * Standalone Gen 1 cartridge <-> 3DS VC battle synchronization. */
#ifndef GEN1_BATTLE_H
#define GEN1_BATTLE_H

#include <stdbool.h>
#include <stdint.h>

struct UDSWire;

enum gen1_battle_stage {
    GEN1_BATTLE_OFF = 0,
    GEN1_BATTLE_WAITING = 1,
    GEN1_BATTLE_RAW = 2,
    GEN1_BATTLE_DONE = 3,
    GEN1_BATTLE_FAILED = 4,
};

/* Installs the hook on the wrapper's UDS wire. */
void gen1BattleAttach(struct UDSWire *wire);

/* Updates whether this standalone session can host the VC-side battle payload. */
void gen1BattleConfigure(struct UDSWire *wire, bool eligible, uint32_t comm_id);

enum gen1_battle_stage gen1BattleStage(const struct UDSWire *wire);
uint8_t gen1BattleLanguageFromRoom(uint32_t comm_id);

#endif
