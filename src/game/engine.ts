// Server-authoritative Dark Forest RPG engine. For verified users the server
// owns all state and RNG; the client is a renderer that submits actions.
// Scores cannot be forged: they only ever exist here, computed by this engine.

export type CharacterClass = 'miner' | 'shielder' | 'trader' | 'technomancer';
export type Biome = 'north' | 'south' | 'east' | 'west';
export type StatusEffect = 'poisoned' | 'stunned' | 'buffed' | 'bleeding' | 'burning' | null;
export type DTile = 'entry' | 'empty' | 'combat' | 'chest' | 'merchant' | 'junk' | 'stairs' | 'boss' | 'trapdoor';
export interface DFloor {
  w: number; h: number;
  pos: { x: number; y: number };
  entry: { x: number; y: number };
  tiles: Record<string, DTile>;       // "x,y" → tile
  stairs: { x: number; y: number; deadEnd: boolean; up?: boolean }[];
  revealed: string[];                 // discovered tile keys
  isDeadEnd?: boolean;
}
export type Slot = 'weapon' | 'armor' | 'trinket';
export type Phase =
  | 'hub' | 'explore' | 'combat' | 'chest' | 'field-shop'
  | 'trap' | 'ally' | 'boss-warning' | 'town' | 'dungeon' | 'monastery' | 'dexit' | 'dead';

export interface Player {
  username: string; class: CharacterClass; level: number; hp: number; maxHp: number;
  atk: number; def: number; xp: number; xpNeeded: number; zatoshis: number;
  gear: string[]; inventory: string[]; score: number; ap: number;
  status: StatusEffect; statusTurns: number;
  zk: number; maxZk: number;      // zero-knowledge energy — fuels specials
  equipped: string[];             // subset of gear; bonuses applied via effStats
  rebirthAt?: number;             // set on death; rebirth allowed after it passes
  drunk?: number;                 // turns of inebriation (+ATK/+ZK/+crit, -DEF, +flee)
  hangover?: number;              // turns of hangover (-ATK/-DEF/-ZK, +flee)
  hangoverPending?: number;       // hangover length queued to hit when the buzz fades
  hangoverXp?: number;            // XP awarded when the hangover finally clears
}
export interface EnemyState {
  name: string; flavor: string; hp: number; maxHp: number;
  atk: number; def: number; xpReward: number; zatReward: number; isBoss: boolean;
}
export interface RunState {
  player: Player;
  mapPos: { x: number; y: number };
  miniMap: Record<string, string>;
  biome: Biome;
  restedOnce: boolean;
  shielding: boolean;
  phase: Phase;
  enemy: EnemyState | null;
  chestOpened: boolean;
  chestContents: string;
  shopItems: string[];
  allyBuff: { stat: string; amount: number; msg: string } | null;
  exits?: Record<Biome, boolean>; // rolled per hub visit; false = barred this visit
  town?: string | null;           // name of the town currently visited
  enemyFrozen?: number;           // turns the enemy loses to frozen time
  dungeon?: {
    key: string; name: string; kind: 'dungeon' | 'pit' | 'ruin' | 'tower';
    floor: number; floors: number; cleared?: boolean;
    floorData: DFloor;
    parent?: { floor: number; data: DFloor } | null; // saved floor to return to from a dead-end
    history?: Record<number, DFloor>;                // discovered floors (for the full map)
  } | null;
  visits?: Record<string, number>;   // location key → times entered
  dexit?: { first: boolean; name: string; tower: boolean } | null; // dungeon exit screen payload
  towersCleared?: string[];          // conquered tower keys (teleport network)
  looted?: string[];              // location keys already plundered / blessed
  restCooldown?: number;          // moves until wild camping is allowed again
}
export type Action =
  | { type: 'go'; dir: Biome }
  | { type: 'rest' }
  | { type: 'attack' } | { type: 'shield' } | { type: 'special' } | { type: 'run' }
  | { type: 'use-item'; item: string }
  | { type: 'equip'; item: string } | { type: 'unequip'; item: string }
  | { type: 'open-chest' }
  | { type: 'buy'; item: string } | { type: 'sell'; item: string }
  | { type: 'accept-ally' }
  | { type: 'fight-boss' }
  | { type: 'descend' } | { type: 'dmove'; dir: Biome } | { type: 'ascend' } | { type: 'dleave' }
  | { type: 'wait' } | { type: 'teleport'; to: string }
  | { type: 'town-rest' } | { type: 'town-bench' } | { type: 'drink'; item: string }
  | { type: 'rebirth' }
  | { type: 'continue' };

export interface StepResult { state: RunState; log: string[] }

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_INV = 5;
export const MAX_AP = 10;
// Exponential leveling: quick first levels, then a real climb.
export function xpFor(level: number): number { return Math.round(20 * Math.pow(level, 1.6)); }
export const REBIRTH_MS = 6 * 3600 * 1000;
export const SPECIAL_COST: Record<CharacterClass, number> = { miner: 4, shielder: 4, trader: 4, technomancer: 6 };
export const SLOT_CAP: Record<Slot, number> = { weapon: 1, armor: 1, trinket: 2 };

const CLASS_STATS: Record<CharacterClass, { hp: number; atk: number; def: number; zk: number; label: string }> = {
  miner:        { hp: 140, atk: 10, def: 6,  zk: 6,  label: 'MINER'        },
  shielder:     { hp: 100, atk: 12, def: 10, zk: 8,  label: 'SHIELDER'     },
  trader:       { hp: 80,  atk: 14, def: 4,  zk: 6,  label: 'TRADER'       },
  technomancer: { hp: 90,  atk: 9,  def: 5,  zk: 14, label: 'TECHNOMANCER' },
};

// ─── Item catalog ─────────────────────────────────────────────────────────────
// rarity 'relic' items have cost 0: never stocked, only found (chests/boss).
export interface CatalogItem {
  name: string; desc: string; cost: number;
  rarity: 'common' | 'uncommon' | 'rare' | 'relic';
  slot?: Slot; atk?: number; def?: number; zk?: number;
  consumable?: boolean; swift?: boolean; combatOnly?: boolean;
  use?: 'heal50' | 'healfull' | 'antidote' | 'zk' | 'bomb' | 'freeze'
      | 'hp25' | 'ap2' | 'cider' | 'errata' | 'scrollatk' | 'scrolldef' | 'scrollzk'
      | 'curebleed' | 'cureburn' | 'cureall' | 'panacea'
      | 'hp120' | 'zk14' | 'zk30' | 'ap5' | 'apfull' | 'superfull';
}
export const CATALOG: CatalogItem[] = [
  // consumables
  { name:'ZEC Elixir',    desc:'Restore 50 HP',                          cost:150,  rarity:'common',   consumable:true, use:'heal50' },
  { name:'Full Restore',  desc:'Restore all HP',                         cost:400,  rarity:'uncommon', consumable:true, use:'healfull' },
  { name:'Antidote',      desc:'Cure poison',                            cost:80,   rarity:'common',   consumable:true, use:'antidote' },
  { name:'ZK Vial',       desc:'+6 ZK',                                  cost:120,  rarity:'common',   consumable:true, use:'zk' },
  { name:'Entropy Bomb',  desc:'30 dmg, ignores DEF (combat only)',      cost:350,  rarity:'uncommon', consumable:true, combatOnly:true, use:'bomb' },
  { name:'Chrono Shard',  desc:'Freeze time — enemy loses 2 turns, costs none of yours', cost:800, rarity:'rare', consumable:true, combatOnly:true, swift:true, use:'freeze' },
  { name:'Sapling Tea',    desc:'+25 HP — brewed from young notes',                 cost:60,  rarity:'common',   consumable:true, use:'hp25' },
  { name:"Miner's Coffee", desc:'+2 AP — proof-of-wakefulness',                     cost:200, rarity:'uncommon', consumable:true, use:'ap2' },
  { name:'Orchard Cider',  desc:'+30 HP +2 ZK — pressed, never disclosed',          cost:150, rarity:'uncommon', consumable:true, use:'cider' },
  { name:'Errata Sheet',   desc:'Cures status, +20 HP — corrections welcome',       cost:100, rarity:'common',   consumable:true, use:'errata' },
  { name:'Coagulant Patch', desc:'Stops bleeding, +15 HP',                          cost:90,  rarity:'common',   consumable:true, use:'curebleed' },
  { name:'Firewall Salve',  desc:'Douses burning, +15 HP',                          cost:90,  rarity:'common',   consumable:true, use:'cureburn' },
  { name:'Full Node Resync',desc:'Cures ALL status + restores 60 HP',               cost:280, rarity:'uncommon', consumable:true, use:'cureall' },
  { name:'Panacea Proof',   desc:'Cures ALL status, full HP — a healing whitepaper',cost:500, rarity:'rare',     consumable:true, use:'panacea' },
  { name:'Whitepaper: The Halving Thesis',   desc:'+1 ATK, permanent — supply shock, applied',   cost:900, rarity:'rare', consumable:true, use:'scrollatk' },
  { name:'Whitepaper: On Shielded Foraging', desc:'+1 DEF, permanent — forage unobserved',       cost:900, rarity:'rare', consumable:true, use:'scrolldef' },
  { name:'Whitepaper: Zero Knowledge, Full Confidence', desc:'+1 max ZK, permanent — read twice, understand once', cost:900, rarity:'rare', consumable:true, use:'scrollzk' },
  // — HP tiers — (small Sapling Tea / med ZEC Elixir already exist)
  { name:'ZEC Draught',    desc:'Restore 120 HP (large)',                 cost:340,  rarity:'uncommon', consumable:true, use:'hp120' },
  // — ZK tiers — (small ZK Vial already exists)
  { name:'ZK Flask',       desc:'+14 ZK (medium)',                        cost:260,  rarity:'uncommon', consumable:true, use:'zk14' },
  { name:'ZK Cask',        desc:'+30 ZK (large)',                         cost:520,  rarity:'rare',     consumable:true, use:'zk30' },
  // — AP tiers — (small Miner's Coffee already exists)
  { name:'Double Espresso', desc:'+5 AP (medium)',                        cost:400,  rarity:'uncommon', consumable:true, use:'ap5' },
  { name:'Cold Brew Barrel', desc:'Restore all AP (large)',              cost:700,  rarity:'rare',     consumable:true, use:'apfull' },
  // — the crown jewel: full everything, very rare —
  { name:"Satoshi's Reserve", desc:'Restores HP, ZK and AP to full + cures all — a legend in a bottle', cost:2500, rarity:'rare', consumable:true, use:'superfull' },
  // weapons
  { name:'Rusty Pick',           slot:'weapon', atk:2,         desc:'+2 ATK — it remembers the mines',      cost:100,  rarity:'common' },
  { name:'ZK Tome',              slot:'weapon', atk:5,         desc:'+5 ATK — knowledge is damage',         cost:300,  rarity:'common' },
  { name:"Validator's Blade",    slot:'weapon', atk:8,         desc:'+8 ATK — cuts invalid state',          cost:700,  rarity:'uncommon' },
  { name:"Technomancer's Staff", slot:'weapon', atk:6, zk:4,   desc:'+6 ATK +4 ZK — physical and magical',  cost:900,  rarity:'uncommon' },
  { name:'Halving Scythe',       slot:'weapon', atk:12,        desc:'+12 ATK — supply must fall',           cost:2000, rarity:'rare' },
  { name:'Genesis Hammer',       slot:'weapon', atk:16, def:2, desc:'+16 ATK +2 DEF — block zero energy',   cost:0,    rarity:'relic' },
  // armor
  { name:'Sapling Armor',     slot:'armor', def:5,          desc:'+5 DEF',                                cost:220,  rarity:'common' },
  { name:'Merkle Shield',     slot:'armor', def:8,          desc:'+8 DEF — every hit verified',           cost:500,  rarity:'common' },
  { name:'Shielded Cloak',    slot:'armor', atk:3, def:3,   desc:'+3 ATK +3 DEF',                         cost:420,  rarity:'uncommon' },
  { name:'Orchard Plate',     slot:'armor', def:12,         desc:'+12 DEF — grown, not forged',           cost:1200, rarity:'rare' },
  { name:'Nullifier Carapace',slot:'armor', def:16, zk:2,   desc:'+16 DEF +2 ZK — shed by the depths',    cost:0,    rarity:'relic' },
  // trinkets
  { name:'Dust Charm',         slot:'trinket', zk:2,                desc:'+2 ZK — small amounts, unlinkable',   cost:250,  rarity:'common' },
  { name:'Nym Ring',           slot:'trinket', def:2, zk:2,         desc:'+2 DEF +2 ZK — wear a different name',cost:400,  rarity:'uncommon' },
  { name:'Viewing Key Amulet', slot:'trinket', atk:2, zk:3,         desc:'+2 ATK +3 ZK — see without spending', cost:600,  rarity:'uncommon' },
  { name:'Diversifier Band',   slot:'trinket', atk:3, def:3, zk:3,  desc:'+3 all — many addresses, one you',    cost:1500, rarity:'rare' },
  { name:"Satoshi's Coin",     slot:'trinket', atk:5, def:5, zk:5,  desc:'+5 all — spend it never',             cost:0,    rarity:'relic' },
];
export function CAT(name: string): CatalogItem | undefined { return CATALOG.find((c) => c.name === name); }
export function shopItemMeta(name: string) {
  const c = CAT(name);
  return c ? { name: c.name, desc: c.desc, cost: c.cost, consumable: !!c.consumable, slot: c.slot ?? null, rarity: c.rarity, swift: !!c.swift, combatOnly: !!c.combatOnly } : null;
}
const RELICS = CATALOG.filter((c) => c.rarity === 'relic');
const STOCKABLE = CATALOG.filter((c) => c.cost > 0);

