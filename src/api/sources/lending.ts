/**
 * Lending on Elysium: Kinlend, a Morpho Blue deployment (the only lending market
 * found on chain 99901, 2026-12-08). Verified: code on chain, source verified on
 * the explorer as "Morpho", address from DefiLlama's kinlend adapter.
 *
 * Markets: the CreateMarket events, listed through the explorer's logs API (one
 * call, the list is cached for an hour). Per market, read on chain: totals,
 * parameters, the borrow rate from the market's rate model, the oracle price.
 * Amounts are in token units (decimal strings) and numbers; no USD guess.
 */
import { formatUnits, parseAbi, type Address, type Hex } from 'viem';
import { publicClient } from '../../chain.js';

export const KINLEND_MORPHO: Address = '0x8410eD2fCec62F4B314B15697F9c5e5524763A10';
const START_BLOCK = 13_772_683;
const CREATE_MARKET_TOPIC = '0xac4b2400f169220b0c0afdde7a0b32e775ba727ea1cb30b35f935cdaab8683ac';
const EXPLORER_API = 'https://elysium.kinetiq.xyz/api';
const SECONDS_PER_YEAR = 365 * 86_400;
const WAD = 10n ** 18n;

const MORPHO_ABI = parseAbi([
  'function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)',
  'function idToMarketParams(bytes32 id) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)',
  'function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)',
]);
const IRM_ABI = parseAbi([
  'struct MarketParams { address loanToken; address collateralToken; address oracle; address irm; uint256 lltv; }',
  'struct Market { uint128 totalSupplyAssets; uint128 totalSupplyShares; uint128 totalBorrowAssets; uint128 totalBorrowShares; uint128 lastUpdate; uint128 fee; }',
  'function borrowRateView(MarketParams marketParams, Market market) view returns (uint256)',
]);
const ORACLE_ABI = parseAbi(['function price() view returns (uint256)']);
const ERC20_ABI = parseAbi(['function symbol() view returns (string)', 'function decimals() view returns (uint8)']);

let marketIds: { ids: Hex[]; at: number } | null = null;

