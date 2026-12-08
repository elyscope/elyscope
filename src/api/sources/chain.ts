/**
 * The chain overview: latest block, gas price and HYPE/USD, read from the Elysium
 * RPC and our price module. Total value locked comes from the protocols snapshot.
 */
import { formatGwei } from 'viem';
import { publicClient } from '../../chain.js';
import { config } from '../../config.js';
import { hypeUsd } from '../../price.js';

export async function readChain() {
  const [block, gas, hype] = await Promise.all([
    publicClient.getBlock({ blockTag: 'latest' }),
    publicClient.getGasPrice().catch(() => null),
    hypeUsd().catch(() => null),
  ]);
  return {
    source: 'Elysium RPC, HYPE price from Montra or Hyperliquid',
    chainId: config.chainId,
    name: 'Elysium (Kinetiq)',
    gasToken: 'HYPE',
    explorer: 'https://elysium.kinetiq.xyz/explorer',
    block: {
      number: Number(block.number),
      timestamp: Number(block.timestamp),
      transactions: block.transactions.length,
      gasUsed: block.gasUsed.toString(),
    },
    gasPriceGwei: gas === null ? null : Number(formatGwei(gas)),
    hypeUsd: hype ? hype.usd : null,
  };
}