// ─── Economy — every market prices differently ────────────────────────────────
// Towns have their own margins. Field merchants discount medicine (they want
// you alive to buy again) and gouge on steel (no competition in a clearing).
export const TOWN_ECON: Record<string, { buy: number; sell: number }> = {
  'Sapling Hollow': { buy: 1.0,  sell: 0.50 },
  'Orchard Gate':   { buy: 0.9,  sell: 0.55 }, // "trade loud" — merchant town
  'Nullhaven':      { buy: 1.15, sell: 0.60 }, // remote; pays well, charges worse
};
const FIELD_ECON = { buyConsumable: 0.8, buyEquipment: 1.25, sell: 0.40 };

export function buyPrice(name: string, ctx: string, cls: CharacterClass): number {
  const c = CAT(name); if (!c || c.cost <= 0) return 0;
  let mult: number;
  if (ctx === 'field') mult = c.consumable ? FIELD_ECON.buyConsumable : FIELD_ECON.buyEquipment;
  else mult = (TOWN_ECON[ctx]?.buy ?? 1.0);
  if (cls === 'trader') mult *= 0.8;
  return Math.max(1, Math.floor(c.cost * mult));
}
export function sellPrice(name: string, ctx: string, cls: CharacterClass): number {
  const c = CAT(name); if (!c || c.cost <= 0) return 0; // relics refuse to be priced
  let mult = ctx === 'field' ? FIELD_ECON.sell : (TOWN_ECON[ctx]?.sell ?? 0.5);
  if (cls === 'trader') mult *= 1.1; // traders haggle both directions
  return Math.max(1, Math.floor(c.cost * mult));
}

// Effective stats = base + equipped bonuses. Base stats stay pure (level-ups
// mutate base; equipment never does).
// Tavern menu — on-brand juices. str drives xp/drunk/hangover magnitude.
export interface Drink { name: string; desc: string; cost: number; xp: number; drunk: number; hang: number; }
export const DRINKS: Drink[] = [
  { name:'Merkle Mead',         desc:'light honey brew — proof you had fun',        cost:40,  xp:4,  drunk:5,  hang:3  },
  { name:'Cold Storage Cider',  desc:'crisp, kept offline, hits later',             cost:60,  xp:7,  drunk:7,  hang:6  },
  { name:'51% Ale',             desc:'enough of these and you control the round',   cost:80,  xp:10, drunk:9,  hang:9  },
  { name:'Proof-of-Steak Stout',desc:'thick, dark, validated by your liver',        cost:110, xp:15, drunk:11, hang:13 },
  { name:'Gas Fee Gin',         desc:'expensive and it hurts — worth it, barely',   cost:150, xp:22, drunk:13, hang:19 },
];
export function DRINK(name: string): Drink | undefined { return DRINKS.find((d) => d.name === name); }

export function effStats(p: Player): { atk: number; def: number; zkMax: number } {
  let atk = p.atk, def = p.def, zkMax = p.maxZk;
  for (const n of p.equipped ?? []) {
    const c = CAT(n);
    if (c) { atk += c.atk ?? 0; def += c.def ?? 0; zkMax += c.zk ?? 0; }
  }
  // Drunk: bold and sloppy. Hungover: weak and sour.
  if ((p.drunk ?? 0) > 0)    { atk = Math.round(atk * 1.30); def = Math.round(def * 0.75); zkMax += 6; }
  if ((p.hangover ?? 0) > 0) { atk = Math.round(atk * 0.80); def = Math.round(def * 0.80); zkMax = Math.max(1, zkMax - 4); }
  return { atk, def, zkMax };
}
// Advance inebriation by `n` turns. Buzz fading queues the hangover; hangover
// clearing pays out the "good time" XP. Returns nothing; mutates p in place.
function tickBooze(p: Player, n: number, log: string[]) {
  if ((p.drunk ?? 0) > 0) {
    p.drunk = Math.max(0, (p.drunk ?? 0) - n);
    if (p.drunk === 0 && (p.hangoverPending ?? 0) > 0) {
      p.hangover = (p.hangover ?? 0) + (p.hangoverPending ?? 0);
      p.hangoverPending = 0;
      log.push('> The buzz fades. The hangover arrives. Regret is a stablecoin.');
    }
  } else if ((p.hangover ?? 0) > 0) {
    p.hangover = Math.max(0, (p.hangover ?? 0) - n);
    if (p.hangover === 0) {
      const gained = p.hangoverXp ?? 0;
      p.hangoverXp = 0;
      if (gained > 0) { p.xp += gained; log.push(`> Hangover clears. You survived. +${gained} XP (nostalgia).`); }
      else log.push('> Hangover clears. You feel human-adjacent again.');
    }
  }
}
function slotCount(p: Player, slot: Slot): number {
  return (p.equipped ?? []).filter((n) => CAT(n)?.slot === slot).length;
}
// Auto-equip on acquire when a slot is free; returns log line suffix.
function autoEquip(p: Player, name: string): string {
  const c = CAT(name);
  if (!c?.slot) return '';
  if (slotCount(p, c.slot) < SLOT_CAP[c.slot]) { p.equipped = [...(p.equipped ?? []), name]; return ' (equipped)'; }
  return ' (carried — see [E]quip)';
}

// ─── Fixed locations ──────────────────────────────────────────────────────────
// Towns are safe; dungeons/pits are multi-floor dives scaled to your level at
// entry; monasteries are peaceful and generous. `hidden` locations get no
// compass indicator — you stumble onto them, and they GUARANTEE epic loot.
export interface MapLocation {
  name: string; kind: 'town' | 'village' | 'dungeon' | 'monastery' | 'pit' | 'ruin' | 'tower';
  floors?: number;
  motto?: string; hidden?: boolean;
}
export const LOCATIONS: Record<string, MapLocation> = {
  '0,0':   { kind: 'town', name: 'Sapling Hollow', motto: 'every giant tree was once a note' },
  '5,3':   { kind: 'town', name: 'Orchard Gate',   motto: 'trade loud, live quiet' },
  '-2,5':  { kind: 'town', name: 'Nullhaven',      motto: 'what happens here never happened' },
  '4,-2':  { kind: 'dungeon', name: 'The Orphaned Vault', motto: 'blocks nobody claimed' },
  '-3,-1': { kind: 'dungeon', name: 'Reorg Barrow',       motto: 'history, rewritten, buried' },
  '7,7':   { kind: 'pit', name: 'The Forgotten Prune',    motto: 'data the chain chose to lose', hidden: true },
  '1,-6':  { kind: 'pit', name: 'Genesis Pit',            motto: 'block zero has a basement',    hidden: true },
  '-5,2':  { kind: 'monastery', name: 'Monastery of the Silent Sync', motto: 'we verify. we do not speak.', hidden: true },
  '8,-3':  { kind: 'monastery', name: 'Cloister of Lost Keys',        motto: 'what cannot be spent cannot be stolen', hidden: true },
  // small towns
  '2,-4':  { kind: 'town', name: 'Byte Village',   motto: 'small blocks, big hearts' },
  '-6,-3': { kind: 'town', name: 'Hashford',       motto: 'the difficulty is us' },
  '3,6':   { kind: 'town', name: 'Faucet Falls',   motto: 'first drink is on the house (the rest are not)' },
  // small / medium dungeons
  '6,0':   { kind: 'dungeon', name: 'Stale Block Crypt', motto: 'confirmed, then forgotten', floors: 3 },
  '-4,4':  { kind: 'dungeon', name: 'Dust Catacomb',     motto: 'unspendable and unquiet',   floors: 3 },
  '9,2':   { kind: 'dungeon', name: 'Mempool Mire',      motto: 'stuck transactions, stuck souls', floors: 4 },
  // hidden RUINS — no map marker until stumbled upon; the loot is worth it
  '11,-7': { kind: 'ruin', name: 'The Sunken Testnet',   motto: 'it was only ever practice. it killed anyway', hidden: true, floors: 5 },
  '-9,6':  { kind: 'ruin', name: 'Vault of Ancient Keys', motto: 'seed phrases older than the chain',        hidden: true, floors: 6 },
  '-8,-8': { kind: 'ruin', name: 'The First Fork',        motto: 'where the timeline split and something stayed', hidden: true, floors: 5 },
  // Four watchtowers — distant, equidistant. Climb to conquer; conquered
  // towers form a teleport network among themselves.
  '0,-13':  { kind: 'tower', name: 'North Tower — Spire of Finality',   motto: 'confirmations all the way up', floors: 4 },
  '0,13':   { kind: 'tower', name: 'South Tower — Beacon of Consensus', motto: 'agree, or climb down',          floors: 4 },
  '13,0':   { kind: 'tower', name: 'East Tower — Watch of the Mempool', motto: 'it sees every pending sin',     floors: 4 },
  '-13,0':  { kind: 'tower', name: 'West Tower — Keep of Cold Storage', motto: 'nothing warm survives the top', floors: 4 },
  // Villages — humble, plentiful, spread thin. Smaller stock than towns.
  '3,-8':   { kind: 'village', name: 'Merkleton',        motto: 'everyone here is related by hash' },
  '-7,1':   { kind: 'village', name: 'Hashendale',       motto: 'we round down, always' },
  '6,5':    { kind: 'village', name: 'Nonce-upon-Tyne',  motto: 'used exactly once, like all of us' },
  '-4,-6':  { kind: 'village', name: 'Zatoshi Crossing', motto: 'population: a few good outputs' },
  '10,-2':  { kind: 'village', name: 'Ledgerwick',       motto: 'balances kept, gossip immutable' },
  '-10,-2': { kind: 'village', name: 'Gwei Meadows',     motto: 'cheap land, expensive feelings' },
  '2,9':    { kind: 'village', name: 'Little Sapling',   motto: 'it will be a note someday' },
  '-2,-9':  { kind: 'village', name: 'Bloomfield',       motto: 'probably has what you need' },
};
export const TOWNS: Record<string, { name: string; motto: string }> = Object.fromEntries(
  Object.entries(LOCATIONS).filter(([, l]) => l.kind === 'town').map(([k, l]) => [k, { name: l.name, motto: l.motto ?? '' }]),
);
const LOC_GLYPH: Record<MapLocation['kind'], string> = { town: 'T', village: 'V', dungeon: 'D', monastery: 'M', pit: 'P', ruin: 'R', tower: '♜' };

