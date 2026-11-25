import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { processAlive, processHost, processStartTime } from './process-identity.ts';

export interface OwnerRecord { pid: number; processStartTime: string; host: string; acquiredAt: string; purpose: string }
export interface StateLockHandle { lockPath: string; owner: OwnerRecord }
export class StateLockTimeoutError extends Error {
  constructor(statePath: string, timeoutMs: number) { super(`Timed out acquiring state lock for ${statePath} after ${timeoutMs}ms`); this.name = 'StateLockTimeoutError'; }
}

export function isOwnerReclaimable(owner: OwnerRecord | null, thisHost = processHost(), aliveFn = processAlive): boolean {
  return owner !== null && Number.isSafeInteger(owner.pid) && owner.pid > 0 && owner.processStartTime.length > 0 && owner.host === thisHost && !aliveFn(owner.pid, owner.processStartTime);
}

function readOwner(lockPath: string): OwnerRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(join(lockPath, 'owner.json'), 'utf8')) as Partial<OwnerRecord>;
    return Number.isSafeInteger(parsed.pid) && (parsed.pid ?? 0) > 0 && typeof parsed.processStartTime === 'string' && parsed.processStartTime.length > 0 && typeof parsed.host === 'string' && parsed.host.length > 0 && typeof parsed.acquiredAt === 'string' && typeof parsed.purpose === 'string' ? parsed as OwnerRecord : null;
  } catch { return null; }
}

function attemptClaim(lockPath: string, purpose: string): StateLockHandle | null {
  // Never rename onto an existing path: POSIX permits replacing an empty dir,
  // which would turn a legacy ownerless lock into an unsafe runtime reclaim.
  if (existsSync(lockPath)) return null;
  mkdirSync(dirname(lockPath), { recursive: true });
  const startTime = processStartTime(process.pid);
  if (!startTime) throw new Error(`Cannot establish process identity for state lock owner pid=${process.pid}`);
  const temp = mkdtempSync(`${lockPath}.tmp-${process.pid}-${randomUUID()}-`);
  const owner: OwnerRecord = { pid: process.pid, processStartTime: startTime, host: processHost(), acquiredAt: new Date().toISOString(), purpose };
  writeFileSync(join(temp, 'owner.json'), `${JSON.stringify(owner)}\n`, { mode: 0o600 });
  try { renameSync(temp, lockPath); return { lockPath, owner }; }
  catch (error) {
    rmSync(temp, { recursive: true, force: true });
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTEMPTY') return null;
    throw error;
  }
}

/**
 * HOK-3516: the only way a lock path stops existing. A direct recursive remove
 * is two filesystem steps, and a concurrent waiter's `mkdir .reclaim` between
 * them strands an ownerless directory that is never reclaimable at runtime.
 * Renaming the lock to a detached private sibling makes the lock path go from
 * owned to absent in one atomic step; anything a waiter put inside leaves with
 * it. A failed setup or rename must never fall back to removing the lock path.
 */
function removeLockDirectory(lockPath: string): boolean {
  // A fresh private parent guarantees the rename target never exists, so the
  // rename can never replace an existing path (POSIX permits replacing an
  // empty directory, which would silently discard another claimant's lock).
  const detachedParent = mkdtempSync(`${lockPath}.rm-`);
  try { renameSync(lockPath, join(detachedParent, 'lock')); }
  catch (error) {
    rmSync(detachedParent, { recursive: true, force: true });
    // Another remover may have detached this generation already. Do not
    // interpret that as removing whatever generation now occupies lockPath.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  // Mutual exclusion was released by the rename; cleanup is best effort.
  try { rmSync(detachedParent, { recursive: true, force: true }); } catch { /* detached */ }
  return true;
}

function inspectAndReclaim(lockPath: string): boolean {
  if (!existsSync(lockPath)) return false;
  const owner = readOwner(lockPath);
  if (!isOwnerReclaimable(owner)) return false;
  // Only one waiter may inspect and remove this generation of the lock. A
  // waiter that read the old owner before a new claimant arrived must not
  // remove that claimant's directory.
  const reclaimPath = join(lockPath, '.reclaim');
  try { mkdirSync(reclaimPath); } catch { return false; }
  const current = readOwner(lockPath);
  if (!current || JSON.stringify(current) !== JSON.stringify(owner) || !isOwnerReclaimable(current)) {
    // Clean only while the same generation still occupies the path. Once a
    // rename has been attempted, reclaimPath may name a different generation.
    const stillCurrent = readOwner(lockPath);
    if (stillCurrent && JSON.stringify(stillCurrent) === JSON.stringify(owner)) {
      rmSync(reclaimPath, { recursive: true, force: true });
    }
    return false;
  }
  return removeLockDirectory(lockPath);
}

function sleepSync(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function acquireStateLock(statePath: string, opts: { timeoutMs?: number; purpose?: string } = {}): Promise<StateLockHandle> {
  const timeoutMs = opts.timeoutMs ?? 5_000; const lockPath = `${statePath}.lock`; const started = Date.now(); let delay = 10;
  while (true) {
    const claimed = attemptClaim(lockPath, opts.purpose ?? 'state-mutation'); if (claimed) return claimed;
    const reclaimed = inspectAndReclaim(lockPath);
    if (reclaimed) continue;
    if (Date.now() - started >= timeoutMs) throw new StateLockTimeoutError(statePath, timeoutMs);
    await sleep(delay); delay = Math.min(Math.ceil(delay * 1.5), 100);
  }
}

export function acquireStateLockSync(statePath: string, opts: { timeoutMs?: number; purpose?: string } = {}): StateLockHandle {
  const timeoutMs = opts.timeoutMs ?? 5_000; const lockPath = `${statePath}.lock`; const started = Date.now(); let delay = 10;
  while (true) {
    const claimed = attemptClaim(lockPath, opts.purpose ?? 'state-mutation'); if (claimed) return claimed;
    const reclaimed = inspectAndReclaim(lockPath);
    if (reclaimed) continue;
    if (Date.now() - started >= timeoutMs) throw new StateLockTimeoutError(statePath, timeoutMs);
    sleepSync(delay); delay = Math.min(Math.ceil(delay * 1.5), 100);
  }
}

export function releaseStateLock(handle: StateLockHandle): void {
  const current = readOwner(handle.lockPath);
  if (current && current.pid === handle.owner.pid && current.processStartTime === handle.owner.processStartTime) removeLockDirectory(handle.lockPath);
}

/** Startup-only migration of pre-owner lock forms. Runtime acquisition never calls this. */
export function reclaimLegacyStateLock(lockPath: string): boolean {
  if (!existsSync(lockPath)) return false;
  const stat = lstatSync(lockPath);
  const legacy = stat.isFile() ? stat.size === 0 : stat.isDirectory() && !existsSync(join(lockPath, 'owner.json'));
  if (!legacy) return false;
  removeLockDirectory(lockPath);
  return true;
}
