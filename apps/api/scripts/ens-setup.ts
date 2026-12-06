// ENS setup for Sentinel on Sepolia (ENSv2): register ENS_NAME and publish its ENSIP-26 agent
// records. DRY RUN BY DEFAULT: without --yes it only reads chain state and prints the transactions
// it would send. Nothing is approved, registered or written unless --yes is passed.
//
//   pnpm --filter @sentinel/api run script ens-setup --api-url https://api.example.com
//   pnpm --filter @sentinel/api run script ens-setup --api-url https://api.example.com --yes
//   pnpm --filter @sentinel/api run script ens-setup --api-url https://api.example.com --records-only --yes
//
// Inputs (repo-root .env, or --env-file <path>): ENS_NAME, SEPOLIA_RPC_URL, ENS_OWNER_KEY (a Sepolia
// test EOA key; never printed). Options: --token usdc|dai|circle-usdc (fee token, default usdc =
// the deployment's MockUSDC), --years N (default 1), --price, --seller, --topic, --network.
//
// Flow, per docs.ens.domains (ENSv2 on Sepolia): deploy a per-account Permissioned Resolver through
// the VerifiableFactory (skipped if it already exists), approve the fee token to the ETH Registrar,
// commit, wait MIN_COMMITMENT_AGE, register, then look the resolver up fresh through the Universal
// Resolver and write all text records with ENSjs setRecords (one multicall transaction). Finally
// every record is re-read through the Universal Resolver and compared.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { addEnsContracts } from '@ensdomains/ensjs';
import {
  getAvailable,
  getRegisterPrice,
  getResolver,
  isPaymentToken,
} from '@ensdomains/ensjs/public';
import { getOwner } from '@ensdomains/ensjs/public/v2';
import { randomSecret } from '@ensdomains/ensjs/utils';
import { commitName, commitNameWriteParameters, registerName } from '@ensdomains/ensjs/wallet';
import { setRecords, setRecordsWriteParameters } from '@ensdomains/ensjs/wallet/v2';
import {
  createPublicClient,
  createWalletClient,
  concat,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  getCreate2Address,
  http,
  keccak256,
  parseAbi,
  parseEventLogs,
  stringToHex,
  zeroAddress,
  type Address,
  type Hash,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { normalize } from 'viem/ens';

const ROOT_ENV_PATH = fileURLToPath(new URL('../../../.env', import.meta.url));
const ETHERSCAN = 'https://sepolia.etherscan.io';

// ---------------------------------------------------------------------------------------- args

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(n);
function option(n: string): string | undefined {
  const i = argv.indexOf(n);
  if (i >= 0) return argv[i + 1];
  return argv.find((a) => a.startsWith(`${n}=`))?.slice(n.length + 1);
}

function die(msg: string, code = 1): never {
  console.error(`error: ${msg}`);
  process.exit(code);
}

const SEND = flag('--yes');
const RECORDS_ONLY = flag('--records-only');
const envFile = option('--env-file') ?? ROOT_ENV_PATH;
if (existsSync(envFile)) process.loadEnvFile(envFile);
const env = (k: string) => process.env[k]?.trim() || undefined;

// ---------------------------------------------------------------------------------- validation

const HEDERA_ID = /^0\.0\.\d{1,12}$/;

function httpsBase(v: string | undefined): string | undefined {
  if (!v) return undefined;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    die(`--api-url is not a valid URL`);
  }
  if (u.protocol !== 'https:') die('--api-url must use https');
  if (u.username || u.password) die('--api-url must not contain credentials');
  if (u.search || u.hash) die('--api-url must be a base URL without query or fragment');
  return u.href.replace(/\/+$/, '');
}

const apiUrl = httpsBase(option('--api-url'));
const price = option('--price') ?? '0.01';
const paymentTokenId = '0.0.429274';
const seller = option('--seller') ?? '0.0.11735699';
const topic = option('--topic') ?? '0.0.11749094';
const network = option('--network') ?? 'hedera:testnet';
const years = Number(option('--years') ?? '1');
if (!/^\d{1,6}(\.\d{1,6})?$/.test(price)) die('--price must be a decimal USDC amount');
if (!HEDERA_ID.test(seller) || !HEDERA_ID.test(topic)) die('--seller and --topic must be 0.0.N');
if (network !== 'hedera:testnet' && network !== 'hedera:mainnet') die('--network must be hedera:testnet or hedera:mainnet');
if (!Number.isInteger(years) || years < 1 || years > 10) die('--years must be 1..10');

