import {
  createPublicClient,
  http,
  parseAbiItem,
  parseUnits,
  type Address,
  type PublicClient,
} from 'viem';
import type { AppConfig } from '../config';
import { ZERO_ADDRESS } from '../config';
import { aevumTestnet } from './chain';
import {
  ERC20_ABI,
  REGISTRY_ABI,
  REGISTRY_V3_ABI,
  VAULT_ABI,
  VAULT_V2_ABI,
  VAULT_V3_ABI,
} from './abi';
import {
  MOCK_PAYMENTS,
  MOCK_REGISTERED_PAYEES,
  MOCK_SESSIONS,
  MOCK_V2_PAYMENTS,
  MOCK_V2_SESSIONS,
  MOCK_VAULT_BALANCE,
  MOCK_WALLET_BALANCE,
} from './mock';
import type { Payment, RegisteredPayee, Session } from './types';

/**
 * DATA LAYER — the single seam between the UI and the chain.
 *
 *   VaultDataProvider  — interface every screen reads through.
 *   LiveProvider       — real viem reads against AgentPayVault + tUSD8.
 *   MockProvider       — realistic demo data, zero RPC calls.
 *
 * createProvider(config) picks the implementation from config.mode, so
 * switching mock -> live is a config change (deployments.json / env),
 * not a rewrite. Writes (deposit/withdraw/createSession/revoke) go
 * through wagmi's useWriteContract in the components, using the same
 * VAULT_ABI — they are disabled while in mock mode.
 *
 * AEVUM QUIRKS (verified against the official starter kit docs):
 *   - RPC is HTTPS-only, no WebSocket: all reads poll over HTTP (viem's
 *     default for http() transports). No watchContractEvent anywhere.
 *   - eth_getLogs is limited to 1,000 blocks per query: every event scan
 *     is chunked into <=1,000-block windows — same pattern as the kit's
 *     getLogsChunked. Chunks run 8-at-a-time to stay fast. Scans cover
 *     only the recorded window per version (deploy block to the last
 *     known event block, see LAST_KNOWN_EVENT_BLOCK_*) plus the recent
 *     10,000-block tail, so lists load in seconds instead of minutes.
 *     Partial results stream to the UI as each chunk lands.
 *   - Transactions must be LEGACY (type 0): every writeContract call in
 *     the components sets `type: 'legacy'`.
 *
 * ABI verified field-for-field against contracts/src/AgentPayVault.sol
 * (20 Nov 2026). Vault balance is a single `balances(owner)` read (the
 * mapping is public). Sessions are discovered via SessionCreated events
 * filtered by owner, then enriched with getSession +
 * remainingDailyAllowance per id.
 */

export interface VaultDataProvider {
  readonly mode: 'live' | 'mock';
  getVaultBalance(owner: Address): Promise<bigint>;
  getWalletTusd8Balance(owner: Address): Promise<bigint>;
  getAllowance(owner: Address): Promise<bigint>;
  listSessions(owner: Address, onProgress?: ProgressCallback<Session>): Promise<Session[]>;
  listPayments(owner: Address, onProgress?: ProgressCallback<Payment>): Promise<Payment[]>;
  // --- v2: Confirmation of Payee (PayeeRegistry + AgentPayVaultV2) ---
  /** Registered name for (owner, payee); '' when unregistered or v2 is unconfigured. */
  getPayeeName(owner: Address, payee: Address): Promise<string>;
  /** Payees registered in the owner's registry namespace (live: event scan + nameOf). */
  listRegisteredPayees(owner: Address, onProgress?: ProgressCallback<RegisteredPayee>): Promise<RegisteredPayee[]>;
  /** Sessions on the v2 vault, with per-payee cap + spend per payee. */
  listV2Sessions(owner: Address, onProgress?: ProgressCallback<Session>): Promise<Session[]>;
  /** Payments on the v2 vault, enriched with the registered payee name. */
  listV2Payments(owner: Address, onProgress?: ProgressCallback<Payment>): Promise<Payment[]>;
  // --- v3: case-insensitive CoP (PayeeRegistryV3 + AgentPayVaultV3) ---
  /** Registered name for (owner, payee) in the V3 registry; '' when unregistered or v3 unconfigured. */
  getPayeeNameV3(owner: Address, payee: Address): Promise<string>;
  /**
   * Reverse lookup: payee registered under `name` (case-insensitive) in
   * the owner's V3 namespace; zero address when no payee has that name.
   */
  addressOfV3(owner: Address, name: string): Promise<Address>;
  /** Payees registered in the owner's V3 registry namespace. */
  listRegisteredPayeesV3(owner: Address, onProgress?: ProgressCallback<RegisteredPayee>): Promise<RegisteredPayee[]>;
  /** Sessions on the v3 vault, with per-payee cap + spend per payee. */
  listV3Sessions(owner: Address, onProgress?: ProgressCallback<Session>): Promise<Session[]>;
  /** Payments on the v3 vault, enriched with the registered payee name. */
  listV3Payments(owner: Address, onProgress?: ProgressCallback<Payment>): Promise<Payment[]>;
  /** End-state numbers for the recorded v3 run, read live right now. */
  getV3EndState(owner: Address, payee: Address): Promise<V3EndState>;
}

