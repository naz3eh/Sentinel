import {
  AccountAllowanceApproveTransaction,
  AccountId,
  Client,
  ContractExecuteTransaction,
  Hbar,
  TransactionId,
} from '@hiero-ledger/sdk';
import { type CheckReport } from '@sentinel/shared';
import { toMirrorTxId } from '@sentinel/shared/mirror';
import {
  createPublicClient,
  encodeFunctionData,
  hexToBytes,
  http,
  parseAbi,
  type Address,
} from 'viem';
import { tokenAddress } from '../markets/check.js';
import { routerId, tokens, type Balances } from './policy.js';
import type { Fill, Run } from './journal.js';

const mirror = 'https://testnet.mirrornode.hedera.com/api/v1';
const abi = parseAbi([
  'function swapExactETHForTokens(uint256,address[],address,uint256) payable returns (uint256[])',
  'function swapExactTokensForETH(uint256,uint256,address[],address,uint256) returns (uint256[])',
  'function allowance(address,address) view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
]);
async function mirrorGet(path: string) {
  const response = await fetch(mirror + path, {
    signal: AbortSignal.timeout(12000),
    redirect: 'error',
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Hedera mirror returned ' + response.status);
  // Refuse imprecise JSON amounts; contract receipts must reconcile in atomic units.
  return JSON.parse(await response.text(), (_key, value) => {
    if (typeof value === 'number' && !Number.isSafeInteger(value))
      throw new Error('Imprecise mirror integer');
    return value;
  });
}
type Transfer = { account: string; amount: number; token_id?: string };
type MirrorRow = {
  name: string;
  nonce: number;
  transaction_id: string;
  scheduled: boolean;
  result: string;
  consensus_timestamp: string;
  parent_consensus_timestamp?: string | null;
  charged_tx_fee: number;
  transfers: Transfer[];
  token_transfers: Transfer[];
  staking_reward_transfers?: Transfer[];
};
type Tx = NonNullable<Run['tx']>;
export function reconcile(rows: MirrorRow[], account: string, tx: Tx): Fill | null {
  const matches = rows.filter((r) => r.transaction_id === toMirrorTxId(tx.id) && !r.scheduled);
  const parent = matches.find((r) => r.nonce === 0 && r.result !== 'DUPLICATE_TRANSACTION');
  if (!parent) return null;
  if (parent.name !== 'CONTRACTCALL' || !tx.id.startsWith(account + '@'))
    throw new Error('Unexpected receipt payer or transaction type');
  const fee = BigInt(parent.charged_tx_fee);
  const base = {
    consensus: parent.consensus_timestamp,
    fee: fee.toString(),
    result: parent.result,
  };
  if (parent.result !== 'SUCCESS') return { ...base, status: 'failed', spent: '0', received: '0' };
  const sum = (items: Transfer[]) =>
    items.filter((t) => t.account === account).reduce((n, t) => n + BigInt(t.amount), 0n);
  const family = [
    parent,
    ...matches.filter(
      (r) =>
        r.nonce > 0 &&
        r.parent_consensus_timestamp === parent.consensus_timestamp &&
        r.result === 'SUCCESS',
    ),
  ];
  const hbar = family.reduce(
    (n, r) => n + sum(r.transfers) - sum(r.staking_reward_transfers ?? []),
    fee,
  );
  const usdc = family.reduce(
    (n, r) => n + sum(r.token_transfers.filter((t) => t.token_id === tokens.usdc)),
    0n,
  );
  const received = tx.sellHbar ? usdc : hbar,
    spent = tx.sellHbar ? -hbar : -usdc;
  if (spent !== BigInt(tx.input) || received < BigInt(tx.minOut))
    throw new Error('Wallet deltas do not match the reserved swap; keep the intent pending');
  return { ...base, status: 'filled', spent: String(spent), received: String(received) };
}
export function swapCall(r: CheckReport, recipient: Address, minOut: bigint, deadline: number) {
  const sell = r.direction === 'HBAR_TO_USDC',
    wh = tokenAddress(tokens.whbar),
    us = tokenAddress(tokens.usdc);
  const data = sell
    ? encodeFunctionData({
        abi,
        functionName: 'swapExactETHForTokens',
        args: [minOut, [wh, us], recipient, BigInt(deadline)],
      })
    : encodeFunctionData({
        abi,
        functionName: 'swapExactTokensForETH',
        args: [BigInt(r.amountIn), minOut, [us, wh], recipient, BigInt(deadline)],
      });
  return { data, value: sell ? BigInt(r.amountIn) : 0n };
}
export function buildSwap(
  id: TransactionId,
  call: ReturnType<typeof swapCall>,
  gas: number,
  transactionFee: bigint,
) {
  return new ContractExecuteTransaction()
    .setTransactionId(id)
    .setRegenerateTransactionId(false)
    .setTransactionValidDuration(90)
    .setContractId(routerId)
    .setGas(Number(gas))
    .setFunctionParameters(hexToBytes(call.data))
    .setPayableAmount(Hbar.fromTinybars(call.value.toString()))
    .setMaxTransactionFee(Hbar.fromTinybars(transactionFee.toString()));
}
export function chainPorts(account: string, client: Client, feeCap: bigint, rpcUrl?: string) {
  const rpc = createPublicClient({
    transport: http(rpcUrl ?? 'https://testnet.hashio.io/api', { timeout: 12000 }),
  });
  const usdcAddress = tokenAddress(tokens.usdc);
  async function identity(): Promise<Address> {
    const data = await mirrorGet('/accounts/' + account);
    if (data?.account !== account || data.deleted || !/^0x[0-9a-f]{40}$/i.test(data.evm_address))
      throw new Error('Trader account unavailable on testnet');
    if ((await rpc.getChainId()) !== tokens.chainId) throw new Error('Wrong RPC chain');
    return data.evm_address;
  }
  return {
    async balances(): Promise<Balances> {
      const owner = await identity();
      const blockNumber = await rpc.getBlockNumber({ cacheTime: 0 });
      const [association, hbar, usdc, allowance] = await Promise.all([
        mirrorGet('/accounts/' + account + '/tokens?token.id=' + tokens.usdc),
        rpc.getBalance({ address: owner, blockNumber }),
        rpc.readContract({
          abi,
          address: usdcAddress,
          functionName: 'balanceOf',
          args: [owner],
          blockNumber,
        }),
        rpc.readContract({
          abi,
          address: usdcAddress,
          functionName: 'allowance',
          args: [owner, tokenAddress(routerId)],
          blockNumber,
        }),
      ]);
      return {
        hbar: hbar / 10000000000n,
        usdc,
        allowance,
        associated:
          association?.tokens?.some((t: { token_id: string }) => t.token_id === tokens.usdc) ===
          true,
      };
    },
    async prepareAllowance(amount: bigint) {
      const id = TransactionId.generate(AccountId.fromString(account));
      const tx = new AccountAllowanceApproveTransaction()
        .approveTokenAllowance(tokens.usdc, account, routerId, amount)
        .setTransactionId(id)
        .setRegenerateTransactionId(false)
        .setTransactionValidDuration(90)
        .setMaxTransactionFee(Hbar.fromTinybars(feeCap.toString()))
        .freezeWith(client);
      return {
        id: id.toString(),
        send: async () => {
          await tx.execute(client);
        },
      };
    },
    approvalReceipt: (id: string) => lookupApproval(account, id),
    async prepare(r: CheckReport, minOut: bigint, deadline: number) {
      const owner = await identity(),
        call = swapCall(r, owner, minOut, deadline);
      const estimated = await rpc.estimateGas({
        account: owner,
        to: tokenAddress(routerId),
        data: call.data,
        value: call.value * 10000000000n,
      });
      const gas = (estimated * 12n) / 10n + 1n;
      const gasReserve = (gas * (await rpc.getGasPrice()) + 9999999999n) / 10000000000n;
      if (gas > 1000000n || gasReserve >= feeCap)
        throw new Error('Simulation exceeds configured execution fee budget');
      const id = TransactionId.generate(AccountId.fromString(account));
      const transaction = buildSwap(id, call, Number(gas), feeCap - gasReserve).freezeWith(client);
      return {
        id: id.toString(),
        send: async () => {
          await transaction.execute(client);
        },
      };
    },
    receipt: (tx: Tx) => lookupFill(account, tx),
  };
}
export async function lookupFill(account: string, tx: Tx): Promise<Fill | null> {
  const data = await mirrorGet('/transactions/' + toMirrorTxId(tx.id));
  if (data) return reconcile(data.transactions, account, tx);
  // Once the mirror has ingested past the SDK transaction validity plus its lag margin,
  // the original ID cannot newly reach consensus. Never create a replacement here.
  return await expired(tx.id);
}
async function expired(id: string): Promise<Fill | null> {
  const expiry = Number(id.split('@')[1]?.split('.')[0]) + 90 + 120;
  if (Date.now() / 1000 > expiry) {
    const tip = await mirrorGet('/blocks?limit=1&order=desc');
    const time = tip?.blocks?.[0]?.timestamp?.to;
    if (Number(time) > expiry)
      return {
        status: 'failed',
        result: 'EXPIRED_UNSUBMITTED',
        consensus: time,
        fee: '0',
        received: '0',
        spent: '0',
      };
  }
  return null;
}

export async function lookupApproval(account: string, id: string) {
  const data = await mirrorGet('/transactions/' + toMirrorTxId(id));
  if (!data) return expired(id);
  const parent = (data.transactions as MirrorRow[]).find(
    (r) =>
      r.transaction_id === toMirrorTxId(id) &&
      !r.scheduled &&
      r.nonce === 0 &&
      r.result !== 'DUPLICATE_TRANSACTION',
  );
  if (!parent) return null;
  if (!id.startsWith(account + '@') || parent.name !== 'CRYPTOAPPROVEALLOWANCE')
    throw new Error('Unexpected allowance receipt');
  return {
    result: parent.result,
    fee: String(parent.charged_tx_fee),
    consensus: parent.consensus_timestamp,
  };
}
