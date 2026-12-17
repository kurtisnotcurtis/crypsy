/**
 * Crypsy — Cross-Tab Vault Coordination (Web Locks + BroadcastChannel + storage fallback)
 *
 * Serializes local cache and cloud folder writes across multiple open browser tabs
 * and notifies peer tabs whenever a vault write commits so tabs never silently
 * overwrite each other.
 */

import { createAsyncQueue } from '../utils';

export interface TabVaultUpdateNotice {
  fingerprint: string;
  revision: number;
  sourceTabId: string;
  at: number;
}

export interface VaultTabCoordinator {
  readonly tabId: string;
  withExclusiveLock: <T>(fn: () => Promise<T>) => Promise<T>;
  notifyVaultUpdated: (fingerprint: string, revision: number) => void;
  onRemoteTabUpdated: (cb: (notice: TabVaultUpdateNotice) => void) => () => void;
}

const LOCK_NAME = 'crypsy_vault_io_lock_v1';
const CHANNEL_NAME = 'crypsy_vault_tab_sync_v1';
const STORAGE_PING_KEY = 'crypsy_vault_tab_ping_v1';

function generateTabId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createNoopTabCoordinator(): VaultTabCoordinator {
  const runQueued = createAsyncQueue();
  const tabId = generateTabId();
  return {
    tabId,
    withExclusiveLock: <T>(fn: () => Promise<T>): Promise<T> => runQueued(fn),
    notifyVaultUpdated: () => {},
    onRemoteTabUpdated: () => () => {},
  };
}

export function createBrowserTabCoordinator(): VaultTabCoordinator {
  const tabId = generateTabId();
  const runLocally = createAsyncQueue();
  const listeners = new Set<(notice: TabVaultUpdateNotice) => void>();

  const recentNoticeKeys: string[] = [];
  const recentNoticeSet = new Set<string>();
  const dispatchRawNotice = (raw: unknown): void => {
    const data = raw as Partial<TabVaultUpdateNotice> | null;
    if (
      !data ||
      typeof data.fingerprint !== 'string' ||
      typeof data.sourceTabId !== 'string' ||
      data.sourceTabId === tabId
    ) {
      return;
    }
    const notice: TabVaultUpdateNotice = {
      fingerprint: data.fingerprint,
      revision: typeof data.revision === 'number' ? data.revision : 0,
      sourceTabId: data.sourceTabId,
      at: typeof data.at === 'number' ? data.at : Date.now(),
    };
    const key = `${notice.sourceTabId}|${notice.fingerprint}|${notice.revision}|${notice.at}`;
    if (recentNoticeSet.has(key)) return;
    recentNoticeSet.add(key);
    recentNoticeKeys.push(key);
    if (recentNoticeKeys.length > 16) {
      const oldest = recentNoticeKeys.shift();
      if (oldest !== undefined) recentNoticeSet.delete(oldest);
    }
    for (const cb of listeners) cb(notice);
  };

  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(CHANNEL_NAME);
      channel.onmessage = (event: MessageEvent) => {
        dispatchRawNotice(event.data);
      };
    } catch {
      channel = null;
    }
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', (e: StorageEvent) => {
      if (e.key !== STORAGE_PING_KEY || !e.newValue) return;
      try {
        dispatchRawNotice(JSON.parse(e.newValue));
      } catch {
        // ignore malformed storage event
      }
    });
  }

  const withExclusiveLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
      return navigator.locks.request(LOCK_NAME, { mode: 'exclusive' }, () => runLocally(fn));
    }
    return runLocally(fn);
  };

  const notifyVaultUpdated = (fingerprint: string, revision: number): void => {
    const notice: TabVaultUpdateNotice = {
      fingerprint,
      revision,
      sourceTabId: tabId,
      at: Date.now(),
    };
    let sentViaChannel = false;
    if (channel) {
      try {
        channel.postMessage(notice);
        sentViaChannel = true;
      } catch {
        // ignore closed channel
      }
    }
    if (!sentViaChannel) {
      try {
        localStorage.setItem(STORAGE_PING_KEY, JSON.stringify(notice));
      } catch {
        // ignore storage failure
      }
    }
  };

  const onRemoteTabUpdated = (cb: (notice: TabVaultUpdateNotice) => void): (() => void) => {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  };

  return {
    tabId,
    withExclusiveLock,
    notifyVaultUpdated,
    onRemoteTabUpdated,
  };
}