/**
 * Called with the accumulated (sorted) results each time a scan chunk
 * lands, so the UI can render partial data while the rest of the scan
 * finishes. The promise returned by the list method always resolves
 * with the complete list.
 */
export type ProgressCallback<T> = (partial: T[]) => void;

/** Live end-state of the recorded v3 run (demo owner + demo payee). */
export interface V3EndState {
  /** Sessions ever created on the v3 vault (3 = sessions 0–2; the fail-fast revert created none). */
  nextSessionId: bigint;
  /** Demo owner's remaining balance inside the v3 vault (0 = fully withdrawn). */
  ownerVaultBalance: bigint;
  /** tUSD8 the v3 vault contract itself holds (0 = fully withdrawn). */
  vaultTokenBalance: bigint;
  /** Demo owner's tUSD8 wallet balance (4.55 after the run). */
  ownerWallet: bigint;
  /** Demo payee's tUSD8 wallet balance (0.45 after the run). */
  payeeWallet: bigint;
}

export function createProvider(config: AppConfig): VaultDataProvider {
  return config.mode === 'live' ? new LiveProvider(config) : new MockProvider();
}

// ---------------------------------------------------------------------------
// Mock
// ---------------------------------------------------------------------------

class MockProvider implements VaultDataProvider {
  readonly mode = 'mock' as const;

  async getVaultBalance(): Promise<bigint> {
    return MOCK_VAULT_BALANCE;
  }
  async getWalletTusd8Balance(): Promise<bigint> {
    return MOCK_WALLET_BALANCE;
  }
  async getAllowance(): Promise<bigint> {
    return 0n;
  }
  async listSessions(): Promise<Session[]> {
    return MOCK_SESSIONS;
  }
  async listPayments(): Promise<Payment[]> {
    return MOCK_PAYMENTS;
  }
  async getPayeeName(_owner: Address, payee: Address): Promise<string> {
    return MOCK_REGISTERED_PAYEES.find((p) => p.payee.toLowerCase() === payee.toLowerCase())?.name ?? '';
  }
  async listRegisteredPayees(): Promise<RegisteredPayee[]> {
    return MOCK_REGISTERED_PAYEES;
  }
  async listV2Sessions(): Promise<Session[]> {
    return MOCK_V2_SESSIONS;
  }
  async listV2Payments(): Promise<Payment[]> {
    return MOCK_V2_PAYMENTS;
  }
  async getPayeeNameV3(_owner: Address, payee: Address): Promise<string> {
    return this.getPayeeName(_owner, payee);
  }
  async addressOfV3(_owner: Address, name: string): Promise<Address> {
    // Case-insensitive reverse lookup over the mock registry.
    const hit = MOCK_REGISTERED_PAYEES.find(
      (p) => p.name.toLowerCase() === name.toLowerCase(),
    );
    return hit?.payee ?? ZERO_ADDRESS;
  }
  async listRegisteredPayeesV3(): Promise<RegisteredPayee[]> {
    return MOCK_REGISTERED_PAYEES;
  }
  async listV3Sessions(): Promise<Session[]> {
    return MOCK_V2_SESSIONS.map((s) => ({ ...s, version: 3 as const }));
  }
  async listV3Payments(): Promise<Payment[]> {
    return MOCK_V2_PAYMENTS.map((p) => ({ ...p, version: 3 as const }));
  }
  async getV3EndState(): Promise<V3EndState> {
    return {
      nextSessionId: 3n,
      ownerVaultBalance: 0n,
      vaultTokenBalance: 0n,
      ownerWallet: MOCK_WALLET_BALANCE,
      payeeWallet: parseUnits('0.45', 6),
    };
  }
}

