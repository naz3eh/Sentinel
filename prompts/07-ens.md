# Step 7: ENS on Sepolia (code ready; registration only after Nazeeh says yes)

## Goal
An outside agent types our ENS name, resolves the ENSIP-26 records, and reaches a paid check. Build
two things:
- **the reader**, in the web app's Discover panel;
- **the setup script**, which writes the records. It must never register, approve or write
  anything without `--yes`, and Nazeeh decides when to pass that.

## Docs: read these first, and follow them over anything here
- https://docs.ens.domains/web/ensv2-readiness
- https://docs.ens.domains/web/records
- https://docs.ens.domains/ensv2/subnames
- https://docs.ens.domains/ensip/26
- https://docs.ens.domains/llms-full.txt (search it for the Sepolia ENSv2 deployment addresses,
  registration with stablecoin fees, and ENSjs)

Fetch them with the web-fetch agent or `curl`. Record in your report the exact Sepolia addresses
and the registration flow you found. If the docs contradict this prompt, follow the docs and say
so.

## Rules from the kickoff
- **Reading:**
  - use viem ≥ 2.35 (Universal Resolver plus CCIP Read);
  - never hardcode resolver addresses;
  - treat any dot-separated input as a possible name.
  - Optional smoke test: `ur.integration-tests.eth` resolves to `0x2222…2222`.
- **Writing:**
  - use ENSjs ≥ 5.2.5;
  - new registrations are ENSv2-only, with fees paid in a stablecoin (Sepolia USDC or test DAI), so
    add an approval step;
  - look up token IDs and the resolver fresh at write time;
  - subnames live in each name's own subregistry.
- **Records**, all ENSIP-5 text records:
  - `agent-context`: compact JSON, e.g.
    `{"service":"sentinel","v":1,"desc":"Paid pre-trade check for HBAR<->USDC on SaucerSwap (Hedera testnet)","network":"hedera:testnet","pay":"x402"}`;
  - `agent-endpoint[mcp]`: `{API_URL}/mcp`;
  - our own keys, named consistently, e.g.:
    - `agent-endpoint[http]` or `url` = `{API_URL}/v1/check`;
    - `com.sentinel.price` = `0.01 USDC (0.0.429274)`;
    - `com.sentinel.seller` = `0.0.11735699`;
    - `com.sentinel.hcs-topic` = `0.0.11749094`;
    - `com.sentinel.network` = `hedera:testnet`.

  Choose final key names that fit the docs' conventions and list them.
- **Treat every text record as untrusted:**
  - parse only the expected fields;
  - validate URLs (https only, with no credentials) and Hedera IDs (`^0\.0\.\d+$`);
  - cap lengths;
  - never pass free text into prompts or signing.

## Tasks
1. **Reader:** replace the stub body of `resolveSentinel(name)` in `apps/web/src/lib/ens.ts`.
   - Keep its signature and the `source` field: `'ens'` when the name resolved, `'stub'` when there
     is no name or no RPC.
   - Use viem with `sepolia` and `NEXT_PUBLIC_SEPOLIA_RPC_URL`, falling back to a public Sepolia RPC.
   - Read the records listed above, validate each one, and return a clear error state per
     field.
   - Discover then uses the resolved `endpoint` for "Try a check" and shows the MCP URL. Show
     "resolved from ENS on Sepolia" with a link to the name on the Sepolia ENS app.
   - Add unit tests for the validation (bad URL, `javascript:`, http, oversize values, a bad
     Hedera ID, JSON in `agent-context` with extra fields ignored).
2. **Setup script:** `apps/api/scripts/ens-setup.ts` (or `scripts/ens/` at the root if ENSjs
   dependencies are cleaner there).
   - Inputs, from root `.env`: `ENS_NAME`, `SEPOLIA_RPC_URL`, and `ENS_OWNER_KEY` (a Sepolia EOA
     key; never printed). `API_URL` comes from the `--api-url` flag.
   - **Dry run by default.** It:
     - checks name availability;
     - looks up the registration fee and accepted token, the owner's ETH, USDC and DAI balances,
       and the allowance;
     - prints exactly which transactions it would send (approve, register, setText ×N) and their
       estimated gas.
   - With `--yes`, it sends them in order, waits for each receipt, prints the Sepolia Etherscan
     links, then re-reads every record through the Universal Resolver and verifies it.
   - `--records-only` updates the text records of a name we already own (after a redeploy).
3. Add the new env names to `.env.example`, with comments: `ENS_OWNER_KEY` (Sepolia only, test
   funds), `NEXT_PUBLIC_SEPOLIA_RPC_URL`.

## Acceptance
- From the root these exit 0: `pnpm lint`, `pnpm typecheck`, `pnpm test`,
  `pnpm --filter @sentinel/web build`.
- The reader smoke test against `ur.integration-tests.eth`, or any known Sepolia name with text
  records, works from a Node script. Show its output.
- The setup script's dry run runs without `ENS_OWNER_KEY`: it prints what's missing and exits
  non-zero, with no stack trace. Show its output.

## Do not
- Do not register, approve, set records or send any transaction.
- Do not read or create real `.env` files.
- Do not touch `apps/api/src`, `apps/api/scripts/demo-*`, `docs/`, `PLAN.md` or `prompts/`.
- Do not commit. Leave no processes running.

## Report
- The Sepolia addresses and registration flow from the docs, with links.
- The chosen record keys.
- The files changed, the checks, and both outputs.
- Exactly what Nazeeh must provide: an owner key with Sepolia ETH, how much fee token and which
  one, and the RPC.