function buildRecords(api: string): { key: string; value: string }[] {
  const context = JSON.stringify({
    service: 'sentinel',
    v: 1,
    desc: `Paid pre-trade check for HBAR<->USDC on SaucerSwap (Hedera ${network.split(':')[1]})`,
    network,
    pay: 'x402',
  });
  return [
    { key: 'agent-context', value: context },
    { key: 'agent-endpoint[mcp]', value: `${api}/mcp` },
    { key: 'agent-endpoint[http]', value: `${api}/v1/check` },
    { key: 'com.sentinel.price', value: `${price} USDC (${paymentTokenId})` },
    { key: 'com.sentinel.seller', value: seller },
    { key: 'com.sentinel.hcs-topic', value: topic },
    { key: 'com.sentinel.network', value: network },
  ];
}

// ------------------------------------------------------------------------------------- inputs

const missing: string[] = [];
const rawName = env('ENS_NAME');
const rpcUrl = env('SEPOLIA_RPC_URL');
const ownerKey = env('ENS_OWNER_KEY');
if (!rawName) missing.push('ENS_NAME');
if (!rpcUrl) missing.push('SEPOLIA_RPC_URL');
if (!ownerKey) missing.push('ENS_OWNER_KEY');
if (!apiUrl) missing.push('--api-url <https base URL of the API>');
if (ownerKey && !/^0x[0-9a-fA-F]{64}$/.test(ownerKey)) {
  die('ENS_OWNER_KEY is not a 0x-prefixed 32-byte hex key (value not shown)');
}

function reportMissingAndExit(): never {
  const where = existsSync(envFile) ? envFile : `${envFile} (not found; copy .env.example)`;
  console.error(`\nMissing: ${missing.join(', ')}`);
  console.error(`Set the env values in ${where}; pass --api-url on the command line.`);
  console.error('ENS_OWNER_KEY must be a Sepolia-only test key holding Sepolia ETH and the fee token.');
  process.exit(2);
}

if (!rawName || !rpcUrl) reportMissingAndExit();

let name: string;
try {
  name = normalize(rawName);
} catch {
  die(`ENS_NAME "${rawName}" is not a valid ENS name`);
}
const labels = name.split('.');
const isEth2ld = labels.length === 2 && labels[1] === 'eth';
if (!RECORDS_ONLY && !isEth2ld) {
  die(`registration supports a second-level .eth name; "${name}" is not one (use --records-only for a name you own)`);
}
const label = labels[0]!;

// ------------------------------------------------------------------------------------ clients

const chain = addEnsContracts(sepolia);
const client = createPublicClient({ chain, transport: http(rpcUrl, { timeout: 20_000 }) });
const account = ownerKey ? privateKeyToAccount(ownerKey as `0x${string}`) : undefined;
const wallet = account
  ? createWalletClient({ account, chain, transport: http(rpcUrl, { timeout: 20_000 }) })
  : undefined;

type EnsContract = 'ensEthRegistrar' | 'ensVerifiableFactory' | 'ensPermissionedResolverImpl' | 'usdc' | 'dai';
/** Sepolia ENSv2 addresses as shipped in ENSjs (they match the docs' deployments table). */
const addr = (contract: EnsContract) => chain.contracts[contract].address as Address;
const ETH_REGISTRAR = addr('ensEthRegistrar');
const FACTORY = addr('ensVerifiableFactory');
const RESOLVER_IMPL = addr('ensPermissionedResolverImpl');

// Accepted fee tokens are checked live with the rent price oracle (isPaymentToken).
const TOKENS: Record<string, Address> = {
  usdc: addr('usdc'), // MockUSDC from the ENSv2 Sepolia deployments table (free mint)
  dai: addr('dai'), // MockDAI from the same table
  'circle-usdc': '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', // Circle Sepolia USDC (docs)
};
const tokenChoice = option('--token') ?? 'usdc';
const feeToken = TOKENS[tokenChoice] ?? die(`--token must be one of ${Object.keys(TOKENS).join(', ')}`);