const ENEMY_POOL: Array<Omit<EnemyState, 'hp'> & { lootTable: string[]; statusChance?: { effect: StatusEffect; chance: number } }> = [
  { name:'Chain Spy',          flavor:'Scans for unshielded transactions.',        maxHp:30,  atk:7,  def:2,  xpReward:12,  zatReward:80,   isBoss:false, lootTable:['ZEC Elixir','ZK Vial','Sapling Armor'],          statusChance:{effect:'stunned',  chance:0.10} },
  { name:'Transparent Troll',  flavor:'Despises financial privacy.',               maxHp:45,  atk:10, def:3,  xpReward:18,  zatReward:140,  isBoss:false, lootTable:['ZEC Elixir','ZK Tome','Rusty Pick'] },
  { name:'Deanonymizer',       flavor:'Attempts to link your addresses.',          maxHp:65,  atk:15, def:5,  xpReward:28,  zatReward:260,  isBoss:false, lootTable:['Sapling Armor','Dust Charm','Full Restore'],     statusChance:{effect:'poisoned', chance:0.20} },
  { name:'Sybil Node',         flavor:'Floods the network with fake identities.',  maxHp:85,  atk:20, def:8,  xpReward:40,  zatReward:420,  isBoss:false, lootTable:['Merkle Shield','Nym Ring','Full Restore'],       statusChance:{effect:'stunned',  chance:0.15} },
  { name:'Block Withholder',   flavor:'Disrupts the consensus chain.',             maxHp:110, atk:25, def:12, xpReward:55,  zatReward:600,  isBoss:false, lootTable:["Validator's Blade",'Shielded Cloak','ZK Tome'],  statusChance:{effect:'poisoned', chance:0.25} },
  { name:'Surveillance Dragon',flavor:'The ultimate enemy of financial privacy.',  maxHp:220, atk:32, def:16, xpReward:200, zatReward:2000, isBoss:true,  lootTable:['Halving Scythe','Orchard Plate','Diversifier Band'], statusChance:{effect:'poisoned', chance:0.30} },
  // — new wilds: easy/common —
  { name:'Dust Mite',          flavor:'A speck of unspent change with teeth.',      maxHp:22,  atk:5,  def:1,  xpReward:9,   zatReward:50,   isBoss:false, lootTable:['Sapling Tea','ZK Vial'] },
  { name:'Mempool Gremlin',    flavor:'Congests everything it touches.',            maxHp:34,  atk:8,  def:2,  xpReward:13,  zatReward:90,   isBoss:false, lootTable:['ZEC Elixir','Antidote'],                          statusChance:{effect:'stunned',  chance:0.10} },
  // — new wilds: mid —
  { name:'Fee Sniper',         flavor:'Front-runs your every move.',                maxHp:70,  atk:17, def:6,  xpReward:30,  zatReward:280,  isBoss:false, lootTable:['ZK Tome','Nym Ring'],                             statusChance:{effect:'bleeding', chance:0.20} },
  { name:'Rug Puller',         flavor:'Smiles right up until it doesn\'t.',         maxHp:95,  atk:22, def:9,  xpReward:44,  zatReward:500,  isBoss:false, lootTable:['Shielded Cloak','Full Restore'],                  statusChance:{effect:'poisoned', chance:0.22} },
];

// Dungeon-specific bestiary. Nastier, statusy, deeper-biased.
const DUNGEON_POOL: Array<Omit<EnemyState, 'hp'> & { lootTable: string[]; statusChance?: { effect: StatusEffect; chance: number } }> = [
  { name:'Cold Wallet Wraith', flavor:'Frozen assets, colder grip.',                maxHp:80,  atk:18, def:10, xpReward:34,  zatReward:320,  isBoss:false, lootTable:['Merkle Shield','ZK Vial'],                        statusChance:{effect:'stunned',  chance:0.25} },
  { name:'Nonce Golem',        flavor:'Hashes until something breaks. Usually you.',maxHp:130, atk:24, def:14, xpReward:52,  zatReward:520,  isBoss:false, lootTable:["Validator's Blade",'Orchard Plate'],              statusChance:{effect:'burning',  chance:0.20} },
  { name:'Fork Spectre',       flavor:'Two histories, one of them fatal.',          maxHp:100, atk:26, def:8,  xpReward:48,  zatReward:460,  isBoss:false, lootTable:['ZK Tome','Full Restore'],                         statusChance:{effect:'bleeding', chance:0.28} },
  { name:'Ledger Lich',        flavor:'Remembers every transaction you regret.',    maxHp:160, atk:28, def:16, xpReward:70,  zatReward:700,  isBoss:false, lootTable:['Shielded Cloak','Diversifier Band'],              statusChance:{effect:'poisoned', chance:0.30} },
  { name:'Mimic Contract',     flavor:'It looked like a chest. It lied. On-chain.', maxHp:90,  atk:30, def:6,  xpReward:55,  zatReward:900,  isBoss:false, lootTable:['Chrono Shard','Full Restore'],                    statusChance:{effect:'burning',  chance:0.25} },
  { name:'Bagholder Zombie',   flavor:'Still holding. Still shambling.',            maxHp:110, atk:20, def:12, xpReward:46,  zatReward:400,  isBoss:false, lootTable:['ZEC Elixir','Errata Sheet'],                     statusChance:{effect:'bleeding', chance:0.18} },
];

// One end-boss per dungeon/pit location key. Absurd, on-brand, brutal.
const DUNGEON_BOSSES: Record<string, Omit<EnemyState, 'hp'> & { lootTable: string[]; statusChance?: { effect: StatusEffect; chance: number } }> = {
  '4,-2':  { name:'The Custodian of Lost Coins', flavor:'It files you under "unclaimed".',        maxHp:260, atk:34, def:18, xpReward:220, zatReward:2600, isBoss:true, lootTable:['Halving Scythe','Orchard Plate'],       statusChance:{effect:'stunned',  chance:0.30} },
  '-3,-1': { name:'Chainsplit, the Two-Headed',  flavor:'Cannot agree with itself on your death.', maxHp:300, atk:30, def:14, xpReward:240, zatReward:2800, isBoss:true, lootTable:['Diversifier Band','Shielded Cloak'],     statusChance:{effect:'bleeding', chance:0.30} },
  '7,7':   { name:'The Pruned One',              flavor:'Data the chain chose to forget, fighting back.', maxHp:340, atk:38, def:20, xpReward:280, zatReward:3400, isBoss:true, lootTable:['Genesis Hammer'],           statusChance:{effect:'burning',  chance:0.30} },
  '1,-6':  { name:'Block Zero Leviathan',        flavor:'It was here before consensus. It is patient.', maxHp:380, atk:42, def:22, xpReward:320, zatReward:4000, isBoss:true, lootTable:["Satoshi's Coin"],           statusChance:{effect:'poisoned', chance:0.30} },
  '11,-7': { name:'The Testnet Revenant',        flavor:'A bug that learned to hold a grudge.',          maxHp:360, atk:40, def:20, xpReward:300, zatReward:3600, isBoss:true, lootTable:['Genesis Hammer'],            statusChance:{effect:'burning',  chance:0.30} },
  '-9,6':  { name:'The Keyholder',               flavor:'It owns every address you ever forgot.',        maxHp:400, atk:44, def:24, xpReward:340, zatReward:4400, isBoss:true, lootTable:['Nullifier Carapace'],        statusChance:{effect:'bleeding', chance:0.30} },
  '-8,-8': { name:'Genesis, the Undivided',      flavor:'The half of the fork that refused to die.',     maxHp:440, atk:46, def:26, xpReward:380, zatReward:5000, isBoss:true, lootTable:["Satoshi's Coin"],           statusChance:{effect:'poisoned', chance:0.35} },
};

