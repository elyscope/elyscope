/**
 * The token launchpads on Elysium (chainId 99901) that the launch feed covers,
 * with every contract version that creates tokens and the event that marks a
 * new token.
 *
 * Hard-coded on purpose: never resolved from an API at runtime. Every address
 * below was (2026-12-08):
 *   1. read from the launchpad's own website config or bundle (or, for Ascend,
 *      from the explorer's verified source, see below),
 *   2. checked to have code on 99901 (eth_getCode on rpc.elysium.kinetiq.xyz),
 *   3. seen emitting the launch event below for a real token (the event's token
 *      was minted in the same transaction).
 *
 * Montra is listed for the feed but not indexed here: the scanner (src/scan)
 * already stores its launches in the `launches` table.
 *
 * Left out until an official source names them (seen on chain, owner unknown):
 * the hook and launcher 0xe928f2336051cbd5b9d4531c25eadd13f9a82aec (thousands
 * of pools), TaxLaunchHook 0x3ea9581a32a396f69b177b65b91149cf887beacc with
 * TaxRWAERC20LaunchpadFactory 0xca111dcdd2ce924c3378d6514fdcbc46217bca16,
 * ForgeHook, BunnyPadV4Hook and smaller hooks; also Boxa's pairs launcher
 * 0xa9f082af704a8b2e0087cca2edb41e3ebf665e42 (no launch event identified yet),
 * and Eleos, Ronspad, Mesa, ArkhamPad, sasa, Supercolony, Citadel and Flux
 * (no reachable official contract list, or none on Elysium).
 */
import type { Hex } from 'viem';

/** Where a value sits in a raw log: an indexed topic (1..3) or a 32-byte data word (0..). */
export type Slot = { topic: 1 | 2 | 3 } | { word: number };

/** How to read one launch event. */
export interface LaunchLayout {
  token: Slot;
  creator: Slot | null;
  /** The Uniswap v4 pool id, when the event carries it. */
  poolId: Slot | null;
}

/** One contract that emits one launch event. */
export interface LaunchSource {
  /** Stable id, also the cursor key: never rename a shipped one. */
  id: string;
  /** Lowercase. */
  address: `0x${string}`;
  topic0: Hex;
  /** The first block to scan (deploy block or just before the first launch). */
  startBlock: number;
  layout: LaunchLayout;
  /** Plain words: which version this is. */
  label: string;
}

export interface Launchpad {
  id: string;
  name: string;
  site: string;
  /** The launchpad's own page of a token, or null when no URL pattern is known. */
  tokenUrl: ((token: string) => string) | null;
  /** Where the addresses come from, in plain words. */
  evidence: string;
  /** Indexed here. Empty for Montra (read from the scanner's table). */
  sources: LaunchSource[];
  /** Contracts shown in /api/v1/elysium/launchpads besides the sources (lowercase). */
  otherContracts?: Array<{ role: string; address: `0x${string}` }>;
}

const T = (topic: 1 | 2 | 3): Slot => ({ topic });
const W = (word: number): Slot => ({ word });

// Event topics (keccak of the signature; ElysPump, PerpMe, Ascend and Volta publish theirs).
const BOXA_LAUNCHED_V1 = '0x89cb2bdb875398ac57ff5df2094cade1cb2ee3e06ba994691177c67797cd1660';
const BOXA_LAUNCHED_V2 = '0x0096cbe79e7c2b8b0583cffd7ffde85117b92a0258c2c777835c5f0a75fc4a71';
const BOXA_MEME_PAIRS = '0xa60ab6fd8015fd59d85bd8c772ef0d57822ad96335b042e38864217fdef82e86';
const BOXA_V3_LAUNCH = '0x2a941b0d083846734c4f98735b3ba93147d6d77017cf9675f56624a8c9c2ace8';
/** ElysPump: Launched(address indexed token, address indexed creator, bytes32 indexed poolId, ...). */
const ELYSPUMP_LAUNCHED = '0xd99cc6fb2e0284b0c237a40f18b980d795638aa788387ac342ec7a9523ac0f86';
const ELYSPUMP_V1_LAUNCH = '0xf0bda2f99396007493e7565a4833eb2fbef6cf6a7994482118e42fb12ce628d8';
/** Kleos bonding-curve launchpads (FluxSwap graduation): token, creator indexed. */
const KLEOS_CURVE_CREATED = '0x0518d2032db6cefbdbd1fde90ab92342b6147afb19d5fc395713e6dcd8d4ccf5';
/** Kleos Uniswap v4 launchers (v4, pairs, v5): token, creator indexed. */
const KLEOS_V4_LAUNCHED = '0x274c55b0dc923ae12c94e13a4b472fc504b01e38b7bd1568ab19e01dc3801a5b';
/** PerpMe: TokenLaunched(address indexed token, address indexed deployer, bytes32 indexed poolId, ...). */
const PERPME_TOKEN_LAUNCHED = '0x78a585b45465534eb3a9d11f931896c7370e9a3bd6f94ab346c7c4b548335766';
/** Volta (a Flaunch fork): PoolCreated(bytes32 indexed _poolId, address _memecoin, ...). */
export const VOLTA_POOL_CREATED = '0xc6550fb368e63f84a610ca23004bbbcb73d7995d4d93af3f0fa6d6a90c171bc8';
/** Ascend: Launched(bytes32 indexed poolId, address indexed token, address indexed creator, ...). */
const ASCEND_LAUNCHED = '0xe03d17b1e529b1975da402258d101e5f5240440f266b80122f331f42dea41bd7';