/** The Kinlend market ids (CreateMarket events via the explorer logs API), cached for an hour. */
export async function listMarketIds(): Promise<Hex[]> {
  if (marketIds && Date.now() - marketIds.at < 3_600_000) return marketIds.ids;
  const url = `${EXPLORER_API}?module=logs&action=getLogs&fromBlock=${START_BLOCK}&toBlock=latest&address=${KINLEND_MORPHO}&topic0=${CREATE_MARKET_TOPIC}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`explorer logs: http ${r.status}`);
  const j = (await r.json()) as { result?: Array<{ topics?: Array<string | null> }> };
  if (!Array.isArray(j.result)) throw new Error('explorer logs: no result');
  const ids = [...new Set(j.result.map((l) => l.topics?.[1]).filter((t): t is string => typeof t === 'string' && /^0x[0-9a-f]{64}$/i.test(t)))] as Hex[];
  marketIds = { ids, at: Date.now() };
  return ids;
}

const tokenInfo = new Map<string, { symbol: string | null; decimals: number | null }>();

/** Symbol and decimals of a token (cached once decimals are known); null fields when unreadable. */
export async function tokenMeta(addr: Address): Promise<{ symbol: string | null; decimals: number | null }> {
  const k = addr.toLowerCase();
  const hit = tokenInfo.get(k);
  if (hit && hit.decimals !== null) return hit;
  const [symbol, decimals] = await Promise.all([
    publicClient.readContract({ address: addr, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => null),
    publicClient.readContract({ address: addr, abi: ERC20_ABI, functionName: 'decimals' }).catch(() => null),
  ]);
  const out = { symbol: typeof symbol === 'string' ? symbol.slice(0, 24) : null, decimals: typeof decimals === 'number' ? decimals : null };
  tokenInfo.set(k, out);
  return out;
}

/** Yearly rate from a per-second WAD rate, compounded (Morpho's own convention). */
export function apyFromRate(ratePerSec: bigint): number {
  return Math.expm1((Number(ratePerSec) / 1e18) * SECONDS_PER_YEAR);
}

async function readMarket(id: Hex) {
  const [m, p] = await Promise.all([
    publicClient.readContract({ address: KINLEND_MORPHO, abi: MORPHO_ABI, functionName: 'market', args: [id] }),
    publicClient.readContract({ address: KINLEND_MORPHO, abi: MORPHO_ABI, functionName: 'idToMarketParams', args: [id] }),
  ]);
  const [totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee] = m;
  const [loanToken, collateralToken, oracle, irm, lltv] = p;
  const [loan, coll, rate, price] = await Promise.all([
    tokenMeta(loanToken),
    tokenMeta(collateralToken),
    publicClient
      .readContract({
        address: irm,
        abi: IRM_ABI,
        functionName: 'borrowRateView',
        args: [
          { loanToken, collateralToken, oracle, irm, lltv },
          { totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee },
        ],
      })
      .catch(() => null),
    publicClient.readContract({ address: oracle, abi: ORACLE_ABI, functionName: 'price' }).catch(() => null),
  ]);
  const utilization = totalSupplyAssets > 0n ? Number((totalBorrowAssets * 1_000_000n) / totalSupplyAssets) / 1e6 : null;
  const borrowApy = rate === null ? null : apyFromRate(rate);
  const feeShare = Number(fee) / 1e18;
  const supplyApy = borrowApy === null || utilization === null ? null : borrowApy * utilization * (1 - feeShare);
  const amount = (v: bigint) => (loan.decimals === null ? null : formatUnits(v, loan.decimals));
  // Morpho oracle price: collateral in loan token, scaled by 1e36 + loanDecimals - collateralDecimals.
  const collateralPrice = price === null || loan.decimals === null || coll.decimals === null ? null : Number(price) / 10 ** (36 + loan.decimals - coll.decimals);
  return {
    id,
    loanToken: { address: loanToken.toLowerCase(), symbol: loan.symbol },
    collateralToken: { address: collateralToken.toLowerCase(), symbol: coll.symbol },
    lltvPct: Number((lltv * 10_000n) / WAD) / 100,
    supplied: amount(totalSupplyAssets),
    borrowed: amount(totalBorrowAssets),
    available: amount(totalSupplyAssets - totalBorrowAssets),
    utilizationPct: utilization === null ? null : utilization * 100,
    borrowApyPct: borrowApy === null ? null : borrowApy * 100,
    supplyApyPct: supplyApy === null ? null : supplyApy * 100,
    feePct: feeShare * 100,
    /** Price of one collateral token in loan tokens, from the market's own oracle. */
    collateralPriceInLoanToken: collateralPrice !== null && Number.isFinite(collateralPrice) ? collateralPrice : null,
    oracle: oracle.toLowerCase(),
    rateModel: irm.toLowerCase(),
    lastUpdate: Number(lastUpdate),
  };
}

export async function readLending() {
  const ids = await listMarketIds();
  const markets = [];
  for (const id of ids) markets.push(await readMarket(id));
  markets.sort((a, b) => Number(b.supplied ?? 0) - Number(a.supplied ?? 0));
  return {
    source: 'Elysium chain (Kinlend, Morpho Blue), read directly from the contracts',
    note: 'APYs are yearly percent, compounded, from the rate model of each market. Amounts are in loan token units.',
    protocols: [{ name: 'Kinlend', type: 'Morpho Blue', address: KINLEND_MORPHO.toLowerCase(), url: 'https://defillama.com/protocol/kinlend' }],
    count: markets.length,
    markets: markets.map((m) => ({ protocol: 'Kinlend', ...m })),
  };
}

/** Multicall3, verified to have code on Elysium (99901) on 2026-12-08. */
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';
const VIRTUAL_SHARES = 10n ** 6n;
const VIRTUAL_ASSETS = 1n;

/** Morpho's SharesMathLib: assets of `shares`, rounded down (supply) or up (borrow). */
export function sharesToAssets(shares: bigint, totalAssets: bigint, totalShares: bigint, roundUp: boolean): bigint {
  const num = shares * (totalAssets + VIRTUAL_ASSETS);
  const den = totalShares + VIRTUAL_SHARES;
  return roundUp ? (num + den - 1n) / den : num / den;
}

export interface LendingPosition {
  protocol: 'Kinlend';
  marketId: Hex;
  loanToken: { address: string; symbol: string | null; decimals: number | null };
  collateralToken: { address: string; symbol: string | null; decimals: number | null };
  /** Loan token units, decimal strings; null when the token's decimals are unknown. */
  supplied: string | null;
  borrowed: string | null;
  /** Collateral token units. */
  collateral: string | null;
  lltvPct: number;
}

/**
 * The wallet's Kinlend positions: position(id, user) for every market in one
 * multicall, then the totals and tokens of the markets where it has something.
 * Supplied and borrowed come from the shares and the market totals as of the
 * market's last update (interest accrued since then is not added).
 */
export async function readLendingPositions(user: Address): Promise<LendingPosition[]> {
  const ids = await listMarketIds();
  if (ids.length === 0) return [];
  const res = await publicClient.multicall({
    contracts: ids.map((id) => ({ address: KINLEND_MORPHO, abi: MORPHO_ABI, functionName: 'position' as const, args: [id, user] as const })),
    multicallAddress: MULTICALL3,
    allowFailure: true,
  });
  const out: LendingPosition[] = [];
  for (let i = 0; i < ids.length; i++) {
    const r = res[i];
    if (!r || r.status !== 'success') throw new Error('kinlend position read failed');
    const [supplyShares, borrowShares, collateral] = r.result as readonly [bigint, bigint, bigint];
    if (supplyShares === 0n && borrowShares === 0n && collateral === 0n) continue;
    const id = ids[i]!;
    const [m, p] = await Promise.all([
      publicClient.readContract({ address: KINLEND_MORPHO, abi: MORPHO_ABI, functionName: 'market', args: [id] }),
      publicClient.readContract({ address: KINLEND_MORPHO, abi: MORPHO_ABI, functionName: 'idToMarketParams', args: [id] }),
    ]);
    const [totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares] = m;
    const [loanToken, collateralToken, , , lltv] = p;
    const [loan, coll] = await Promise.all([tokenMeta(loanToken), tokenMeta(collateralToken)]);
    const fmt = (v: bigint, d: number | null) => (d === null ? null : formatUnits(v, d));
    out.push({
      protocol: 'Kinlend',
      marketId: id,
      loanToken: { address: loanToken.toLowerCase(), ...loan },
      collateralToken: { address: collateralToken.toLowerCase(), ...coll },
      supplied: fmt(sharesToAssets(supplyShares, totalSupplyAssets, totalSupplyShares, false), loan.decimals),
      borrowed: fmt(sharesToAssets(borrowShares, totalBorrowAssets, totalBorrowShares, true), loan.decimals),
      collateral: fmt(collateral, coll.decimals),
      lltvPct: Number((lltv * 10_000n) / WAD) / 100,
    });
  }
  return out;
}
