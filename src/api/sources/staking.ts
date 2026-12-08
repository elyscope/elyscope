/**
 * Liquid staking on Elysium. kHYPE (Kinetiq) is the one staked HYPE token found on
 * Elysium (2026-12-08): on Elysium it is a bridged token (Arbitrum bridge proxy whose
 * l1Address is kHYPE on HyperEVM), so the bridged supply is read on Elysium and the
 * exchange rate on HyperEVM, from Kinetiq's StakingAccountant (kHYPEToHYPE).
 * Both contracts verified to have code; read-only calls.
 */
import { createPublicClient, formatUnits, http, parseAbi, type Address } from 'viem';
import { publicClient } from '../../chain.js';
import { hypeUsd } from '../../price.js';

export const KHYPE_ELYSIUM: Address = '0x248888D396A546A69A188f3Deb476964e581E9d0';
export const KINETIQ_ACCOUNTANT_HYPEREVM: Address = '0x9209648Ec9D448EF57116B73A2f081835643dc7A';
const HYPEREVM_RPC = 'https://rpc.hyperliquid.xyz/evm';

const hyperevm = createPublicClient({ transport: http(HYPEREVM_RPC, { timeout: 15_000, retryCount: 2 }) });

export async function readStaking() {
  const [supply, rate, hype] = await Promise.all([
    publicClient.readContract({ address: KHYPE_ELYSIUM, abi: parseAbi(['function totalSupply() view returns (uint256)']), functionName: 'totalSupply' }),
    hyperevm
      .readContract({ address: KINETIQ_ACCOUNTANT_HYPEREVM, abi: parseAbi(['function kHYPEToHYPE(uint256) view returns (uint256)']), functionName: 'kHYPEToHYPE', args: [10n ** 18n] })
      .catch(() => null),
    hypeUsd().catch(() => null),
  ]);
  const bridged = Number(formatUnits(supply, 18));
  const hypePerKhype = rate === null ? null : Number(formatUnits(rate, 18));
  const valueHype = hypePerKhype === null ? null : bridged * hypePerKhype;
  return {
    source: 'Elysium chain (bridged kHYPE supply) and HyperEVM (Kinetiq exchange rate)',
    count: 1,
    assets: [
      {
        protocol: 'Kinetiq',
        symbol: 'kHYPE',
        type: 'liquid staking (bridged from HyperEVM)',
        address: KHYPE_ELYSIUM.toLowerCase(),
        underlying: 'HYPE',
        hypePerToken: hypePerKhype,
        supplyOnElysium: bridged,
        valueHype,
        valueUsd: valueHype !== null && hype ? valueHype * hype.usd : null,
        url: 'https://kinetiq.xyz',
      },
    ],
  };
}