const BIOME_ENC: Record<Biome, number[]> = {
  north: [42, 62, 73, 82, 90, 100],
  south: [28, 50, 65, 75, 86, 100],
  east:  [30, 52, 72, 80, 90, 100],
  west:  [55, 70, 78, 85, 92, 100],
};
const TRAP_FLAVORS = [
  'A packet sniffer catches you off-guard!',
  'You step into a transparent address trap!',
  'A honeypot drains your energy!',
  'Metadata leaks — you take psychic damage!',
];
const ALLY_BUFFS = [
  { msg:'A friendly node grants +10 ATK for your next fight.',  stat:'atk', amount:10 },
  { msg:'A shielded miner shares armor. +8 DEF until next hub.',stat:'def', amount:8  },
  { msg:'A ZEC maximalist patches your wounds. +40 HP.',        stat:'hp',  amount:40 },
];
const NOTHING_FLAVORS = [
  'You wander through encrypted fog. Nothing stirs.',
  'Silence. The chain hums quietly.',
  'A lone sapling node waves. You wave back.',
  'The air smells of zero-knowledge proofs.',
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

function rand(min: number, max: number) { return Math.floor(Math.random() * (max - min + 1)) + min; }

function levelUp(p: Player): Player {
  return { ...p, level: p.level + 1, xp: 0, xpNeeded: xpFor(p.level + 1), maxHp: p.maxHp + 10, hp: p.maxHp + 10, atk: p.atk + 2, def: p.def + 1 };
}

function spawnEnemy(level: number, biome: Biome): EnemyState {
  let pool = ENEMY_POOL.filter((e) => {
    if (e.isBoss) return level >= 10 && biome === 'west';
    if (biome === 'south') return e.maxHp <= 45;
    if (biome === 'north') return e.maxHp >= 45;
    if (biome === 'west')  return e.maxHp >= 65;
    return true;
  });
  if (!pool.length) pool = ENEMY_POOL.filter((e) => !e.isBoss);
  const t = pool[rand(0, pool.length - 1)];
  const sc = 1 + (level - 1) * 0.15;
  return {
    name: t.name, flavor: t.flavor, isBoss: t.isBoss,
    hp: Math.floor(t.maxHp * sc), maxHp: Math.floor(t.maxHp * sc),
    atk: Math.floor(t.atk * sc), def: Math.floor(t.def * sc),
    xpReward: t.xpReward, zatReward: Math.floor(t.zatReward * sc),
  };
}
function enemyDef(name: string) { return [...ENEMY_POOL, ...DUNGEON_POOL, ...Object.values(DUNGEON_BOSSES)].find((e) => e.name === name); }
// Damage-over-time per combat turn. Poison steady, bleed heavier, burn decays.
// Returns updated player; pushes a log line. Ticks statusTurns down.
function tickStatus(p: Player, log: string[]): Player {
  if (!p.status || p.status === 'buffed' || p.status === 'stunned') return p;
  const dmg = p.status === 'bleeding' ? 8 : p.status === 'burning' ? Math.max(3, 10 - (3 - p.statusTurns) * 3) : 5;
  const icon = p.status === 'bleeding' ? '🩸' : p.status === 'burning' ? '🔥' : '☠';
  const label = p.status === 'bleeding' ? 'Bleed' : p.status === 'burning' ? 'Burn' : 'Poison';
  let np = { ...p, hp: p.hp - dmg, statusTurns: p.statusTurns - 1 };
  if (np.statusTurns <= 0) np = { ...np, status: null };
  log.push(`${icon} ${label}: -${dmg}`);
  return np;
}
function spawnDungeonEnemy(playerLevel: number, floor: number, floors: number): EnemyState {
  // Difficulty ramps by depth AND tracks the player. Upper floors are soft.
  const frac = floors > 0 ? floor / floors : 1;                       // 0..1 depth
  const easy = [...ENEMY_POOL, ...DUNGEON_POOL].filter((e) => !e.isBoss && e.maxHp <= 45);
  const mid  = DUNGEON_POOL.filter((e) => e.maxHp > 45 && e.maxHp <= 110);
  const hard = DUNGEON_POOL.filter((e) => e.maxHp >= 100);
  const tier = frac <= 0.34 ? easy : frac <= 0.67 ? mid : hard;
  const src = tier.length ? tier : DUNGEON_POOL;
  const t = src[rand(0, src.length - 1)];
  // enemy level: ~40% of player on floor 1, ramping to ~player+2 at the bottom
  const enemyLevel = Math.max(1, Math.min(playerLevel + 2, Math.round(playerLevel * (0.4 + 0.7 * frac))));
  const sc = 1 + (enemyLevel - 1) * 0.12;
  return { name:t.name, flavor:t.flavor, isBoss:false, hp:Math.floor(t.maxHp*sc), maxHp:Math.floor(t.maxHp*sc), atk:Math.floor(t.atk*sc), def:Math.floor(t.def*sc), xpReward:t.xpReward, zatReward:Math.floor(t.zatReward*sc) };
}
function spawnDungeonBoss(key: string, level: number): EnemyState {
  const t = DUNGEON_BOSSES[key] ?? DUNGEON_BOSSES['4,-2'];
  const sc = 1 + Math.max(0, level - 8) * 0.10;
  return { name:t.name, flavor:t.flavor, isBoss:true, hp:Math.floor(t.maxHp*sc), maxHp:Math.floor(t.maxHp*sc), atk:Math.floor(t.atk*sc), def:Math.floor(t.def*sc), xpReward:t.xpReward, zatReward:Math.floor(t.zatReward*sc) };
}

function dk(x: number, y: number) { return `${x},${y}`; }
function wordLevelLower(isTower: boolean) { return isTower ? 'level' : 'floor'; }
function revealAround(fd: DFloor, x: number, y: number) {
  for (const [dx, dy] of [[0,0],[1,0],[-1,0],[0,1],[0,-1]] as const) {
    const k = dk(x + dx, y + dy);
    if (fd.tiles[k] && !fd.revealed.includes(k)) fd.revealed.push(k);
  }
}
// Procedural floor. Long-biased halls, 1-3 stairs (1 likeliest), sometimes one
// stair is a dead-end into a bonus room. Boss floor holds only the boss.
function genDungeonFloor(floor: number, floors: number, deadEnd: boolean): DFloor {
  if (deadEnd) {
    const w = rand(2, 3), h = rand(3, 4);
    const entry = { x: Math.floor(w / 2), y: h - 1 };
    const tiles: Record<string, DTile> = {};
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) tiles[dk(x, y)] = 'empty';
    tiles[dk(entry.x, entry.y)] = 'entry';
    const rr = rand(1, 100);
    tiles[dk(Math.floor(w / 2), 0)] = rr <= 45 ? 'chest' : rr <= 70 ? 'merchant' : rr <= 90 ? 'junk' : 'combat';
    return { w, h, pos: { ...entry }, entry, tiles, stairs: [], revealed: [dk(entry.x, entry.y)], isDeadEnd: true };
  }
  const longv = rand(1, 10) <= 9 ? rand(5, 9) : rand(10, 12);
  const shortv = rand(1, 10) <= 9 ? rand(2, 4) : rand(5, 6);
  const vertical = Math.random() < 0.5;
  const w = vertical ? shortv : longv, h = vertical ? longv : shortv;
  const entry = { x: Math.floor(w / 2), y: h - 1 };
  const tiles: Record<string, DTile> = {};
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) tiles[dk(x, y)] = 'empty';
  tiles[dk(entry.x, entry.y)] = 'entry';
  const fd: DFloor = { w, h, pos: { ...entry }, entry, tiles, stairs: [], revealed: [] };
  revealAround(fd, entry.x, entry.y);
  if (floor >= floors) { tiles[dk(Math.floor(w / 2), 0)] = 'boss'; return fd; }
  // candidate cells (not entry)
  const cells: { x: number; y: number }[] = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (!(x === entry.x && y === entry.y)) cells.push({ x, y });
  // scatter foes / merchant / junk (NO chests here — those are capped below)
  for (const c of cells) {
    const r = rand(1, 100);
    tiles[dk(c.x, c.y)] = r <= 30 ? 'combat' : r <= 36 ? 'merchant' : r <= 42 ? 'junk' : 'empty';
  }
  // stairs: prefer the far half (away from entry)
  const far = cells.filter((c) => c.y <= Math.floor(h / 2)).sort(() => Math.random() - 0.5);
  const pool = far.length ? far : cells.sort(() => Math.random() - 0.5);
  const nsRoll = rand(1, 100);
  const ns = Math.min(pool.length, nsRoll <= 60 ? 1 : nsRoll <= 90 ? 2 : 3);
  for (let i = 0; i < ns; i++) { const c = pool[i]; tiles[dk(c.x, c.y)] = 'stairs'; fd.stairs.push({ x: c.x, y: c.y, deadEnd: false }); }
  if (fd.stairs.length >= 2 && Math.random() < 0.5) fd.stairs[rand(0, fd.stairs.length - 1)].deadEnd = true;
  // chests: usually 0-1, hard cap 2 per floor
  const cRoll = rand(1, 100);
  const nChests = cRoll <= 40 ? 0 : cRoll <= 85 ? 1 : 2;
  const empty = cells.filter((c) => tiles[dk(c.x, c.y)] === 'empty').sort(() => Math.random() - 0.5);
  for (let i = 0; i < Math.min(nChests, empty.length); i++) tiles[dk(empty[i].x, empty[i].y)] = 'chest';
  // Rare trapdoor on a far empty tile — a nasty express elevator down.
  if (rand(1, 100) <= 15) {
    const empties = cells.filter((c) => tiles[dk(c.x, c.y)] === 'empty' && c.y <= Math.floor(h / 2));
    if (empties.length) { const c = empties[rand(0, empties.length - 1)]; tiles[dk(c.x, c.y)] = 'trapdoor'; }
  }
  return fd;
}
// A cramped pocket you fall INTO — one way out, and it's UP.
function genPocket(): DFloor {
  const w = rand(2, 3), h = rand(3, 4);
  const entry = { x: Math.floor(w / 2), y: h - 1 };
  const tiles: Record<string, DTile> = {};
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) tiles[dk(x, y)] = 'empty';
  tiles[dk(entry.x, entry.y)] = 'entry';
  // an up-exit at the top; occasionally a reward or a lurker on the way
  const ux = Math.floor(w / 2);
  tiles[dk(ux, 0)] = 'stairs';
  const rr = rand(1, 100);
  if (rr <= 30 && h >= 3) tiles[dk(ux, 1)] = 'chest';
  else if (rr <= 45 && h >= 3) tiles[dk(ux, 1)] = 'combat';
  const fd: DFloor = { w, h, pos: { ...entry }, entry, tiles, stairs: [{ x: ux, y: 0, deadEnd: false, up: true }], revealed: [], isDeadEnd: true };
  revealAround(fd, entry.x, entry.y);
  return fd;
}

function rollEnc(biome: Biome): 'combat' | 'chest' | 'field-shop' | 'trap' | 'ally' | 'nothing' {
  const w = BIOME_ENC[biome]; const r = rand(1, 100);
  if (r <= w[0]) return 'combat';
  if (r <= w[1]) return 'chest';
  if (r <= w[2]) return 'field-shop';
  if (r <= w[3]) return 'trap';
  if (r <= w[4]) return 'ally';
  return 'nothing';
}

const ALL_OPEN: Record<Biome, boolean> = { north: true, south: true, east: true, west: true };
// Per hub visit: 55% all open, 30% one barred, 15% two barred.
function rollExits(): Record<Biome, boolean> {
  const r = rand(1, 100);
  const barredCount = r <= 55 ? 0 : r <= 85 ? 1 : 2;
  const shuffled = (['north', 'south', 'east', 'west'] as Biome[]).sort(() => Math.random() - 0.5);
  const barred = new Set(shuffled.slice(0, barredCount));
  return { north: !barred.has('north'), south: !barred.has('south'), east: !barred.has('east'), west: !barred.has('west') };
}