// ---------------------------------------------------------------------------
// Live (viem reads against the frozen AgentPayVault interface)
// ---------------------------------------------------------------------------

/** Aevum rejects eth_getLogs over more than 1,000 blocks. */
const LOG_CHUNK_BLOCKS = 1000n;
/** How many chunk queries to run in parallel. */
const LOG_CHUNK_CONCURRENCY = 8;
/** Fallback scan window when no deploy block is known (10 chunks). */
const FALLBACK_LOOKBACK_BLOCKS = 10_000n;

/**
 * Last block holding a recorded log on each version's contracts.
 * Verified on-chain 6 Dec 2026 via the explorer log API: no logs exist
 * after these blocks on any of the five contracts (v1 vault, v2
 * registry + vault, v3 registry + vault). When a new on-chain run
 * happens, update these to the new last log block and redeploy — the
 * dashboard only scans the recorded window plus the recent tail below,
 * so a stale constant would hide the new events.
 */
const LAST_KNOWN_EVENT_BLOCK_V1 = 3_655_350n;
const LAST_KNOWN_EVENT_BLOCK_V2 = 3_730_587n;
const LAST_KNOWN_EVENT_BLOCK_V3 = 3_741_211n;
/** Slack past the last recorded event, in blocks (~100 seconds). */
const KNOWN_EVENT_MARGIN_BLOCKS = 100n;

/**
 * Block windows to scan for one version's events: the recorded window
 * [deployBlock, lastKnown + margin] plus the recent tail (the last
 * FALLBACK_LOOKBACK_BLOCKS blocks) so events from a new run still show
 * up before the constants above are updated. The two windows are
 * merged into one when they touch, so no block is scanned twice and
 * none is skipped. Without a known deploy block the scan is just the
 * recent tail, as before.
 *
 * Why this matters: the chain grows ~1 block/second, so scanning from
 * a Nov 2026 deploy block to today means ~1.3M blocks / ~1,300
 * chunked RPC calls per scan — the 2–4 minute "Loading…" the dashboard
 * used to show. The recorded windows are 1–7k blocks instead.
 */
function scanWindows(
  deployBlock: bigint | undefined,
  lastKnownBlock: bigint,
  latest: bigint,
): Array<[bigint, bigint]> {
  const tailFrom =
    latest > FALLBACK_LOOKBACK_BLOCKS ? latest - FALLBACK_LOOKBACK_BLOCKS : 0n;
  if (deployBlock === undefined) return [[tailFrom, latest]];
  const histTo =
    lastKnownBlock + KNOWN_EVENT_MARGIN_BLOCKS > latest
      ? latest
      : lastKnownBlock + KNOWN_EVENT_MARGIN_BLOCKS;
  if (deployBlock > histTo) return [[tailFrom, latest]];
  if (tailFrom <= histTo + 1n) return [[deployBlock, latest]];
  return [
    [deployBlock, histTo],
    [tailFrom, latest],
  ];
}

/**
 * Run `fetchRange` over [fromBlock, toBlock] in <=1,000-block windows,
 * `LOG_CHUNK_CONCURRENCY` windows at a time, and flatten the results.
 * Same idea as the starter kit's getLogsChunked (MIT, PQA Labs) —
 * reimplemented here for this app's viem client.
 *
 * `onBatch` is called with each batch of windows' results as soon as
 * that batch lands (and awaited before the next batch starts), so
 * callers can render partial results while the rest of the scan
 * finishes instead of waiting for every chunk.
 */
async function chunked<T>(
  fromBlock: bigint,
  toBlock: bigint,
  fetchRange: (from: bigint, to: bigint) => Promise<T[]>,
  onBatch?: (items: T[]) => void | Promise<void>,
): Promise<T[]> {
  const ranges: Array<[bigint, bigint]> = [];
  for (let from = fromBlock; from <= toBlock; from += LOG_CHUNK_BLOCKS) {
    const to = from + LOG_CHUNK_BLOCKS - 1n > toBlock ? toBlock : from + LOG_CHUNK_BLOCKS - 1n;
    ranges.push([from, to]);
  }
  const out: T[] = [];
  for (let i = 0; i < ranges.length; i += LOG_CHUNK_CONCURRENCY) {
    const batch = await Promise.all(
      ranges.slice(i, i + LOG_CHUNK_CONCURRENCY).map(([f, t]) => fetchRange(f, t)),
    );
    const items = batch.flat();
    out.push(...items);
    if (onBatch) await onBatch(items);
  }
  return out;
}