const factoryAbi = parseAbi([
  'function deployProxy(address implementation, uint256 salt, bytes data) returns (address)',
  'function proxyLogic() view returns (address)',
  'event ProxyDeployed(address indexed sender, address indexed proxyAddress, uint256 salt, address implementation)',
]);
const resolverInitAbi = parseAbi([
  'function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)',
]);
const ALL_ROLES = 0x1111111111111111111111111111111111111111111111111111111111111111n;
const registrarAgeAbi = parseAbi(['function MIN_COMMITMENT_AGE() view returns (uint64)']);
const erc165Abi = parseAbi(['function supportsInterface(bytes4) view returns (bool)']);
const V2_TEXT_SETTER = '0xc7279f88';

// ------------------------------------------------------------------------------------ helpers

const ui = (s: string) => console.log(s);
const tx = (h: Hash) => `${ETHERSCAN}/tx/${h}`;

function resolverSalt(owner: Address): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }],
        [keccak256(stringToHex('OwnedResolver')), owner, 0n],
      ),
    ),
  );
}

/** Predicted per-account resolver address (docs: Verifiable Factory, Computing Addresses Off-chain). */
async function predictResolver(owner: Address): Promise<Address | null> {
  try {
    const proxyLogic = await client.readContract({ address: FACTORY, abi: factoryAbi, functionName: 'proxyLogic' });
    const outerSalt = keccak256(
      encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [owner, resolverSalt(owner)]),
    );
    const initCode = concat([
      '0x3d604d80600a3d3981f3363d3d373d3d3d363d73',
      proxyLogic,
      '0x5af43d82803e903d91602b57fd5bf3',
      outerSalt,
    ]);
    return getCreate2Address({ from: FACTORY, salt: outerSalt, bytecodeHash: keccak256(initCode) });
  } catch {
    return null;
  }
}

const hasCode = async (a: Address) => ((await client.getCode({ address: a })) ?? '0x') !== '0x';

