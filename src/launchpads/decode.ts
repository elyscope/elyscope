/**
 * Turns one raw launch log into a launch row. Pure: no network, no database.
 * A log that does not fit its layout (wrong topic, a slot that is not an
 * address) is refused with null, never guessed.
 */
import { decodeEventLog, type Hex } from 'viem';
import { VOLTA_POOL_CREATED, type LaunchSource, type Slot } from './registry.js';

/** The raw eth_getLogs entry (blockTimestamp is given by the Elysium RPC, not by every node). */
export interface RawLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  logIndex: string;
  blockTimestamp?: string;
  removed?: boolean;
}

export interface DecodedLaunch {
  token: string;
  creator: string | null;
  poolId: string | null;
  name: string | null;
  symbol: string | null;
  blockNumber: number;
  txHash: string;
  logIndex: number;
  /** Unix seconds, null when the log did not carry the block time. */
  launchedAt: number | null;
}

const ZERO_PAD = /^0x0{24}([0-9a-f]{40})$/;
const WORD = /^[0-9a-f]{64}$/;

function slotWord(log: RawLog, slot: Slot): string | null {
  if ('topic' in slot) {
    const t = log.topics[slot.topic];
    return typeof t === 'string' && /^0x[0-9a-fA-F]{64}$/.test(t) ? t.toLowerCase() : null;
  }
  const data = log.data.toLowerCase();
  if (!/^0x[0-9a-f]*$/.test(data)) return null;
  const w = data.slice(2 + slot.word * 64, 2 + (slot.word + 1) * 64);
  return WORD.test(w) ? `0x${w}` : null;
}

/** An address in a 32-byte slot (left padded with zeros), or null. The zero address is null too. */
export function slotAddress(log: RawLog, slot: Slot): string | null {
  const w = slotWord(log, slot);
  const m = w ? ZERO_PAD.exec(w) : null;
  if (!m || /^0{40}$/.test(m[1]!)) return null;
  return `0x${m[1]}`;
}

function slotBytes32(log: RawLog, slot: Slot): string | null {
  const w = slotWord(log, slot);
  return w && !/^0x0{64}$/.test(w) ? w : null;
}

function hexNum(v: string | undefined): number | null {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{1,16}$/.test(v)) return null;
  const n = Number.parseInt(v, 16);
  return Number.isSafeInteger(n) ? n : null;
}

/** A token name or symbol as shown: control characters removed, trimmed, at most 64 characters; empty is null. */
export const cleanText = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
  return s.length ? s : null;
};

/** Volta (Flaunch fork) PoolCreated, from the explorer-verified ABI: the creator and names sit in a tuple. */
const VOLTA_ABI = [
  {
    type: 'event',
    name: 'PoolCreated',
    inputs: [
      { indexed: true, name: '_poolId', type: 'bytes32' },
      { indexed: false, name: '_memecoin', type: 'address' },
      { indexed: false, name: '_memecoinTreasury', type: 'address' },
      { indexed: false, name: '_tokenId', type: 'uint256' },
      { indexed: false, name: '_currencyFlipped', type: 'bool' },
      { indexed: false, name: '_flaunchFee', type: 'uint256' },
      {
        indexed: false,
        name: '_params',
        type: 'tuple',
        components: [
          { name: 'name', type: 'string' },
          { name: 'symbol', type: 'string' },
          { name: 'tokenUri', type: 'string' },
          { name: 'premineAmount', type: 'uint256' },
          { name: 'creator', type: 'address' },
          { name: 'swapFee', type: 'uint24' },
          { name: 'creatorSplit', type: 'tuple', components: [{ name: 'creator', type: 'uint24' }, { name: 'buyback', type: 'uint24' }, { name: 'holders', type: 'uint24' }] },
          { name: 'antiSnipe', type: 'tuple', components: [{ name: 'startFee', type: 'uint24' }, { name: 'duration', type: 'uint32' }] },
          { name: 'flaunchAt', type: 'uint256' },
          { name: 'initialPriceParams', type: 'bytes' },
          { name: 'pairedToken', type: 'address' },
        ],
      },
    ],
  },
] as const;

function voltaExtras(log: RawLog): { creator: string | null; name: string | null; symbol: string | null } {
  try {
    const ev = decodeEventLog({ abi: VOLTA_ABI, data: log.data as Hex, topics: log.topics as [Hex, ...Hex[]] });
    const p = ev.args._params;
    const creator = /^0x[0-9a-fA-F]{40}$/.test(p.creator) && !/^0x0{40}$/.test(p.creator) ? p.creator.toLowerCase() : null;
    return { creator, name: cleanText(p.name), symbol: cleanText(p.symbol) };
  } catch {
    return { creator: null, name: null, symbol: null };
  }
}

/** One launch log of `source` as a row, or null when it does not match. */
export function decodeLaunch(source: Pick<LaunchSource, 'address' | 'topic0' | 'layout'>, log: RawLog): DecodedLaunch | null {
  if (log.removed) return null;
  if (typeof log.address !== 'string' || log.address.toLowerCase() !== source.address.toLowerCase()) return null;
  if (!Array.isArray(log.topics) || (log.topics[0] ?? '').toLowerCase() !== source.topic0.toLowerCase()) return null;
  const token = slotAddress(log, source.layout.token);
  const blockNumber = hexNum(log.blockNumber);
  const logIndex = hexNum(log.logIndex);
  const txHash = typeof log.transactionHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(log.transactionHash) ? log.transactionHash.toLowerCase() : null;
  if (!token || blockNumber === null || logIndex === null || !txHash) return null;
  let creator = source.layout.creator ? slotAddress(log, source.layout.creator) : null;
  let name: string | null = null;
  let symbol: string | null = null;
  if (source.topic0.toLowerCase() === VOLTA_POOL_CREATED) {
    const x = voltaExtras(log);
    creator = creator ?? x.creator;
    name = x.name;
    symbol = x.symbol;
  }
  const ts = hexNum(log.blockTimestamp);
  return {
    token,
    creator,
    poolId: source.layout.poolId ? slotBytes32(log, source.layout.poolId) : null,
    name,
    symbol,
    blockNumber,
    txHash,
    logIndex,
    launchedAt: ts !== null && ts > 0 ? ts : null,
  };
}