/**
 * Run `fetchRange` over every window in `windows` (windows run in
 * parallel) and return the merged results. Logs are deduplicated by
 * `keyOf`, so a log sitting exactly on a window edge is never counted
 * twice. Each chunk batch is forwarded to `onBatch` (deduplicated) as
 * soon as it lands.
 */
async function scanWindowsChunked<T>(
  windows: Array<[bigint, bigint]>,
  fetchRange: (from: bigint, to: bigint) => Promise<T[]>,
  keyOf: (item: T) => string,
  onBatch?: (items: T[]) => void | Promise<void>,
): Promise<T[]> {
  const seen = new Set<string>();
  const dedupe = (items: T[]): T[] => {
    const fresh: T[] = [];
    for (const item of items) {
      const k = keyOf(item);
      if (!seen.has(k)) {
        seen.add(k);
        fresh.push(item);
      }
    }
    return fresh;
  };
  const results = await Promise.all(
    windows.map(([f, t]) =>
      chunked(f, t, fetchRange, async (items) => {
        const fresh = dedupe(items);
        if (onBatch && fresh.length > 0) await onBatch(fresh);
      }),
    ),
  );
  return results.flat();
}

class LiveProvider implements VaultDataProvider {
  readonly mode = 'live' as const;
  private client: PublicClient;
  private cfg: AppConfig;

  constructor(cfg: AppConfig) {
    this.cfg = cfg;
    this.client = createPublicClient({
      chain: aevumTestnet,
      transport: http(cfg.rpcUrl),
    });
  }

  async getVaultBalance(owner: Address): Promise<bigint> {
    // `balances` is a public mapping on the vault: one exact read.
    return this.client.readContract({
      address: this.cfg.vaultAddress,
      abi: VAULT_ABI,
      functionName: 'balances',
      args: [owner],
    });
  }

  async getWalletTusd8Balance(owner: Address): Promise<bigint> {
    return this.client.readContract({
      address: this.cfg.tusd8Address,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [owner],
    });
  }

  async getAllowance(owner: Address): Promise<bigint> {
    return this.client.readContract({
      address: this.cfg.tusd8Address,
      abi: ERC20_ABI,
      functionName: 'allowance',
      args: [owner, this.cfg.vaultAddress],
    });
  }

  async listSessions(owner: Address, onProgress?: ProgressCallback<Session>): Promise<Session[]> {
    const latest = await this.client.getBlockNumber();
    const windows = scanWindows(
      this.cfg.deploymentBlock,
      LAST_KNOWN_EVENT_BLOCK_V1,
      latest,
    );
    const sessions: Session[] = [];
    const seenIds = new Set<string>();
    const emit = () => {
      sessions.sort((a, b) => (a.id > b.id ? -1 : 1));
      onProgress?.([...sessions]);
    };
    await scanWindowsChunked(
      windows,
      (f, t) =>
        this.client.getLogs({
          address: this.cfg.vaultAddress,
          event: parseAbiItem(
            'event SessionCreated(uint256 indexed sessionId, address indexed owner, address indexed sessionKey, uint256 perTxLimit, uint256 dailyLimit, uint64 expiry)',
          ),
          args: { owner },
          fromBlock: f,
          toBlock: t,
        }),
      (l) => `${l.transactionHash}:${l.logIndex}`,
      async (batch) => {
        const fresh = await Promise.all(
          batch.map(async (log) => {
            const id = log.args.sessionId ?? 0n;
            const [s, remaining] = await Promise.all([
              this.client.readContract({
                address: this.cfg.vaultAddress,
                abi: VAULT_ABI,
                functionName: 'getSession',
                args: [id],
              }),
              this.client.readContract({
                address: this.cfg.vaultAddress,
                abi: VAULT_ABI,
                functionName: 'remainingDailyAllowance',
                args: [id],
              }),
            ]);
            return {
              id,
              owner: s.owner,
              sessionKey: s.sessionKey,
              payees: [...s.payees],
              perTxLimit: s.perTxLimit,
              dailyLimit: s.dailyLimit,
              expiry: Number(s.expiry),
              revoked: s.revoked,
              remainingDaily: remaining,
              version: 1,
            } satisfies Session;
          }),
        );
        for (const s of fresh) {
          if (!seenIds.has(s.id.toString())) {
            seenIds.add(s.id.toString());
            sessions.push(s);
          }
        }
        emit();
      },
    );
    // Newest first.
    return sessions.sort((a, b) => (a.id > b.id ? -1 : 1));
  }