export const LAUNCHPADS: Launchpad[] = [
  {
    id: 'montra',
    name: 'Montra',
    site: 'https://montramarkets.xyz',
    tokenUrl: (t) => `https://montramarkets.xyz/token/${t.toLowerCase()}`,
    evidence: 'Montra docs and montramarkets.xyz; read by the Elyscope scanner (src/scan), which also scores every launch.',
    sources: [],
    otherContracts: [
      { role: 'LaunchFactory', address: '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15' },
      { role: 'LaunchHook', address: '0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec' },
    ],
  },
  {
    id: 'ascend',
    name: 'Ascend',
    site: 'https://ascendlaunch.net',
    tokenUrl: null,
    evidence: 'Explorer-verified source "AscendLaunchpadV5" (the site blocks automated reads, so its own config was not checked).',
    sources: [
      { id: 'ascend-v5', label: 'AscendLaunchpadV5 (hook and launchpad)', address: '0xe0def4221b9840a610d4e7d55812a79a6431a8ec', topic0: ASCEND_LAUNCHED, startBlock: 432_900, layout: { token: T(2), creator: T(3), poolId: T(1) } },
    ],
  },
  {
    id: 'volta',
    name: 'Volta',
    site: 'https://volta.family',
    tokenUrl: (t) => `https://volta.family/token/${t.toLowerCase()}`,
    evidence: 'volta.family app bundle (launch contract and its start block 266498); explorer-verified source.',
    // _memecoin is data word 0; the creator sits inside the dynamic _params tuple (decoded in decode.ts).
    sources: [
      { id: 'volta-v1', label: 'Volta position manager (Flaunch-style)', address: '0x3ab88ddc3cf2a012af88b60828edb4553697e5dc', topic0: VOLTA_POOL_CREATED, startBlock: 266_498, layout: { token: W(0), creator: null, poolId: T(1) } },
    ],
  },
  {
    id: 'boxa',
    name: 'Boxa',
    site: 'https://boxa.club',
    tokenUrl: null,
    evidence: 'boxa.club /api/config (embedded in the page): every launcher with its hook and fromBlock.',
    sources: [
      { id: 'boxa-v4-own', label: 'Boxa v4 launcher (own PoolManager)', address: '0x00d4c904f74f74c6920c95e3ee807ab3c52dd205', topic0: BOXA_LAUNCHED_V1, startBlock: 8_000, layout: { token: T(1), creator: T(3), poolId: T(2) } },
      { id: 'boxa-v3-pools', label: 'Boxa launcher (Uniswap v3 pools)', address: '0x8ca88b12bc89b58034c583f1a5df02f7e67d62e1', topic0: BOXA_V3_LAUNCH, startBlock: 6_800, layout: { token: T(1), creator: T(3), poolId: null } },
      { id: 'boxa-meme-pairs', label: 'Boxa meme pairs launcher', address: '0x4cd0ca25d89f3ce6510f41cecf012cd909a321f2', topic0: BOXA_MEME_PAIRS, startBlock: 270_000, layout: { token: T(1), creator: T(3), poolId: null } },
      { id: 'boxa-uni-v1', label: 'Boxa on Uniswap v4, version 1', address: '0xf3bae49a2019ab9dcfd43fe7b11c6f01340209c5', topic0: BOXA_LAUNCHED_V1, startBlock: 323_000, layout: { token: T(1), creator: T(3), poolId: T(2) } },
      { id: 'boxa-uni-v2', label: 'Boxa on Uniswap v4, version 2', address: '0x5da7caf3bf626802f5348dde0db9dc02c72a03ed', topic0: BOXA_LAUNCHED_V2, startBlock: 1_042_541, layout: { token: T(1), creator: T(3), poolId: T(2) } },
      { id: 'boxa-uni-v3', label: 'Boxa on Uniswap v4, version 3', address: '0x14ca5ef513a1688de9ea4981c3287a0f71cc1208', topic0: BOXA_LAUNCHED_V2, startBlock: 4_123_088, layout: { token: T(1), creator: T(3), poolId: T(2) } },
      { id: 'boxa-uni-v4', label: 'Boxa on Uniswap v4, version 4', address: '0x5999c897033a2425aac81ab2a2de85e5c6350194', topic0: BOXA_LAUNCHED_V2, startBlock: 4_589_914, layout: { token: T(1), creator: T(3), poolId: T(2) } },
    ],
  },
  {
    id: 'elyspump',
    name: 'ElysPump',
    site: 'https://elysp.com',
    tokenUrl: (t) => `https://elysp.com/#/token/${t.toLowerCase()}`,
    evidence: 'elysp.com contract list (Launchpad v1, v2 hook, v3 hook and factory) and its published Launched event.',
    sources: [
      { id: 'elyspump-v1', label: 'ElysPump Launchpad v1 (Uniswap v3 pools)', address: '0x5afe876a625a6fe230dd361b9a5bef8e9bea6fe3', topic0: ELYSPUMP_V1_LAUNCH, startBlock: 0, layout: { token: T(1), creator: T(3), poolId: null } },
      { id: 'elyspump-v2', label: 'ElysPump Launchpad v2 hook', address: '0xe11cafa5901b0aab51eb78251488400f9e4320cc', topic0: ELYSPUMP_LAUNCHED, startBlock: 6_000, layout: { token: T(1), creator: T(2), poolId: T(3) } },
      { id: 'elyspump-v3', label: 'ElysPump Launchpad v3 hook (official Uniswap v4)', address: '0xbacf71bf02b8cfe171853c5ec4a060ba2ac1e0cc', topic0: ELYSPUMP_LAUNCHED, startBlock: 264_900, layout: { token: T(1), creator: T(2), poolId: T(3) } },
    ],
  },
  {
    id: 'kleos',
    name: 'Kleos',
    site: 'https://www.thekleos.pro',
    tokenUrl: (t) => `https://www.thekleos.pro/token/${t.toLowerCase()}`,
    evidence: 'thekleos.pro app config (legacy, launchpad, v4, pairs, v5 and older v5 launchers with deploy blocks).',
    sources: [
      { id: 'kleos-curve-legacy', label: 'Kleos bonding curve (legacy)', address: '0x7700cb672bbd853cf57e82ea14c3ebbaac3ec470', topic0: KLEOS_CURVE_CREATED, startBlock: 7_747, layout: { token: T(1), creator: T(2), poolId: null } },
      { id: 'kleos-curve', label: 'Kleos bonding curve (graduates to FluxSwap)', address: '0x6e3afddc49f5d43858a1fdd48184426ded11029b', topic0: KLEOS_CURVE_CREATED, startBlock: 12_423, layout: { token: T(1), creator: T(2), poolId: null } },
      { id: 'kleos-v4', label: 'Kleos v4 launcher', address: '0x893217cbf5c054fd6ee56893b313a4b98c4403e4', topic0: KLEOS_V4_LAUNCHED, startBlock: 21_155, layout: { token: T(1), creator: T(2), poolId: null } },
      { id: 'kleos-pairs', label: 'Kleos pairs launcher (KLEOS quote)', address: '0x3ad2ea50c1bffbde6fa47e219d2e1e838b22cb77', topic0: KLEOS_V4_LAUNCHED, startBlock: 97_316, layout: { token: T(1), creator: T(2), poolId: null } },
      { id: 'kleos-v5-old', label: 'Kleos v5 launcher (older)', address: '0x2da68edff4588a77b55a829689c382f2acb39502', topic0: KLEOS_V4_LAUNCHED, startBlock: 170_300, layout: { token: T(1), creator: T(2), poolId: null } },
      { id: 'kleos-v5', label: 'Kleos v5 launcher (official Uniswap v4)', address: '0x1c24b6d08220c9584df1e3d8a15ad7b0d9bc2e6a', topic0: KLEOS_V4_LAUNCHED, startBlock: 405_479, layout: { token: T(1), creator: T(2), poolId: null } },
    ],
  },
  {
    id: 'perpme',
    name: 'PerpMe',
    site: 'https://perpme.fun/elysium',
    tokenUrl: null,
    evidence: 'perpme.fun/elysium contract list (Factory, Hook) and the explorer-verified PerpMeV4Factory source.',
    sources: [
      { id: 'perpme-v4', label: 'PerpMeV4Factory', address: '0xa338c80bbec54f3439f6af22d21723226abc48bd', topic0: PERPME_TOKEN_LAUNCHED, startBlock: 289_000, layout: { token: T(1), creator: T(2), poolId: T(3) } },
    ],
    otherContracts: [{ role: 'Hook', address: '0xb67656ce894ac93c0164d8490ad23161a77ee000' }],
  },
];

export const LAUNCHPAD_IDS = LAUNCHPADS.map((p) => p.id);

export function launchpadById(id: string): Launchpad | undefined {
  return LAUNCHPADS.find((p) => p.id === id);
}

/** Every indexed source with its launchpad id. */
export function allSources(): Array<LaunchSource & { launchpad: string }> {
  return LAUNCHPADS.flatMap((p) => p.sources.map((s) => ({ ...s, launchpad: p.id })));
}