function stockShop(count: number): string[] {
  return [...STOCKABLE].sort(() => Math.random() - 0.5).slice(0, count).map((c) => c.name);
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────

export function newRun(username: string, cls: CharacterClass): RunState {
  const s = CLASS_STATS[cls];
  return {
    player: {
      username, class: cls, level: 1, hp: s.hp, maxHp: s.hp, atk: s.atk, def: s.def,
      xp: 0, xpNeeded: xpFor(1), zatoshis: 500, gear: [], inventory: [], score: 0, ap: MAX_AP,
      status: null, statusTurns: 0, zk: s.zk, maxZk: s.zk, equipped: [], drunk: 0, hangover: 0, hangoverPending: 0, hangoverXp: 0,
    },
    mapPos: { x: 2, y: 2 }, miniMap: { '2,2': 'H' }, biome: 'south',
    restedOnce: false, shielding: false, phase: 'hub', enemy: null,
    chestOpened: false, chestContents: '', shopItems: [], allyBuff: null,
    exits: { ...ALL_OPEN }, town: null, enemyFrozen: 0,
  };
}

// Backfill runs saved before ZK / rebirth / exits / equipment existed.
export function normalizeRun(st: RunState): RunState {
  if (typeof st.player.zk !== 'number' || typeof st.player.maxZk !== 'number') {
    const zk = CLASS_STATS[st.player.class]?.zk ?? 6;
    st.player = { ...st.player, zk, maxZk: zk };
  }
  if (!st.exits) st.exits = { ...ALL_OPEN };
  if (!Array.isArray(st.looted)) st.looted = [];
  if (typeof st.player.drunk !== 'number') st.player = { ...st.player, drunk: 0, hangover: 0, hangoverPending: 0, hangoverXp: 0 };
  if (typeof st.restCooldown !== 'number') st.restCooldown = 0;
  if (!st.visits) st.visits = {};
  if (!Array.isArray(st.towersCleared)) st.towersCleared = [];
  if ((st.phase as string) === 'gameover') {
    st.phase = 'dead';
    if (!st.player.rebirthAt) st.player = { ...st.player, rebirthAt: 0 };
  }
  if (!Array.isArray(st.player.equipped)) {
    // Legacy gear had its bonuses baked into base stats. Un-bake them, then
    // re-equip the same items so effective stats come out unchanged.
    let p = { ...st.player, equipped: [] as string[] };
    for (const n of p.gear) {
      const c = CAT(n);
      if (c?.slot) p = { ...p, atk: p.atk - (c.atk ?? 0), def: p.def - (c.def ?? 0) };
    }
    for (const n of p.gear) autoEquip(p, n);
    st.player = p;
  }
  return st;
}

// ─── Combat internals ─────────────────────────────────────────────────────────

function resolveDefeat(st: RunState, log: string[]): RunState {
  const e = st.enemy!;
  log.push(`> ${e.name} DEFEATED!`);
  let p = { ...st.player };
  const es = effStats(p);
  const mult = p.class === 'trader' ? 1.2 : p.class === 'miner' ? 1.25 : 1;
  const zec = Math.floor(e.zatReward * mult);
  p = { ...p, xp: p.xp + e.xpReward, zatoshis: p.zatoshis + zec, score: p.score + e.xpReward * 10, zk: Math.min(p.zk + 2, es.zkMax) };
  log.push(`> +${e.xpReward} XP  +${zec} zat  +2 ZK`);
  const def = enemyDef(e.name);
  if (e.isBoss) {
    const unowned = RELICS.filter((r) => !p.gear.includes(r.name));
    if (unowned.length) {
      const relic = unowned[rand(0, unowned.length - 1)];
      p = { ...p, gear: [...p.gear, relic.name] };
      log.push(`> ★ RELIC: ${relic.name}!${autoEquip(p, relic.name)}`);
    } else {
      p = { ...p, zatoshis: p.zatoshis + 5000 };
      log.push('> ★ The hoard yields 5,000 zat.');
    }
  } else if (def && Math.random() < 0.30 && def.lootTable.length) {
    const drop = def.lootTable[rand(0, def.lootTable.length - 1)];
    const item = CAT(drop);
    if (item?.consumable && p.inventory.length < MAX_INV) { p = { ...p, inventory: [...p.inventory, drop] }; log.push(`> ✦ Drop: ${drop}`); }
    else if (item?.slot) { p = { ...p, gear: [...p.gear, drop] }; log.push(`> ✦ Drop: ${drop}${autoEquip(p, drop)}`); }
  }
  if (p.xp >= p.xpNeeded) { p = levelUp(p); log.push('', `★  LEVEL UP!  Level ${p.level}!  +10 HP +2 ATK +1 DEF`); }
  // Dungeon diving: victory returns you to the landing — or the treasure.
  if (st.dungeon) {
    if (st.dungeon.floor >= st.dungeon.floors) {
      const key = st.dungeon.key;
      // TOWER conquered → permanent teleport node, stays cleared forever.
      if (st.dungeon.kind === 'tower') {
        const already = (st.towersCleared ?? []).includes(key);
        if (!already) st.towersCleared = [...(st.towersCleared ?? []), key];
        const rares = CATALOG.filter((c) => c.rarity === 'rare' && c.slot);
        if (!already) { const g = rares[rand(0, rares.length - 1)]; p = { ...p, gear: [...p.gear, g.name] }; log.push('', `♜ ${st.dungeon.name} CONQUERED. The gate is yours forever.`, `  ★ ${g.name}!${autoEquip(p, g.name)}`); }
        const zats = rand(400, 1200); p = { ...p, zatoshis: p.zatoshis + zats };
        log.push(`  + ${zats} zat. Teleport network online.`);
        return { ...st, player: p, enemy: null, phase: 'dexit', dexit: { first: !already, name: st.dungeon.name, tower: true }, dungeon: null, enemyFrozen: 0 };
      }
      // cleared re-dive → XP only, modest zat, no hoard
      if (st.dungeon.cleared) {
        const zats = rand(200, 700); p = { ...p, zatoshis: p.zatoshis + zats };
        log.push('', `▼ The bottom, again. No hoard — the XP was real. +${zats} zat scavenged.`);
        return { ...st, player: p, enemy: null, phase: 'dexit', dexit: { first: false, name: st.dungeon.name, tower: false }, dungeon: null, enemyFrozen: 0 };
      }
      const isPit = st.dungeon.kind === 'pit';
      const isRuin = st.dungeon.kind === 'ruin';
      log.push('', `▼ ${st.enemy?.isBoss ? 'The boss falls. Behind its carcass, a quick way out.' : 'The bottom of ' + st.dungeon.name + '.'} The hoard is yours.`);
      if (isRuin) {
        const unowned = RELICS.filter((r) => !p.gear.includes(r.name));
        if (unowned.length) { const relic = unowned[rand(0, unowned.length - 1)]; p = { ...p, gear: [...p.gear, relic.name] }; log.push(`  ★★★ RELIC: ${relic.name}!${autoEquip(p, relic.name)}`); }
        else { p = { ...p, zatoshis: p.zatoshis + 12000 }; log.push('  ★★★ 12,000 zat — the ruins remember the generous.'); }
        const rares2 = CATALOG.filter((c) => c.rarity === 'rare' && c.slot);
        const gg = rares2[rand(0, rares2.length - 1)]; p = { ...p, gear: [...p.gear, gg.name] }; log.push(`  ★★ ${gg.name}!${autoEquip(p, gg.name)}`);
        const zr = rand(2000, 5000); p = { ...p, zatoshis: p.zatoshis + zr };
        log.push(`  + ${zr} zat, and a clue to somewhere older still.`);
      } else if (isPit) {
        const unowned = RELICS.filter((r) => !p.gear.includes(r.name));
        if (unowned.length) {
          const relic = unowned[rand(0, unowned.length - 1)];
          p = { ...p, gear: [...p.gear, relic.name] };
          log.push(`  ★★ RELIC: ${relic.name}!${autoEquip(p, relic.name)}`);
        } else { p = { ...p, zatoshis: p.zatoshis + 8000 }; log.push('  ★★ 8,000 zat — the pit honors repeat visitors.'); }
        const zats = rand(1000, 3000);
        p = { ...p, zatoshis: p.zatoshis + zats };
        log.push(`  + ${zats} zat scraped from the dark.`);
      } else {
        const rares = CATALOG.filter((c) => c.rarity === 'rare');
        const prize = rares[rand(0, rares.length - 1)];
        if (prize.consumable && p.inventory.length < MAX_INV) { p = { ...p, inventory: [...p.inventory, prize.name] }; log.push(`  ★ ${prize.name}!`); }
        else if (prize.slot) { p = { ...p, gear: [...p.gear, prize.name] }; log.push(`  ★ ${prize.name}!${autoEquip(p, prize.name)}`); }
        const zats = rand(500, 1500);
        p = { ...p, zatoshis: p.zatoshis + zats };
        log.push(`  + ${zats} zat.`);
      }
      const dName = st.dungeon.name;
      st.looted = [...(st.looted ?? []), key];
      return { ...st, player: p, enemy: null, phase: 'dexit', dexit: { first: true, name: dName, tower: false }, dungeon: null, enemyFrozen: 0 };
    }
    log.push('', 'The way is clear. The hall waits.');
    return { ...st, player: p, enemy: null, phase: 'dungeon', enemyFrozen: 0 };
  }
  return { ...st, player: p, enemy: null, phase: 'explore', enemyFrozen: 0 };
}

function enemyStatus(st: RunState, log: string[]): Player {
  const e = st.enemy!; const def = enemyDef(e.name); let p = st.player;
  if (def?.statusChance && Math.random() < def.statusChance.chance && !p.status) {
    log.push(`> ${e.name} inflicts ${def.statusChance.effect}!`);
    p = { ...p, status: def.statusChance.effect, statusTurns: 3 };
  }
  return p;
}

function died(st: RunState, log: string[]): RunState {
  log.push('', '✖  DEANONYMIZED — the forest takes you.', '   Your level survives. Your unproven XP composts.', '   Reborn from the roots in 6 hours.');
  return {
    ...st,
    player: { ...st.player, hp: 0, xp: 0, status: null, statusTurns: 0, rebirthAt: Date.now() + REBIRTH_MS },
    enemy: null, phase: 'dead', enemyFrozen: 0,
  };
}

// Frozen-time gate around any enemy response. Returns true when the enemy acts.
function enemyMayAct(st: RunState, log: string[]): boolean {
  if ((st.enemyFrozen ?? 0) > 0) {
    st.enemyFrozen = (st.enemyFrozen ?? 0) - 1;
    log.push(`> ⧗ ${st.enemy!.name} hangs motionless in frozen time.`);
    return false;
  }
  return true;
}

// ─── Action application ──────────────────────────────────────────────────────

export function apply(st0: RunState, action: Action): StepResult {
  const st = structuredClone(st0);
  const log: string[] = [];
  const bad = (msg: string): StepResult => ({ state: st0, log: [`✖ ${msg}`] });

  switch (action.type) {
    case 'go': {
      if (st.phase !== 'hub') return bad('Not at the hub.');
      const dir = action.dir;
      if (!['north', 'south', 'east', 'west'].includes(dir)) return bad('Unknown direction.');
      if (st.exits && st.exits[dir] === false) return bad(`The way ${dir} is barred this visit.`);
      let p = { ...st.player };
      if (p.ap <= 0) return bad('No AP left — rest first.');
      if (p.status && p.status !== 'buffed' && p.statusTurns > 0) {
        const before = p.hp;
        p = tickStatus({ ...p }, log);
        p = { ...p, hp: Math.max(1, before - (before - p.hp)) }; // never lethal while walking
      }
      p = { ...p, ap: p.ap - 1 };
      if ((st.restCooldown ?? 0) > 0) st.restCooldown = st.restCooldown! - 1;
      { const bl: string[] = []; tickBooze(p, 1, bl); log.push(...bl); }
      // 2% chance: a Quantum Squirrel of Improbable Coordinates teleports you.
      if (rand(1, 100) <= 2) {
        const tx = rand(-14, 14), ty = rand(-14, 14);
        st.player = p; st.mapPos = { x: tx, y: ty }; st.biome = dir;
        st.miniMap[`${tx},${ty}`] = '*';
        st.phase = 'explore';
        return { state: st, log: [
          `You take one step ${dir}...`, '',
          '⚡ A QUANTUM SQUIRREL appears! (chance of this: 2%, chance it cared: 0%)',
          'It chitters a 128-bit seed phrase and BONKS you with an acorn.',
          `You are now somewhere near (${tx}, ${ty}). Probably. Coordinates are a social construct.`,
          'The squirrel is gone. It was never here. Neither were you. Zero-knowledge relocation.',
        ] };
      }
      const nx = st.mapPos.x + (dir === 'east' ? 1 : dir === 'west' ? -1 : 0);
      const ny = st.mapPos.y + (dir === 'south' ? 1 : dir === 'north' ? -1 : 0);
      const glyph: Record<Biome, string> = { north: '^', south: 'v', east: '>', west: '<' };
      st.mapPos = { x: nx, y: ny };
      st.biome = dir;
      st.player = p;
      const locKey = `${nx},${ny}`;
      const loc = LOCATIONS[locKey];
      if (loc) {
        st.miniMap[locKey] = LOC_GLYPH[loc.kind];
        if (loc.kind === 'town' || loc.kind === 'village') {
          st.town = loc.name;
          st.shopItems = stockShop(loc.kind === 'village' ? 3 : 6);
          st.phase = 'town';
          const marker = loc.kind === 'village' ? '⌂ A quiet village:' : '⌂ You reach the gates of';
          log.push(`You venture ${dir}...`, '', `${marker} ${loc.name}.`, `  "${loc.motto}"`);
          return { state: st, log };
        }
        if (loc.kind === 'monastery') {
          st.town = loc.name;
          st.phase = 'monastery';
          log.push(`You venture ${dir}...`, '', `☩ ${loc.name} rises from the silence.`, `  "${loc.motto}"`);
          if (!(st.looted ?? []).includes(locKey)) {
            st.looted = [...(st.looted ?? []), locKey];
            const es0 = effStats(p);
            p = { ...p, hp: p.maxHp, ap: 3, zk: es0.zkMax, status: null, statusTurns: 0 };
            const gifts = CATALOG.filter((c) => c.rarity === 'rare');
            const gift = gifts[rand(0, gifts.length - 1)];
            if (gift.consumable && p.inventory.length < MAX_INV) { p = { ...p, inventory: [...p.inventory, gift.name] }; }
            else if (gift.slot) { p = { ...p, gear: [...p.gear, gift.name] }; autoEquip(p, gift.name); }
            else { p = { ...p, zatoshis: p.zatoshis + 2000 }; }
            st.player = p;
            log.push('', '  The monks restore you fully, ask nothing,', `  and press a gift into your hands: ★ ${gift.name}.`, '  You are expected to tell no one. You will tell everyone.');
          } else {
            st.player = { ...p, hp: p.maxHp, status: null, statusTurns: 0 };
            log.push('', '  The monks nod. You rest. The silence keeps its accounts.');
          }
          return { state: st, log };
        }
        // TOWERS — conquered ones become teleport hubs; else climb them.
        if (loc.kind === 'tower') {
          if ((st.towersCleared ?? []).includes(locKey)) {
            st.town = loc.name; st.phase = 'town'; st.shopItems = [];
            log.push(`You venture ${dir}...`, '', `♜ ${loc.name} — conquered. The teleport gate hums.`, '  Use the gate to leap to any other tower you\'ve taken.');
            return { state: st, log };
          }
          const tfloors = loc.floors ?? 4;
          st.dungeon = { key: locKey, name: loc.name, kind: 'tower', floor: 1, floors: tfloors, floorData: genDungeonFloor(1, tfloors, false), parent: null };
          st.phase = 'dungeon';
          log.push(`You venture ${dir}...`, '', `♜ You enter the base of ${loc.name}.`, `  "${loc.motto}"`, '  Climb the halls, find the stairs UP. Conquer it once — forever.');
          return { state: st, log };
        }
        // DUNGEON / PIT / RUIN — cleared ones re-openable for XP (no hoard).
        const cleared = (st.looted ?? []).includes(locKey);
        st.visits = { ...(st.visits ?? {}), [locKey]: ((st.visits ?? {})[locKey] ?? 0) + 1 };
        const times = st.visits[locKey];
        const dfloors = loc.floors ?? rand(3, 5);
        st.dungeon = { key: locKey, name: loc.name, kind: loc.kind as 'dungeon' | 'pit' | 'ruin', floor: 1, floors: dfloors, cleared, floorData: genDungeonFloor(1, dfloors, false), parent: null };
        st.phase = 'dungeon';
        const bossName = DUNGEON_BOSSES[locKey]?.name;
        log.push(`You venture ${dir}...`, '', `▼ You stand at the mouth of ${loc.name}.`, `  "${loc.motto}"`);
        if (times > 1) log.push(`  Visit #${times}.`);
        if (cleared) log.push(`  You cleared this once${bossName ? ` — ${bossName} is dead` : ''}. No hoard left,`, '  but the halls still trade XP for courage. Dive again, or leave.');
        else log.push(loc.kind === 'ruin' ? '  Ancient. Untouched. The loot here predates greed.' : loc.kind === 'pit' ? '  Something priceless breathes at the bottom.' : '  Stairs spiral down into the dark.');
        return { state: st, log };
      }
      st.miniMap[locKey] = glyph[dir];
      // The west is never barred by level — only by consequences.
      if (dir === 'west' && p.level < 6) log.push('The dark out here outranks you. It knows.');
      if (dir === 'west' && p.level >= 10) { st.phase = 'boss-warning'; return { state: st, log }; }
      const enc = rollEnc(dir);
      if (enc === 'combat') {
        st.enemy = spawnEnemy(p.level, dir); st.shielding = false; st.phase = 'combat'; st.enemyFrozen = 0;
        log.push(`You venture ${dir}...`, '', `⚠  ${st.enemy.name.toUpperCase()} appears!`, `"${st.enemy.flavor}"`, '');
      } else if (enc === 'chest') {
        st.chestOpened = false; st.chestContents = ''; st.phase = 'chest';
        log.push(`You venture ${dir}...`, '', '  You find a locked chest...');
      } else if (enc === 'field-shop') {
        st.shopItems = stockShop(3);
        st.phase = 'field-shop';
        log.push(`You venture ${dir}...`, '', '  A traveling merchant materializes.');
      } else if (enc === 'trap') {
        const dmg = rand(8, 20);
        st.player = { ...p, hp: Math.max(1, p.hp - dmg) }; st.phase = 'trap';
        log.push(`You venture ${dir}...`, '', `⚠  TRAP: ${TRAP_FLAVORS[rand(0, TRAP_FLAVORS.length - 1)]}`, `You take ${dmg} damage.`);
      } else if (enc === 'ally') {
        st.allyBuff = ALLY_BUFFS[rand(0, ALLY_BUFFS.length - 1)]; st.phase = 'ally';
        log.push(`You venture ${dir}...`, '', '  A friendly figure emerges...');
      } else {
        st.phase = 'explore';
        log.push(`You venture ${dir}...`, '', NOTHING_FLAVORS[rand(0, NOTHING_FLAVORS.length - 1)]);
      }
      return { state: st, log };
    }

    case 'rest': {
      if (st.phase !== 'hub') return bad('Not at the hub.');
      if ((st.restCooldown ?? 0) > 0)
        return bad(`Camped too recently — ${st.restCooldown} more move${st.restCooldown === 1 ? '' : 's'} first (or [W]ait).`);
      // Rough camping is free but partial: stats cap out short of full —
      // unless they were nearly full already, in which case they top off.
      const p0 = st.player;
      const es = effStats(p0);
      const capHp = Math.ceil(p0.maxHp * 0.85), capAp = Math.ceil(MAX_AP * 0.8), capZk = Math.ceil(es.zkMax * 0.85);
      const hp = p0.hp >= capHp ? p0.maxHp : Math.min(capHp, p0.hp + Math.floor(p0.maxHp * 0.3));
      const ap = p0.ap >= capAp ? MAX_AP : Math.min(capAp, p0.ap + 6);
      const zk = p0.zk >= capZk ? es.zkMax : Math.min(capZk, p0.zk + Math.ceil(es.zkMax * 0.5));
      st.player = { ...p0, hp, ap, zk, status: null, statusTurns: 0 };
      st.restedOnce = true;
      st.restCooldown = 3;
      log.push('> You camp rough. The forest keeps half an eye on you.', `> HP ${p0.hp}→${hp} · AP ${p0.ap}→${ap} · ZK ${p0.zk}→${zk}. Beds are for towns.`);
      return { state: st, log };
    }

    case 'dmove': {
      if (st.phase !== 'dungeon' || !st.dungeon) return bad('Not in a dungeon.');
      const fd = st.dungeon.floorData;
      const dir = action.dir;
      const nx = fd.pos.x + (dir === 'east' ? 1 : dir === 'west' ? -1 : 0);
      const ny = fd.pos.y + (dir === 'south' ? 1 : dir === 'north' ? -1 : 0);
      if (nx < 0 || nx >= fd.w || ny < 0 || ny >= fd.h) return bad('A wall. The dark does not yield.');
      fd.pos = { x: nx, y: ny };
      revealAround(fd, nx, ny);
      const k = dk(nx, ny);
      const tile = fd.tiles[k];
      const isTower = st.dungeon.kind === 'tower';
      if (tile === 'combat') {
        fd.tiles[k] = 'empty';
        st.enemy = spawnDungeonEnemy(st.player.level, st.dungeon.floor, st.dungeon.floors);
        st.shielding = false; st.phase = 'combat'; st.enemyFrozen = 0;
        log.push(`⚠  ${st.enemy.name.toUpperCase()} ${isTower ? 'bars the way up' : 'lunges from the dark'}!`, `"${st.enemy.flavor}"`, '');
      } else if (tile === 'boss') {
        if (st.dungeon.cleared) { st.enemy = spawnDungeonEnemy(st.player.level, st.dungeon.floor, st.dungeon.floors); log.push('', `⚠  ${st.enemy.name.toUpperCase()} squats where the ${isTower ? 'crown' : 'hoard'} used to be.`, ''); }
        else { st.enemy = spawnDungeonBoss(st.dungeon.key, st.player.level); log.push('', `☠ ${st.enemy.name.toUpperCase()} ${isTower ? 'holds the summit' : 'rules this depth'}!`, `"${st.enemy.flavor}"`, ''); }
        st.shielding = false; st.phase = 'combat'; st.enemyFrozen = 0;
      } else if (tile === 'chest') {
        fd.tiles[k] = 'empty'; st.chestOpened = false; st.chestContents = ''; st.phase = 'chest';
        log.push('  A chest, half-buried in the floor...');
      } else if (tile === 'merchant') {
        fd.tiles[k] = 'empty'; st.shopItems = stockShop(4); st.phase = 'field-shop';
        log.push('  A merchant, improbably, set up shop down here.');
      } else if (tile === 'junk') {
        fd.tiles[k] = 'empty';
        const z = rand(30, 120); st.player = { ...st.player, zatoshis: st.player.zatoshis + z };
        log.push(`  You rummage the rubble. +${z} zat, mostly lint.`);
      } else if (tile === 'stairs') {
        const stair = fd.stairs.find((sx) => sx.x === nx && sx.y === ny);
        log.push(stair?.up ? '  A rope. A crumbling passage UP. Climb back a level?' : stair?.deadEnd ? `  A narrow side-stair ${isTower ? 'up' : 'down'}. It smells like a dead end — and loot.` : `  Stairs ${isTower ? 'up' : 'down'}. Take them?`);
      } else if (tile === 'trapdoor') {
        fd.tiles[k] = 'empty';
        const drop = rand(2, 3);
        const nf = Math.min(st.dungeon.floors - 1, st.dungeon.floor + drop);
        const hist = { ...(st.dungeon.history ?? {}), [st.dungeon.floor]: fd };
        const pocket = rand(1, 100) <= 70;
        st.dungeon = { ...st.dungeon, floor: nf, floorData: pocket ? genPocket() : genDungeonFloor(nf, st.dungeon.floors, false), parent: null, history: hist };
        log.push(`⚠ THE FLOOR GIVES WAY! You plummet ${nf - (st.dungeon.floor)} level${nf - st.dungeon.floor === 1 ? '' : 's'}... you land on ${wordLevelLower(isTower)} ${nf}.`, pocket ? '  A cramped pocket. The only way out is UP.' : '  You dust yourself off, deeper than you meant to be.');
      } else {
        log.push('  ' + (['dust and old proofs.', 'a cold draft from below.', 'scratches on the wall: "gm".', 'nothing. verifiably nothing.'][rand(0, 3)]));
      }
      return { state: st, log };
    }

    case 'descend': {
      // "take the stairs at my current tile" (up, deeper, or into a dead-end)
      if (st.phase !== 'dungeon' || !st.dungeon) return bad('No stairs here.');
      const fd = st.dungeon.floorData;
      const stair = fd.stairs.find((sx) => sx.x === fd.pos.x && sx.y === fd.pos.y);
      if (!stair) return bad('You are not standing on stairs.');
      const isTower = st.dungeon.kind === 'tower';
      if (stair.up) {
        const nf = Math.max(1, st.dungeon.floor - 1);
        const hist = { ...(st.dungeon.history ?? {}), [st.dungeon.floor]: fd };
        const restored = hist[nf];
        st.dungeon = { ...st.dungeon, floor: nf, floorData: restored ?? genDungeonFloor(nf, st.dungeon.floors, false), parent: null, history: hist };
        log.push(`You climb back up to ${wordLevelLower(isTower)} ${nf}.`);
        return { state: st, log };
      }
      if (stair.deadEnd) {
        const parentData: DFloor = { ...fd, stairs: fd.stairs.filter((sx) => !(sx.x === stair.x && sx.y === stair.y)) };
        st.dungeon = { ...st.dungeon, parent: { floor: st.dungeon.floor, data: parentData }, floorData: genDungeonFloor(st.dungeon.floor, st.dungeon.floors, true) };
        log.push(`You take the side-stair into a sealed chamber. One way in, one way out.`);
      } else {
        const nf = st.dungeon.floor + 1;
        const hist = { ...(st.dungeon.history ?? {}), [st.dungeon.floor]: fd };
        st.dungeon = { ...st.dungeon, floor: nf, floorData: hist[nf] ?? genDungeonFloor(nf, st.dungeon.floors, false), parent: null, history: hist };
        log.push(nf >= st.dungeon.floors ? `You ${isTower ? 'climb to the summit' : 'reach the deepest floor'}. Something waits.` : `You ${isTower ? 'climb to level' : 'descend to floor'} ${nf}.`);
      }
      return { state: st, log };
    }

    case 'ascend': {
      if (st.phase !== 'dungeon' || !st.dungeon || !st.dungeon.parent) return bad('No way back up from here.');
      const par = st.dungeon.parent;
      st.dungeon = { ...st.dungeon, floor: par.floor, floorData: par.data, parent: null };
      log.push('You climb back out of the dead-end. The other stairs remain.');
      return { state: st, log };
    }

    case 'dleave': {
      if (st.phase !== 'dungeon' || !st.dungeon) return bad('Not in a dungeon.');
      const name = st.dungeon.name;
      st.dungeon = null; st.phase = 'explore';
      log.push(`You leave ${name}. It will keep.`);
      return { state: st, log };
    }

    case 'teleport': {
      const dest = action.to;
      if (!(st.towersCleared ?? []).includes(dest)) return bad('That tower is not yours yet.');
      const here = `${st.mapPos.x},${st.mapPos.y}`;
      if (!(st.towersCleared ?? []).includes(here)) return bad('You must be at a conquered tower to teleport.');
      if (dest === here) return bad('You are already at this tower.');
      const [tx, ty] = dest.split(',').map(Number);
      st.mapPos = { x: tx, y: ty };
      const name = LOCATIONS[dest]?.name ?? 'a distant tower';
      st.town = null; st.phase = 'explore';
      log.push(`◈ The gate folds space. You step through...`, '', `♜ You arrive at ${name}. No fee. No trace. No idea how.`);
      return { state: st, log };
    }

    case 'wait': {
      if (st.phase !== 'hub') return bad('Not at the hub.');
      st.restCooldown = Math.max(0, (st.restCooldown ?? 0) - 1);
      const p = st.player;
      const r = rand(1, 100);
      if (r <= 20) {
        st.enemy = spawnEnemy(p.level, st.biome); st.shielding = false; st.phase = 'combat'; st.enemyFrozen = 0;
        log.push('> You loiter. Loitering gets indexed.', '', `⚠  ${st.enemy.name.toUpperCase()} found you first!`, `"${st.enemy.flavor}"`, '');
      } else if (r <= 35) {
        const heal = Math.floor(p.maxHp * 0.25);
        st.player = { ...p, hp: Math.min(p.maxHp, p.hp + heal), status: null, statusTurns: 0 };
        log.push('> A wandering healer drifts by, humming block hashes.', `> "No names. No invoices." +${heal} HP, status cleared.`);
      } else if (r <= 45) {
        st.player = { ...p, ap: Math.min(MAX_AP, p.ap + 1) };
        log.push('> A woodland fox naps against your boot. Restful company.', '> +1 AP. The fox asks for nothing. Respect.');
      } else if (r <= 55) {
        const found = rand(20, 80);
        st.player = { ...p, zatoshis: p.zatoshis + found };
        log.push(`> You idly kick the leaves and find ${found} zat.`, '> An unspent output nobody ever claimed. Yours now.');
      } else if (r <= 63) {
        const loss = Math.min(p.zatoshis, rand(10, 60));
        st.player = { ...p, zatoshis: p.zatoshis - loss };
        log.push(`> A cutpurse brushes past. -${loss} zat.`, '> Transparent pockets. Rookie mistake.');
      } else {
        const flavors = [
          'You wait. Somewhere, a block confirms without you.',
          'You count fireflies. They refuse to be counted. Fair.',
          'The wind rehearses secrets it will never broadcast.',
          'Nothing happens, verifiably. You could prove it if asked.',
          'A distant node syncs. You feel briefly less alone.',
          'You practice looking unremarkable. Nailed it.',
        ];
        log.push(`> ${flavors[rand(0, flavors.length - 1)]}`);
      }
      if (st.phase === 'hub' && (st.restCooldown ?? 0) === 0) log.push('> You feel rested enough to make camp again.');
      return { state: st, log };
    }

    case 'drink': {
      if (st.phase !== 'town') return bad('The tavern is a town thing.');
      const d = DRINK(action.item);
      if (!d) return bad('They do not serve that here.');
      const p = st.player;
      if (p.zatoshis < d.cost) return bad(`${d.name} costs ${d.cost} zat.`);
      const drunkNow = (p.drunk ?? 0) > 0;
      st.player = {
        ...p,
        zatoshis: p.zatoshis - d.cost,
        xp: p.xp + d.xp,
        drunk: (p.drunk ?? 0) + d.drunk,
        ap: Math.max(0, p.ap - 1),                       // a round slows you down
        hangoverPending: (p.hangoverPending ?? 0) + d.hang,
        hangoverXp: (p.hangoverXp ?? 0) + Math.ceil(d.xp / 2),
      };
      log.push(`> You drink ${d.name}. -${d.cost} zat. +${d.xp} XP (good company).`, drunkNow ? '> The room tilts further. Bolder, sloppier — you like it.' : '> Warmth spreads. +ATK/+ZK, -DEF while it lasts. Watch your AP.');
      // level-up can trigger from drinking XP
      if (st.player.xp >= st.player.xpNeeded) { st.player = levelUp(st.player); log.push('', `★  LEVEL UP!  Level ${st.player.level}!  +10 HP +2 ATK +1 DEF`); }
      return { state: st, log };
    }

    case 'town-rest': {
      if (st.phase !== 'town') return bad('You are not in a town.');
      if (st.player.zatoshis < 50) return bad('The inn wants 50 zat. The bench outside is free.');
      const es = effStats(st.player);
      st.player = { ...st.player, zatoshis: st.player.zatoshis - 50, hp: st.player.maxHp, ap: MAX_AP, zk: es.zkMax, status: null, statusTurns: 0 };
      st.restCooldown = 0;
      tickBooze(st.player, 4, log); // real sleep burns off the hangover fast
      log.push(`> The inn of ${st.town ?? 'town'}: clean sheets, encrypted dreams. -50 zat.`, '> HP, AP, and ZK fully restored.');
      return { state: st, log };
    }

    case 'town-bench': {
      if (st.phase !== 'town') return bad('You are not in a town.');
      const es = effStats(st.player);
      const p = st.player;
      st.player = { ...p, hp: p.maxHp, ap: Math.min(MAX_AP, p.ap + 5), zk: Math.min(es.zkMax, p.zk + 3), status: null, statusTurns: 0 };
      tickBooze(st.player, 3, log);
      log.push('> You doze on the bench by the stables. Free, safe, and a little stiff.', '> HP fully restored; some AP and ZK return.');
      return { state: st, log };
    }

    case 'attack': {
      if (st.phase !== 'combat' || !st.enemy) return bad('Not in combat.');
      const p = st.player; const e = st.enemy;
      const es = effStats(p);
      const critChance = 0.05 + ((p.drunk ?? 0) > 0 ? 0.20 : 0);
      const missChance = 0.05 + ((p.hangover ?? 0) > 0 ? 0.15 : 0);
      let dmg: number;
      if (Math.random() < missChance) { dmg = 0; log.push('> You swing wide — MISS! (the room is spinning)'); }
      else {
        dmg = Math.max(1, es.atk - e.def + rand(-2, 3));
        if (Math.random() < critChance) { dmg = Math.round(dmg * 1.8); log.push(`> ⚔ CRITICAL STRIKE! ${dmg} damage.`); }
        else log.push(`> You attack! ${dmg} damage.`);
      }
      if (dmg > 0 && e.hp - dmg <= 0) return { state: resolveDefeat({ ...st, enemy: { ...e, hp: e.hp - dmg } }, log), log };
      st.enemy = { ...e, hp: e.hp - dmg };
      let up = { ...p }; tickBooze(up, 1, log);
      if (enemyMayAct(st, log)) {
        const dr = st.shielding ? 0.4 : p.class === 'shielder' && rand(1, 10) <= 3 ? 0.6 : 1;
        if (dr < 1) log.push('> Shield activates!');
        const ed = Math.max(1, Math.floor((e.atk - es.def + rand(-2, 3)) * dr));
        log.push(`> ${e.name} hits for ${ed}.`);
        up = enemyStatus(st, log);
        up = tickStatus(up, log);
        up = { ...up, hp: up.hp - ed };
        if (up.hp <= 0) return { state: died({ ...st, player: up }, log), log };
      }
      if (up.class === 'technomancer' && up.zk < es.zkMax) up = { ...up, zk: up.zk + 1 };
      st.player = up; st.shielding = false;
      return { state: st, log };
    }

    case 'shield': {
      if (st.phase !== 'combat' || !st.enemy) return bad('Not in combat.');
      const p = st.player; const e = st.enemy;
      const es = effStats(p);
      log.push('> You brace — shield raised.');
      let hp = p.hp;
      if (enemyMayAct(st, log)) {
        const ed = Math.max(1, Math.floor((e.atk - es.def + rand(-2, 3)) * 0.35));
        log.push(`> ${e.name} hits for ${ed} (blocked).`);
        hp = p.hp - ed;
        if (hp <= 0) return { state: died(st, log), log };
      }
      st.player = { ...p, hp, zk: p.class === 'technomancer' && p.zk < es.zkMax ? p.zk + 1 : p.zk };
      return { state: st, log };
    }

    case 'special': {
      if (st.phase !== 'combat' || !st.enemy) return bad('Not in combat.');
      const p = st.player; const e = st.enemy;
      const es = effStats(p);
      const cost = SPECIAL_COST[p.class];
      if (p.zk < cost) return bad(`Not enough ZK (need ${cost}).`);
      st.player = { ...p, zk: p.zk - cost };
      if (p.class === 'technomancer') {
        const dmg = Math.max(4, es.atk * 2 + rand(4, 10));
        log.push(`> ⚡ SNARK BOLT! The proof lands — ${dmg} damage, DEF ignored!`);
        if (e.hp - dmg <= 0) return { state: resolveDefeat(st, log), log };
        st.enemy = { ...e, hp: e.hp - dmg };
        if (enemyMayAct(st, log)) {
          const ed = Math.max(1, Math.floor((e.atk - es.def + rand(-2, 3)) * 0.8));
          log.push(`> ${e.name} lashes back: ${ed}.`);
          if (st.player.hp - ed <= 0) return { state: died(st, log), log };
          st.player = { ...st.player, hp: st.player.hp - ed };
        }
        return { state: st, log };
      }
      if (p.class === 'miner') {
        const dmg = Math.max(2, es.atk * 2 - e.def + rand(-2, 4));
        log.push(`> ⛏  POWER STRIKE! ${dmg} damage!`);
        if (e.hp - dmg <= 0) return { state: resolveDefeat(st, log), log };
        st.enemy = { ...e, hp: e.hp - dmg };
        if (enemyMayAct(st, log)) {
          const ed = Math.max(1, e.atk - es.def + rand(-2, 3));
          log.push(`> ${e.name} retaliates: ${ed}.`);
          if (st.player.hp - ed <= 0) return { state: died(st, log), log };
          st.player = { ...st.player, hp: st.player.hp - ed };
        }
      } else if (p.class === 'shielder') {
        const cnt = Math.max(1, es.atk - e.def + rand(2, 6));
        log.push(`> 🛡  SHIELD BASH! ${cnt} counter. No retaliation.`);
        if (e.hp - cnt <= 0) return { state: resolveDefeat(st, log), log };
        st.enemy = { ...e, hp: e.hp - cnt };
      } else {
        if (rand(1, 10) <= 5) {
          const bribe = Math.floor(e.zatReward * 0.3);
          log.push(`> 💰  BRIBE accepted. -${bribe} zat.`);
          st.player = { ...st.player, zatoshis: Math.max(0, st.player.zatoshis - bribe) };
          st.enemy = null; st.phase = 'explore'; st.enemyFrozen = 0;
          return { state: st, log };
        }
        log.push('> 💰  BRIBE REFUSED.');
        if (enemyMayAct(st, log)) {
          const ed = Math.max(1, e.atk - es.def + rand(-2, 3));
          log.push(`> ${e.name}: ${ed} damage.`);
          if (st.player.hp - ed <= 0) return { state: died(st, log), log };
          st.player = { ...st.player, hp: st.player.hp - ed };
        }
      }
      return { state: st, log };
    }

    case 'run': {
      if (st.phase !== 'combat' || !st.enemy) return bad('Not in combat.');
      const fleeBonus = ((st.player.drunk ?? 0) > 0 ? 2 : 0) + ((st.player.hangover ?? 0) > 0 ? 2 : 0); // out of 10
      if (rand(1, 10) <= Math.min(8, 5 + fleeBonus)) {
        log.push('> You slip into the shadows...');
        st.enemy = null; st.enemyFrozen = 0;
        if (st.dungeon) { st.phase = 'dungeon'; log.push('> You slip back into the hall.'); }
        else { st.phase = 'hub'; st.exits = rollExits(); }
        return { state: st, log };
      }
      const p = st.player; const e = st.enemy;
      const es = effStats(p);
      log.push('> Escape failed!');
      if (enemyMayAct(st, log)) {
        const ed = Math.max(1, e.atk - es.def + rand(-2, 3));
        log.push(`> Hit for ${ed}.`);
        if (p.hp - ed <= 0) return { state: died(st, log), log };
        st.player = { ...p, hp: p.hp - ed };
      }
      return { state: st, log };
    }

    case 'use-item': {
      if (!['combat', 'hub', 'town', 'dungeon'].includes(st.phase)) return bad('Not now.');
      const p = st.player;
      const idx = p.inventory.indexOf(action.item);
      if (idx === -1) return bad('You do not have that item.');
      const item = CAT(action.item);
      if (!item?.consumable) return bad('That cannot be used.');
      if (item.combatOnly && st.phase !== 'combat') return bad('Only useful in combat.');
      const es = effStats(p);
      const inv = [...p.inventory]; inv.splice(idx, 1);
      let up = { ...p, inventory: inv };
      switch (item.use) {
        case 'heal50':   up = { ...up, hp: Math.min(up.hp + 50, up.maxHp) }; log.push('> ZEC Elixir: +50 HP.'); break;
        case 'healfull': up = { ...up, hp: up.maxHp }; log.push('> Full Restore: HP maxed.'); break;
        case 'antidote': up = { ...up, status: null, statusTurns: 0 }; log.push('> Antidote: status cleared.'); break;
        case 'zk':       up = { ...up, zk: Math.min(up.zk + 6, es.zkMax) }; log.push('> ZK Vial: +6 ZK.'); break;
        case 'bomb': {
          const e = st.enemy!;
          log.push('> ☄ ENTROPY BOMB! 30 damage, DEF ignored.');
          if (e.hp - 30 <= 0) { st.player = up; return { state: resolveDefeat(st, log), log }; }
          st.enemy = { ...e, hp: e.hp - 30 };
          break;
        }
        case 'freeze':
          st.enemyFrozen = 2;
          log.push('> ⧗ CHRONO SHARD! Time crystallizes around your foe — 2 turns frozen.');
          break;
        case 'hp25':   up = { ...up, hp: Math.min(up.hp + 25, up.maxHp) }; log.push('> Sapling Tea: +25 HP. Steeped, not surveilled.'); break;
        case 'ap2':    up = { ...up, ap: Math.min(up.ap + 2, MAX_AP) }; log.push("> Miner's Coffee: +2 AP. The difficulty adjusts to you now."); break;
        case 'cider':  up = { ...up, hp: Math.min(up.hp + 30, up.maxHp), zk: Math.min(up.zk + 2, es.zkMax) }; log.push('> Orchard Cider: +30 HP, +2 ZK.'); break;
        case 'errata': up = { ...up, status: null, statusTurns: 0, hp: Math.min(up.hp + 20, up.maxHp) }; log.push('> Errata Sheet applied: status corrected, +20 HP.'); break;
        case 'curebleed': up = { ...up, status: up.status === 'bleeding' ? null : up.status, statusTurns: up.status === 'bleeding' ? 0 : up.statusTurns, hp: Math.min(up.hp + 15, up.maxHp) }; log.push('> Coagulant Patch: bleeding stopped, +15 HP.'); break;
        case 'cureburn':  up = { ...up, status: up.status === 'burning' ? null : up.status, statusTurns: up.status === 'burning' ? 0 : up.statusTurns, hp: Math.min(up.hp + 15, up.maxHp) }; log.push('> Firewall Salve: fire out, +15 HP.'); break;
        case 'cureall':   up = { ...up, status: null, statusTurns: 0, hp: Math.min(up.hp + 60, up.maxHp) }; log.push('> Full Node Resync: all status cleared, +60 HP.'); break;
        case 'panacea':   up = { ...up, status: null, statusTurns: 0, hp: up.maxHp }; log.push('> Panacea Proof: fully cleansed and restored.'); break;
        case 'scrollatk': up = { ...up, atk: up.atk + 1 }; log.push('> You absorb The Halving Thesis. +1 ATK, permanently. Supply must fall.'); break;
        case 'scrolldef': up = { ...up, def: up.def + 1 }; log.push('> On Shielded Foraging, internalized. +1 DEF, permanently.'); break;
        case 'scrollzk':  up = { ...up, maxZk: up.maxZk + 1, zk: up.zk + 1 }; log.push('> Zero Knowledge, Full Confidence. +1 max ZK, permanently.'); break;
        case 'hp120':   up = { ...up, hp: Math.min(up.hp + 120, up.maxHp) }; log.push('> ZEC Draught: +120 HP.'); break;
        case 'zk14':    up = { ...up, zk: Math.min(up.zk + 14, es.zkMax) }; log.push('> ZK Flask: +14 ZK.'); break;
        case 'zk30':    up = { ...up, zk: Math.min(up.zk + 30, es.zkMax) }; log.push('> ZK Cask: +30 ZK.'); break;
        case 'ap5':     up = { ...up, ap: Math.min(up.ap + 5, MAX_AP) }; log.push('> Double Espresso: +5 AP.'); break;
        case 'apfull':  up = { ...up, ap: MAX_AP }; log.push('> Cold Brew Barrel: AP maxed.'); break;
        case 'superfull': up = { ...up, hp: up.maxHp, zk: es.zkMax, ap: MAX_AP, status: null, statusTurns: 0 }; log.push("> ☆ Satoshi's Reserve: HP, ZK, AP full — status purged. You feel unstoppable, briefly."); break;
      }
      st.player = up;
      // Using an item costs your turn (the enemy answers) — unless it is swift.
      if (st.phase === 'combat' && st.enemy && !item.swift) {
        if (enemyMayAct(st, log)) {
          const e = st.enemy;
          const ed = Math.max(1, Math.floor((e.atk - es.def + rand(-2, 3))));
          log.push(`> ${e.name} strikes while you fumble: ${ed}.`);
          if (st.player.hp - ed <= 0) return { state: died(st, log), log };
          st.player = { ...st.player, hp: st.player.hp - ed };
        }
      }
      return { state: st, log };
    }

    case 'equip': {
      if (!['hub', 'town'].includes(st.phase)) return bad('Find a calm moment to change gear.');
      const p = st.player;
      const c = CAT(action.item);
      if (!c?.slot) return bad('That is not equipment.');
      if (!p.gear.includes(action.item)) return bad('You do not own that.');
      if ((p.equipped ?? []).includes(action.item)) return bad('Already equipped.');
      let equipped = [...(p.equipped ?? [])];
      const inSlot = equipped.filter((n) => CAT(n)?.slot === c.slot);
      if (inSlot.length >= SLOT_CAP[c.slot]) {
        if (SLOT_CAP[c.slot] === 1) {
          equipped = equipped.filter((n) => n !== inSlot[0]);
          log.push(`> ${inSlot[0]} unequipped.`);
        } else {
          return bad(`All ${c.slot} slots full — unequip one first.`);
        }
      }
      equipped.push(action.item);
      st.player = { ...p, equipped };
      log.push(`> ${action.item} equipped.`);
      return { state: st, log };
    }

    case 'unequip': {
      if (!['hub', 'town'].includes(st.phase)) return bad('Find a calm moment to change gear.');
      const p = st.player;
      if (!(p.equipped ?? []).includes(action.item)) return bad('Not equipped.');
      st.player = { ...p, equipped: (p.equipped ?? []).filter((n) => n !== action.item) };
      // Losing +ZK gear can strand zk above the new max; clamp.
      const es = effStats(st.player);
      if (st.player.zk > es.zkMax) st.player = { ...st.player, zk: es.zkMax };
      log.push(`> ${action.item} unequipped.`);
      return { state: st, log };
    }

    case 'open-chest': {
      if (st.phase !== 'chest' || st.chestOpened) return bad('No chest to open.');
      st.chestOpened = true;
      let p = { ...st.player };
      const roll = rand(1, 100);
      if (roll <= 5) {
        const unowned = RELICS.filter((r) => !p.gear.includes(r.name));
        if (unowned.length) {
          const relic = unowned[rand(0, unowned.length - 1)];
          p = { ...p, gear: [...p.gear, relic.name] };
          st.chestContents = `★ ${relic.name}`;
          log.push(`  ★ RELIC: ${relic.name}!${autoEquip(p, relic.name)}`);
        } else { p = { ...p, zatoshis: p.zatoshis + 1000 }; st.chestContents = '1000 zatoshis'; log.push('  Found: 1000 zatoshis!'); }
      } else if (roll <= 40) {
        const amt = rand(50, 500);
        p = { ...p, zatoshis: p.zatoshis + amt };
        st.chestContents = `${amt} zatoshis`;
        log.push(`  Found: ${amt} zatoshis!`);
      } else if (roll <= 75) {
        const cons = CATALOG.filter((c) => c.consumable && c.cost > 0 && c.rarity !== 'rare');
        const item = cons[rand(0, cons.length - 1)];
        if (p.inventory.length < MAX_INV) { p = { ...p, inventory: [...p.inventory, item.name] }; st.chestContents = item.name; log.push(`  Found: ${item.name}!`); }
        else { st.chestContents = `${item.name} (no room!)`; log.push(`  Found ${item.name} — but your pack is full.`); }
      } else {
        const eq = CATALOG.filter((c) => c.slot && c.cost > 0 && c.rarity === 'common');
        const item = eq[rand(0, eq.length - 1)];
        p = { ...p, gear: [...p.gear, item.name] };
        st.chestContents = item.name;
        log.push(`  Found: ${item.name}!${autoEquip(p, item.name)}`);
      }
      st.player = p;
      return { state: st, log };
    }

    case 'buy': {
      if (st.phase !== 'field-shop' && st.phase !== 'town') return bad('No merchant here.');
      if (!st.shopItems.includes(action.item)) return bad('Not for sale here.');
      const item = CAT(action.item);
      if (!item || item.cost <= 0) return bad('Unknown item.');
      const p = st.player;
      const ctx = st.phase === 'town' ? (st.town ?? 'field') : 'field';
      const cost = buyPrice(item.name, ctx, p.class);
      if (p.zatoshis < cost) return bad(`Need ${cost} zat.`);
      if (item.consumable) {
        if (p.inventory.length >= MAX_INV) return bad(`Inventory full (max ${MAX_INV}).`);
        st.player = { ...p, zatoshis: p.zatoshis - cost, inventory: [...p.inventory, item.name] };
        log.push(`> Purchased ${item.name}. -${cost} zat.`);
      } else {
        const up = { ...p, zatoshis: p.zatoshis - cost, gear: [...p.gear, item.name] };
        const note = autoEquip(up, item.name);
        st.player = up;
        log.push(`> Purchased ${item.name}. -${cost} zat.${note}`);
      }
      return { state: st, log };
    }

    case 'sell': {
      if (st.phase !== 'field-shop' && st.phase !== 'town') return bad('No buyer here.');
      const item = CAT(action.item);
      if (!item) return bad('Unknown item.');
      if (item.cost <= 0) return bad('The relic refuses to be priced. It has seen empires of zat come and go.');
      const p = st.player;
      const ctx = st.phase === 'town' ? (st.town ?? 'field') : 'field';
      const price = sellPrice(item.name, ctx, p.class);
      const invIdx = p.inventory.indexOf(item.name);
      if (invIdx > -1) {
        const inv = [...p.inventory]; inv.splice(invIdx, 1);
        st.player = { ...p, inventory: inv, zatoshis: p.zatoshis + price };
      } else if (p.gear.includes(item.name)) {
        const gi = p.gear.indexOf(item.name);
        const gear = [...p.gear]; gear.splice(gi, 1);
        const equipped = (p.equipped ?? []).includes(item.name)
          ? (p.equipped ?? []).filter((n, i, a) => !(n === item.name && a.indexOf(n) === i))
          : (p.equipped ?? []);
        st.player = { ...p, gear, equipped, zatoshis: p.zatoshis + price };
        const es = effStats(st.player);
        if (st.player.zk > es.zkMax) st.player = { ...st.player, zk: es.zkMax };
      } else return bad('You do not own that.');
      log.push(`> Sold ${item.name} for ${price} zat.`);
      return { state: st, log };
    }

    case 'accept-ally': {
      if (st.phase !== 'ally' || !st.allyBuff) return bad('No ally here.');
      const b = st.allyBuff; let p = { ...st.player };
      if (b.stat === 'atk') p = { ...p, atk: p.atk + b.amount };
      else if (b.stat === 'def') p = { ...p, def: p.def + b.amount };
      else if (b.stat === 'hp') p = { ...p, hp: Math.min(p.hp + b.amount, p.maxHp) };
      st.player = p; st.allyBuff = null; st.phase = 'explore';
      log.push('> You accept their help.');
      return { state: st, log };
    }

    case 'fight-boss': {
      if (st.phase !== 'boss-warning') return bad('No boss here.');
      st.enemy = spawnEnemy(st.player.level, 'west'); st.shielding = false; st.phase = 'combat'; st.enemyFrozen = 0;
      log.push('You enter the Nullifier Depths...', '', `⚠  ${st.enemy.name.toUpperCase()} emerges!`, `"${st.enemy.flavor}"`, '');
      return { state: st, log };
    }

    case 'rebirth': {
      if (st.phase !== 'dead') return bad('You are very much alive.');
      if (Date.now() < (st.player.rebirthAt ?? 0)) {
        const mins = Math.ceil(((st.player.rebirthAt ?? 0) - Date.now()) / 60000);
        return bad(`The roots still hold you — ${Math.floor(mins / 60)}h ${mins % 60}m until rebirth.`);
      }
      const es = effStats(st.player);
      st.player = { ...st.player, hp: st.player.maxHp, ap: MAX_AP, zk: es.zkMax, status: null, statusTurns: 0, rebirthAt: undefined };
      st.phase = 'hub'; st.enemy = null; st.exits = rollExits();
      log.push('░▒▓ The roots loosen. ▓▒░', 'You surface with fresh entropy and an unlinkable heartbeat.', `Level ${st.player.level} preserved. The forest kept your secrets.`);
      return { state: st, log };
    }

    case 'continue': {
      // leaving the dungeon-exit screen → back to the overworld
      if (st.phase === 'dexit') { st.phase = 'hub'; st.dexit = null; st.exits = rollExits(); return { state: st, log }; }
      // returning from a dungeon sub-encounter (chest/merchant) → back to the grid
      if (st.dungeon && ['chest', 'field-shop', 'trap', 'ally'].includes(st.phase)) {
        st.phase = 'dungeon';
        return { state: st, log };
      }
      if (!['explore', 'trap', 'ally', 'chest', 'field-shop', 'boss-warning', 'town', 'dungeon', 'monastery'].includes(st.phase))
        return bad('Nothing to continue from.');
      if (st.phase === 'dungeon' && st.dungeon) log.push(`You climb out of ${st.dungeon.name}. It will wait.`);
      st.phase = 'hub'; st.allyBuff = null; st.enemy = null; st.town = null; st.dungeon = null; st.exits = rollExits();
      return { state: st, log };
    }

    default:
      return bad('Unknown action.');
  }
}