  async listPayments(owner: Address, onProgress?: ProgressCallback<Payment>): Promise<Payment[]> {
    // Discover the owner's session ids first, then filter PaymentExecuted
    // by those ids (avoids showing other users' payments).
    const sessions = await this.listSessions(owner);
    if (sessions.length === 0) return [];
    const ids = sessions.map((s) => s.id);
    const latest = await this.client.getBlockNumber();
    const windows = scanWindows(
      this.cfg.deploymentBlock,
      LAST_KNOWN_EVENT_BLOCK_V1,
      latest,
    );
    const payments: Payment[] = [];
    const seenTx = new Set<string>();
    const emit = () => {
      payments.sort((a, b) => b.timestamp - a.timestamp);
      onProgress?.([...payments]);
    };
    await scanWindowsChunked(
      windows,
      (f, t) =>
        this.client.getLogs({
          address: this.cfg.vaultAddress,
          event: parseAbiItem(
            'event PaymentExecuted(uint256 indexed sessionId, address indexed payee, uint256 amount, uint256 timestamp)',
          ),
          args: { sessionId: ids },
          fromBlock: f,
          toBlock: t,
        }),
      (l) => `${l.transactionHash}:${l.logIndex}`,
      async (batch) => {
        for (const l of batch) {
          const p = {
            sessionId: l.args.sessionId ?? 0n,
            payee: (l.args.payee ?? '0x0000000000000000000000000000000000000000') as Address,
            amount: l.args.amount ?? 0n,
            timestamp: Number(l.args.timestamp ?? 0n),
            txHash: l.transactionHash,
            version: 1 as const,
          } satisfies Payment;
          if (!seenTx.has(p.txHash)) {
            seenTx.add(p.txHash);
            payments.push(p);
          }
        }
        emit();
      },
    );
    return payments.sort((a, b) => b.timestamp - a.timestamp);
  }

  // --- v2/v3: Confirmation of Payee (shared helpers) ------------------------
  // v2 and v3 share the same read shapes: the v3 vault's external
  // interface is identical to v2's (see abi.ts) and the v3 registry
  // keeps every v2 function. The helpers below take the addresses as
  // parameters; the v2/v3 methods are thin wrappers over them.

  private get v2Configured(): boolean {
    return this.cfg.vaultV2Address !== ZERO_ADDRESS;
  }

  private get registryConfigured(): boolean {
    return this.cfg.registryAddress !== ZERO_ADDRESS;
  }

  private get v3Configured(): boolean {
    return this.cfg.vaultV3Address !== ZERO_ADDRESS;
  }

  private get registryV3Configured(): boolean {
    return this.cfg.registryV3Address !== ZERO_ADDRESS;
  }

  /** nameOf on any registry (v2 or v3 — same function). '' on any failure. */
  private async getRegistryName(
    registry: Address,
    owner: Address,
    payee: Address,
  ): Promise<string> {
    try {
      return await this.client.readContract({
        address: registry,
        abi: REGISTRY_ABI,
        functionName: 'nameOf',
        args: [owner, payee],
      });
    } catch {
      return '';
    }
  }

  async getPayeeName(owner: Address, payee: Address): Promise<string> {
    if (!this.registryConfigured) return '';
    return this.getRegistryName(this.cfg.registryAddress, owner, payee);
  }

  async getPayeeNameV3(owner: Address, payee: Address): Promise<string> {
    if (!this.registryV3Configured) return '';
    return this.getRegistryName(this.cfg.registryV3Address, owner, payee);
  }

  async addressOfV3(owner: Address, name: string): Promise<Address> {
    if (!this.registryV3Configured) return ZERO_ADDRESS;
    try {
      return await this.client.readContract({
        address: this.cfg.registryV3Address,
        abi: REGISTRY_V3_ABI,
        functionName: 'addressOf',
        args: [owner, name],
      });
    } catch {
      return ZERO_ADDRESS;
    }
  }