async function gasLine(label: string, est: () => Promise<bigint>, gasPrice: bigint): Promise<string> {
  try {
    const g = await est();
    return `${label}: ~${g} gas (~${Number(formatEther(g * gasPrice)).toFixed(6)} ETH)`;
  } catch (e) {
    const msg = (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
    return `${label}: gas not estimable now (${msg.split('\n')[0]})`;
  }
}

async function send(what: string, hash: Hash): Promise<void> {
  ui(`  sent ${what}: ${tx(hash)}`);
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') die(`${what} reverted: ${tx(hash)}`);
  ui(`  confirmed in block ${r.blockNumber}`);
}

async function freshV2Resolver(): Promise<Address> {
  const r = await getResolver(client, { name });
  if (!r || r === zeroAddress) die(`${name} has no resolver set`);
  const v2 = await client.readContract({ address: r, abi: erc165Abi, functionName: 'supportsInterface', args: [V2_TEXT_SETTER] });
  if (!v2) die(`resolver ${r} is not an ENSv2 Permissioned Resolver (no ${V2_TEXT_SETTER}); this script writes v2 records only`);
  return r;
}

async function verify(records: { key: string; value: string }[]): Promise<void> {
  ui('\nVerifying through the Universal Resolver:');
  let bad = 0;
  for (const { key, value } of records) {
    const got = await client.getEnsText({ name, key });
    const ok = got === value;
    if (!ok) bad++;
    ui(`  ${ok ? 'ok ' : 'BAD'} ${key}${ok ? '' : ` (got ${JSON.stringify(got)})`}`);
  }
  if (bad > 0) die(`${bad} record(s) did not verify`);
  ui(`All ${records.length} records verified. https://sepolia.app.ens.domains/${name}`);
}

// --------------------------------------------------------------------------------------- main

async function main(): Promise<void> {
  ui(`ENS setup for ${name} on Sepolia (${SEND ? 'SENDING TRANSACTIONS' : 'dry run, nothing is sent'})`);
  ui(`ETH Registrar ${ETH_REGISTRAR} · VerifiableFactory ${FACTORY} · PermissionedResolverImpl ${RESOLVER_IMPL}`);

  const available = isEth2ld ? await getAvailable(client, { name }) : false;
  const owner = await getOwner(client, { name }).catch(() => zeroAddress as Address);
  ui(`Name: ${available ? 'AVAILABLE' : 'not available'}${owner !== zeroAddress ? `, ENSv2 owner ${owner}` : ''}`);

  const duration = BigInt(years * 365 * 24 * 60 * 60);
  ui('\nFee tokens (isPaymentToken on the rent price oracle):');
  const tokenInfo: Record<string, { accepted: boolean; decimals: number; symbol: string }> = {};
  for (const [k, a] of Object.entries(TOKENS)) {
    const accepted = await isPaymentToken(client, { paymentToken: a }).catch(() => false);
    const [decimals, symbol] = await Promise.all([
      client.readContract({ address: a, abi: erc20Abi, functionName: 'decimals' }).catch(() => 18),
      client.readContract({ address: a, abi: erc20Abi, functionName: 'symbol' }).catch(() => '?'),
    ]);
    tokenInfo[k] = { accepted, decimals, symbol };
    ui(`  ${k.padEnd(12)} ${a} ${symbol} ${accepted ? 'accepted' : 'NOT accepted'}${k === tokenChoice ? '  <- selected' : ''}`);
  }
  const fee = tokenInfo[tokenChoice]!;
  if (!fee.accepted) die(`the selected fee token (${tokenChoice}) is not accepted by the registrar`);

  let total = 0n;
  if (available && !RECORDS_ONLY) {
    const { base, premium } = await getRegisterPrice(client, { label, duration, paymentToken: feeToken });
    total = base + premium;
    ui(`Registration fee for ${years} year(s): ${formatUnits(total, fee.decimals)} ${fee.symbol} (base ${formatUnits(base, fee.decimals)}, premium ${formatUnits(premium, fee.decimals)})`);
  }

  if (!apiUrl || !account || !wallet) reportMissingAndExit();
  const records = buildRecords(apiUrl);

  const [eth, bal, allowance, gasPrice] = await Promise.all([
    client.getBalance({ address: account.address }),
    client.readContract({ address: feeToken, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] }),
    client.readContract({ address: feeToken, abi: erc20Abi, functionName: 'allowance', args: [account.address, ETH_REGISTRAR] }),
    client.getGasPrice(),
  ]);
  ui(`\nOwner ${account.address}`);
  ui(`  ETH ${formatEther(eth)} · ${fee.symbol} ${formatUnits(bal, fee.decimals)} · allowance to registrar ${formatUnits(allowance, fee.decimals)}`);
  for (const [k, a] of Object.entries(TOKENS)) {
    if (k === tokenChoice) continue;
    const b = await client.readContract({ address: a, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] }).catch(() => 0n);
    ui(`  ${k} balance ${formatUnits(b, tokenInfo[k]!.decimals)}`);
  }

  ui('\nRecords to write (ENSIP-5 text records):');
  for (const r of records) ui(`  ${r.key} = ${r.value}`);

  // ------------------------------------------------------------------ records-only path
  if (RECORDS_ONLY || !available) {
    if (!RECORDS_ONLY) {
      die(owner.toLowerCase() === account.address.toLowerCase()
        ? `${name} is already yours; rerun with --records-only to update its records`
        : `${name} is not available`);
    }
    if (owner.toLowerCase() !== account.address.toLowerCase()) {
      ui(`warning: the ENSv2 owner (${owner}) is not the key's address; the write needs resolver roles`);
    }
    const resolver = await freshV2Resolver();
    ui(`\nPlan (1 transaction):`);
    ui(`  1. setRecords on resolver ${resolver} (multicall of ${records.length} setText)`);
    const params = await setRecordsWriteParameters(wallet, { name, resolverAddress: resolver, texts: records });
    ui('  ' + (await gasLine('setRecords', () => client.estimateContractGas(params as never), gasPrice)));
    if (!SEND) return void ui('\nDry run only. Re-run with --yes to send.');
    await send('setRecords', await setRecords(wallet, { name, resolverAddress: resolver, texts: records }));
    await verify(records);
    return;
  }

  // ------------------------------------------------------------------ registration path
  const predicted = await predictResolver(account.address);
  const resolverExists = predicted ? await hasCode(predicted) : false;
  const salt = resolverSalt(account.address);
  const initData = encodeFunctionData({
    abi: resolverInitAbi,
    functionName: 'initialize',
    args: [[{ account: account.address, roleBitmap: ALL_ROLES }], []],
  });
  const approveAmount = total + total / 100n; // 1% headroom for oracle rounding
  const needApprove = allowance < total;

  ui('\nPlan:');
  let n = 1;
  ui(`  ${n++}. ${resolverExists ? `reuse your Permissioned Resolver ${predicted} (already deployed)` : `deploy your Permissioned Resolver via VerifiableFactory${predicted ? ` -> ${predicted}` : ''}`}`);
  if (needApprove) ui(`  ${n++}. approve ${formatUnits(approveAmount, fee.decimals)} ${fee.symbol} to ETH Registrar ${ETH_REGISTRAR}`);
  ui(`  ${n++}. commit (commit-reveal), then wait MIN_COMMITMENT_AGE (60 s per docs)`);
  ui(`  ${n++}. register ${label}.eth for ${years} year(s), paying ${formatUnits(total, fee.decimals)} ${fee.symbol}`);
  ui(`  ${n++}. setRecords on the name's resolver, looked up fresh (multicall of ${records.length} setText)`);

  const lines: Promise<string>[] = [];
  if (!resolverExists) {
    lines.push(gasLine('deploy resolver', () => client.estimateContractGas({ account, address: FACTORY, abi: factoryAbi, functionName: 'deployProxy', args: [RESOLVER_IMPL, salt, initData] }), gasPrice));
  }
  if (needApprove) {
    lines.push(gasLine('approve', () => client.estimateContractGas({ account, address: feeToken, abi: erc20Abi, functionName: 'approve', args: [ETH_REGISTRAR, approveAmount] }), gasPrice));
  }
  const regParams = { label, owner: account.address, duration: Number(duration), secret: randomSecret(), resolverAddress: predicted ?? zeroAddress };
  lines.push(gasLine('commit', () => client.estimateContractGas(commitNameWriteParameters(wallet, regParams) as never), gasPrice));
  ui('\nGas estimates at current gas price:');
  for (const l of await Promise.all(lines)) ui(`  ${l}`);
  ui('  register, setRecords: not estimable before the earlier steps land (estimated at send time)');

  const short: string[] = [];
  if (bal < total) short.push(`${fee.symbol}: have ${formatUnits(bal, fee.decimals)}, need ${formatUnits(total, fee.decimals)}`);
  if (eth === 0n) short.push('Sepolia ETH for gas: have 0');
  if (short.length) ui(`\nInsufficient funds: ${short.join('; ')}`);

  if (!SEND) return void ui('\nDry run only. Re-run with --yes to send.');
  if (short.length) die('fund the owner first');

  // 1. resolver
  let resolverAddress = resolverExists ? predicted! : undefined;
  if (!resolverAddress) {
    const h = await wallet.writeContract({ address: FACTORY, abi: factoryAbi, functionName: 'deployProxy', args: [RESOLVER_IMPL, salt, initData] });
    await send('deploy resolver', h);
    const receipt = await client.getTransactionReceipt({ hash: h });
    const [log] = parseEventLogs({ abi: factoryAbi, eventName: 'ProxyDeployed', logs: receipt.logs });
    resolverAddress = log?.args.proxyAddress ?? die('no ProxyDeployed event in the deploy receipt');
    ui(`  resolver ${resolverAddress}`);
  }
  // 2. approve
  if (needApprove) {
    await send('approve', await wallet.writeContract({ address: feeToken, abi: erc20Abi, functionName: 'approve', args: [ETH_REGISTRAR, approveAmount] }));
  }
  // 3. commit + wait
  const params = { ...regParams, resolverAddress };
  await send('commit', await commitName(wallet, params));
  const minAge = await client.readContract({ address: ETH_REGISTRAR, abi: registrarAgeAbi, functionName: 'MIN_COMMITMENT_AGE' }).catch(() => 60n);
  const waitS = Number(minAge) + 15;
  ui(`  waiting ${waitS} s for the commitment to mature`);
  await new Promise((r) => setTimeout(r, waitS * 1000));
  // 4. register
  await send('register', await registerName(wallet, { ...params, paymentToken: feeToken }));
  // 5. records, on the resolver looked up fresh
  const resolver = await freshV2Resolver();
  await send('setRecords', await setRecords(wallet, { name, resolverAddress: resolver, texts: records }));
  await verify(records);
}

main().catch((e: unknown) => {
  const msg = (e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? String(e);
  // Never echo the key: viem errors do not contain it, but strip any 64-hex run defensively.
  die(msg.split('\n')[0]!.replace(/0x[0-9a-fA-F]{64}/g, '0x<redacted>'));
});