  /**
   * Rebuild an owner's registry namespace from PayeeRegistered /
   * PayeeUpdated / PayeeRemoved events (chronological, chunked
   * <=1,000 blocks), then confirm each surviving name with a live
   * nameOf call. Same event shapes on the v2 and v3 registries.
   */
  private async listRegistryPayees(
    registry: Address,
    fromBlock: bigint | undefined,
    lastKnownBlock: bigint,
    owner: Address,
    onProgress?: ProgressCallback<RegisteredPayee>,
  ): Promise<RegisteredPayee[]> {
    const latest = await this.client.getBlockNumber();
    const windows = scanWindows(fromBlock, lastKnownBlock, latest);

    // Registry events are per-owner (owner is indexed). Rebuild the
    // namespace in chronological order: register/update set the name,
    // remove deletes it. Sort by (blockNumber, logIndex) across event
    // types — the three scans return independent lists.
    type RegLog = {
      payee: Address;
      name: string | null; // null = removed
      txHash: `0x${string}`;
      blockNumber: bigint;
      logIndex: number;
    };
    const allLogs: RegLog[] = [];
    const rebuildAndConfirm = async (): Promise<RegisteredPayee[]> => {
      const sorted = [...allLogs].sort((a, b) =>
        a.blockNumber === b.blockNumber
          ? a.logIndex - b.logIndex
          : a.blockNumber < b.blockNumber
            ? -1
            : 1,
      );
      const names = new Map<string, { payee: Address; txHash: `0x${string}` }>();
      for (const l of sorted) {
        const key = l.payee.toLowerCase();
        if (l.name === null) names.delete(key);
        else names.set(key, { payee: l.payee, txHash: l.txHash });
      }

      // nameOf is the source of truth — confirm each surviving entry live
      // (drops anything removed after the scan window, and proves the
      // registry still holds the name right now).
      const entries: Array<RegisteredPayee | null> = await Promise.all(
        [...names.values()].map(async (v) => {
          const liveName = await this.getRegistryName(registry, owner, v.payee);
          if (!liveName) return null;
          return { payee: v.payee, name: liveName, txHash: v.txHash } satisfies RegisteredPayee;
        }),
      );
      return entries.filter((e): e is RegisteredPayee => e !== null);
    };
    await scanWindowsChunked(
      windows,
      async (f, t) => {
        const [registered, updated, removed] = await Promise.all([
          this.client.getLogs({
            address: registry,
            event: parseAbiItem(
              'event PayeeRegistered(address indexed owner, address indexed payee, string name)',
            ),
            args: { owner },
            fromBlock: f,
            toBlock: t,
          }),
          this.client.getLogs({
            address: registry,
            event: parseAbiItem(
              'event PayeeUpdated(address indexed owner, address indexed payee, string oldName, string newName)',
            ),
            args: { owner },
            fromBlock: f,
            toBlock: t,
          }),
          this.client.getLogs({
            address: registry,
            event: parseAbiItem(
              'event PayeeRemoved(address indexed owner, address indexed payee, string oldName)',
            ),
            args: { owner },
            fromBlock: f,
            toBlock: t,
          }),
        ]);
        const out: RegLog[] = [];
        for (const l of registered) {
          if (l.args.payee && l.args.name !== undefined) {
            out.push({
              payee: l.args.payee,
              name: l.args.name,
              txHash: l.transactionHash,
              blockNumber: l.blockNumber,
              logIndex: l.logIndex,
            });
          }
        }
        for (const l of updated) {
          if (l.args.payee && l.args.newName !== undefined) {
            out.push({
              payee: l.args.payee,
              name: l.args.newName,
              txHash: l.transactionHash,
              blockNumber: l.blockNumber,
              logIndex: l.logIndex,
            });
          }
        }
        for (const l of removed) {
          if (l.args.payee) {
            out.push({
              payee: l.args.payee,
              name: null,
              txHash: l.transactionHash,
              blockNumber: l.blockNumber,
              logIndex: l.logIndex,
            });
          }
        }
        return out;
      },
      (l) => `${l.txHash}:${l.logIndex}`,
      async (batch) => {
        allLogs.push(...batch);
        onProgress?.(await rebuildAndConfirm());
      },
    );
    return rebuildAndConfirm();
  }

  async listRegisteredPayees(owner: Address, onProgress?: ProgressCallback<RegisteredPayee>): Promise<RegisteredPayee[]> {
    if (!this.registryConfigured) return [];
    return this.listRegistryPayees(
      this.cfg.registryAddress,
      this.cfg.v2DeploymentBlock,
      LAST_KNOWN_EVENT_BLOCK_V2,
      owner,
      onProgress,
    );
  }

  async listRegisteredPayeesV3(owner: Address, onProgress?: ProgressCallback<RegisteredPayee>): Promise<RegisteredPayee[]> {
    if (!this.registryV3Configured) return [];
    return this.listRegistryPayees(
      this.cfg.registryV3Address,
      this.cfg.v3DeploymentBlock,
      LAST_KNOWN_EVENT_BLOCK_V3,
      owner,
      onProgress,
    );
  }

  /**
   * Sessions on a CoP vault (v2 or v3 — same Session struct, same
   * SessionCreated event), with per-payee cap + spend per payee.
   */
  private async listCoPVaultSessions(
    vault: Address,
    registry: Address,
    fromBlock: bigint | undefined,
    lastKnownBlock: bigint,
    owner: Address,
    version: 2 | 3,
    onProgress?: ProgressCallback<Session>,
  ): Promise<Session[]> {
    const latest = await this.client.getBlockNumber();
    const windows = scanWindows(fromBlock, lastKnownBlock, latest);
    const sessions: Session[] = [];
    const seenIds = new Set<string>();
    const emit = () => {
      sessions.sort((a, b) => (a.id > b.id ? -1 : 1));
      onProgress?.([...sessions]);
    };
    await scanWindowsChunked(
      windows,
      (f, t) =>
        this.client.getLogs({
          address: vault,
          event: parseAbiItem(
            'event SessionCreated(uint256 indexed sessionId, address indexed owner, address indexed sessionKey, uint256 perTxLimit, uint256 dailyLimit, uint256 perPayeeCap, uint64 expiry)',
          ),
          args: { owner },
          fromBlock: f,
          toBlock: t,
        }),
      (l) => `${l.transactionHash}:${l.logIndex}`,
      async (batch) => {
        const fresh = await Promise.all(
          batch.map(async (log) => {
            const id = log.args.sessionId ?? 0n;
            const [s, remaining] = await Promise.all([
              this.client.readContract({
                address: vault,
                abi: VAULT_V2_ABI,
                functionName: 'getSession',
                args: [id],
              }),
              this.client.readContract({
                address: vault,
                abi: VAULT_V2_ABI,
                functionName: 'remainingDailyAllowance',
                args: [id],
              }),
            ]);
            const payeeSpend = await Promise.all(
              [...s.payees].map(async (payee) => {
                const [spent, payeeRemaining, name] = await Promise.all([
                  this.client.readContract({
                    address: vault,
                    abi: VAULT_V2_ABI,
                    functionName: 'spentPerPayee',
                    args: [id, payee],
                  }),
                  this.client.readContract({
                    address: vault,
                    abi: VAULT_V2_ABI,
                    functionName: 'remainingPayeeAllowance',
                    args: [id, payee],
                  }),
                  this.getRegistryName(registry, owner, payee),
                ]);
                return {
                  payee,
                  name: name || undefined,
                  spent,
                  cap: s.perPayeeCap,
                  remaining: payeeRemaining,
                };
              }),
            );
            return {
              id,
              owner: s.owner,
              sessionKey: s.sessionKey,
              payees: [...s.payees],
              perTxLimit: s.perTxLimit,
              dailyLimit: s.dailyLimit,
              perPayeeCap: s.perPayeeCap,
              expiry: Number(s.expiry),
              revoked: s.revoked,
              remainingDaily: remaining,
              version,
              payeeSpend,
            } satisfies Session;
          }),
        );
        for (const s of fresh) {
          if (!seenIds.has(s.id.toString())) {
            seenIds.add(s.id.toString());
            sessions.push(s);
          }
        }
        emit();
      },
    );
    return sessions.sort((a, b) => (a.id > b.id ? -1 : 1));
  }

  async listV2Sessions(owner: Address, onProgress?: ProgressCallback<Session>): Promise<Session[]> {
    if (!this.v2Configured) return [];
    return this.listCoPVaultSessions(
      this.cfg.vaultV2Address,
      this.cfg.registryAddress,
      this.cfg.v2DeploymentBlock,
      LAST_KNOWN_EVENT_BLOCK_V2,
      owner,
      2,
      onProgress,
    );
  }

  async listV3Sessions(owner: Address, onProgress?: ProgressCallback<Session>): Promise<Session[]> {
    if (!this.v3Configured) return [];
    return this.listCoPVaultSessions(
      this.cfg.vaultV3Address,
      this.cfg.registryV3Address,
      this.cfg.v3DeploymentBlock,
      LAST_KNOWN_EVENT_BLOCK_V3,
      owner,
      3,
      onProgress,
    );
  }

  /**
   * Payments on a CoP vault (v2 or v3), enriched with the registered
   * payee name. Every payment that reached PaymentExecuted passed the
   * name check (the vault reverts before emitting otherwise).
   */
  private async listCoPVaultPayments(
    vault: Address,
    registry: Address,
    fromBlock: bigint | undefined,
    lastKnownBlock: bigint,
    owner: Address,
    version: 2 | 3,
    onProgress?: ProgressCallback<Payment>,
  ): Promise<Payment[]> {
    const sessions = await this.listCoPVaultSessions(vault, registry, fromBlock, lastKnownBlock, owner, version);
    if (sessions.length === 0) return [];
    const ids = sessions.map((s) => s.id);
    const latest = await this.client.getBlockNumber();
    const windows = scanWindows(fromBlock, lastKnownBlock, latest);
    const payments: Payment[] = [];
    const seenTx = new Set<string>();
    const emit = () => {
      payments.sort((a, b) => b.timestamp - a.timestamp);
      onProgress?.([...payments]);
    };
    await scanWindowsChunked(
      windows,
      (f, t) =>
        this.client.getLogs({
          address: vault,
          event: parseAbiItem(
            'event PaymentExecuted(uint256 indexed sessionId, address indexed payee, uint256 amount, uint256 timestamp)',
          ),
          args: { sessionId: ids },
          fromBlock: f,
          toBlock: t,
        }),
      (l) => `${l.transactionHash}:${l.logIndex}`,
      async (batch) => {
        const fresh = await Promise.all(
          batch.map(async (l) => {
            const payee = (l.args.payee ??
              '0x0000000000000000000000000000000000000000') as Address;
            const name = await this.getRegistryName(registry, owner, payee);
            return {
              sessionId: l.args.sessionId ?? 0n,
              payee,
              amount: l.args.amount ?? 0n,
              timestamp: Number(l.args.timestamp ?? 0n),
              txHash: l.transactionHash,
              version,
              payeeName: name || undefined,
              nameVerified: true,
            } satisfies Payment;
          }),
        );
        for (const p of fresh) {
          if (!seenTx.has(p.txHash)) {
            seenTx.add(p.txHash);
            payments.push(p);
          }
        }
        emit();
      },
    );
    return payments.sort((a, b) => b.timestamp - a.timestamp);
  }

  async listV2Payments(owner: Address, onProgress?: ProgressCallback<Payment>): Promise<Payment[]> {
    if (!this.v2Configured) return [];
    return this.listCoPVaultPayments(
      this.cfg.vaultV2Address,
      this.cfg.registryAddress,
      this.cfg.v2DeploymentBlock,
      LAST_KNOWN_EVENT_BLOCK_V2,
      owner,
      2,
      onProgress,
    );
  }

  async listV3Payments(owner: Address, onProgress?: ProgressCallback<Payment>): Promise<Payment[]> {
    if (!this.v3Configured) return [];
    return this.listCoPVaultPayments(
      this.cfg.vaultV3Address,
      this.cfg.registryV3Address,
      this.cfg.v3DeploymentBlock,
      LAST_KNOWN_EVENT_BLOCK_V3,
      owner,
      3,
      onProgress,
    );
  }

  async getV3EndState(owner: Address, payee: Address): Promise<V3EndState> {
    if (!this.v3Configured) {
      return {
        nextSessionId: 0n,
        ownerVaultBalance: 0n,
        vaultTokenBalance: 0n,
        ownerWallet: 0n,
        payeeWallet: 0n,
      };
    }
    const [nextSessionId, ownerVaultBalance, vaultTokenBalance, ownerWallet, payeeWallet] =
      await Promise.all([
        this.client.readContract({
          address: this.cfg.vaultV3Address,
          abi: VAULT_V3_ABI,
          functionName: 'nextSessionId',
          args: [],
        }),
        this.client.readContract({
          address: this.cfg.vaultV3Address,
          abi: VAULT_V3_ABI,
          functionName: 'balances',
          args: [owner],
        }),
        this.client.readContract({
          address: this.cfg.tusd8Address,
          abi: ERC20_ABI,
          functionName: 'balanceOf',
          args: [this.cfg.vaultV3Address],
        }),
        this.client.readContract({
          address: this.cfg.tusd8Address,
          abi: ERC20_ABI,
          functionName: 'balanceOf',
          args: [owner],
        }),
        this.client.readContract({
          address: this.cfg.tusd8Address,
          abi: ERC20_ABI,
          functionName: 'balanceOf',
          args: [payee],
        }),
      ]);
    return { nextSessionId, ownerVaultBalance, vaultTokenBalance, ownerWallet, payeeWallet };
  }
}
