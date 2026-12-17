/**
 * Native Capacitor storage & OS share helpers plus shared encrypted envelope text parsing.
 */

import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import type {
  CloudFileStamp,
  CloudProviderMeta,
  CloudReadResult,
  EncryptedEnvelope,
} from '../types';
import { compareEnvelopes, envelopeFingerprint, isValidEncryptedEnvelope } from './crypto';

export const VAULT_FILENAME = 'vault.crypsy.json';
const NATIVE_VAULT_PATH = `Crypsy/${VAULT_FILENAME}`;

export function isNativeApp(): boolean {
  return Capacitor.isNativePlatform();
}

export function getNativePlatform(): string {
  return Capacitor.getPlatform();
}

export function getNativeProviderMeta(existing: CloudProviderMeta | null): CloudProviderMeta {
  const platform = getNativePlatform();
  return {
    providerId: 'custom',
    providerName: platform === 'ios' ? 'Files App' : 'Device Docs',
    folderName: 'Crypsy',
    parentFolderName: 'Documents',
    linkedAt: existing?.linkedAt ?? new Date().toISOString(),
    lastSyncedAt: existing?.lastSyncedAt ?? null,
  };
}

export function isFileNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; message?: string; code?: string };
  if (e.name === 'NotFoundError' || e.code === 'ENOENT') return true;
  if (typeof e.message === 'string' && /not exist|not found|no such file/i.test(e.message)) {
    return true;
  }
  return false;
}

export function isPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string };
  return e.name === 'NotAllowedError' || e.name === 'SecurityError';
}

export function pickBestNativeVaultCandidate(
  candidates: Array<{ envelope: EncryptedEnvelope; stamp: CloudFileStamp }>
): { envelope: EncryptedEnvelope; stamp: CloudFileStamp } | null {
  if (candidates.length === 0) return null;
  let best = candidates[0]!;
  for (let i = 1; i < candidates.length; i++) {
    const next = candidates[i]!;
    if (compareEnvelopes(next.envelope, best.envelope) > 0) {
      best = next;
    }
  }
  return best;
}

export function parseCloudEnvelopeText(
  text: string,
  meta: { lastModified: number; size: number }
): CloudReadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      status: 'corrupt',
      message: `${VAULT_FILENAME} is unreadable (invalid JSON) and was left untouched.`,
    };
  }
  if (!isValidEncryptedEnvelope(parsed)) {
    return {
      status: 'corrupt',
      message: `${VAULT_FILENAME} is malformed (invalid encrypted envelope) and was left untouched.`,
    };
  }
  const stamp: CloudFileStamp = {
    lastModified: meta.lastModified,
    size: meta.size,
    fingerprint: envelopeFingerprint(parsed),
  };
  return { status: 'ok', envelope: parsed, stamp };
}

export async function readNativeVault(): Promise<CloudReadResult> {
  const validCandidates: Array<{ envelope: EncryptedEnvelope; stamp: CloudFileStamp }> = [];
  let sawCorrupt: string | null = null;
  let sawError: string | null = null;

  // Inspect BOTH Directory.Documents and Directory.Data so a fallback write to Data
  // is never shadowed by an older stale vault remaining in Documents.
  for (const directory of [Directory.Documents, Directory.Data]) {
    try {
      const res = await Filesystem.readFile({
        path: NATIVE_VAULT_PATH,
        directory,
        encoding: Encoding.UTF8,
      });
      if (typeof res.data !== 'string' || !res.data.trim()) {
        sawCorrupt = sawCorrupt ?? `${VAULT_FILENAME} is empty or unreadable.`;
        continue;
      }
      let mtime = Date.now();
      try {
        const stat = await Filesystem.stat({ path: NATIVE_VAULT_PATH, directory });
        if (typeof stat.mtime === 'number' && Number.isFinite(stat.mtime)) {
          mtime = stat.mtime;
        }
      } catch {
        // stat optional on some devices
      }
      const parsedRes = parseCloudEnvelopeText(res.data, {
        lastModified: mtime,
        size: res.data.length,
      });
      if (parsedRes.status === 'corrupt') {
        sawCorrupt = sawCorrupt ?? parsedRes.message;
        continue;
      }
      if (parsedRes.status === 'ok') {
        validCandidates.push({ envelope: parsedRes.envelope, stamp: parsedRes.stamp });
      }
    } catch (err) {
      if (!isFileNotFoundError(err)) {
        sawError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  const best = pickBestNativeVaultCandidate(validCandidates);
  if (best) {
    return { status: 'ok', envelope: best.envelope, stamp: best.stamp };
  }
  if (sawCorrupt) {
    return { status: 'corrupt', message: sawCorrupt };
  }
  if (sawError) {
    return { status: 'error', message: sawError };
  }
  return { status: 'not_found' };
}

export async function writeNativeVaultText(content: string): Promise<boolean> {
  for (const directory of [Directory.Documents, Directory.Data]) {
    try {
      await Filesystem.writeFile({
        path: NATIVE_VAULT_PATH,
        data: content,
        directory,
        encoding: Encoding.UTF8,
        recursive: true,
      });
      return true;
    } catch {
      // Fall through to app-private Directory.Data if shared Documents is restricted
    }
  }
  return false;
}

/**
 * Shares an encrypted vault envelope via the native iOS/Android OS share sheet
 * and cleans up the temporary exported cache file afterward.
 */
export async function shareVaultWithNativeSheet(
  envelope: EncryptedEnvelope,
  filename: string
): Promise<boolean> {
  if (!isNativeApp()) return false;
  const content = JSON.stringify(envelope, null, 2);
  await Filesystem.writeFile({
    path: filename,
    data: content,
    directory: Directory.Cache,
    encoding: Encoding.UTF8,
    recursive: true,
  });
  try {
    const { uri } = await Filesystem.getUri({
      path: filename,
      directory: Directory.Cache,
    });
    await Share.share({
      title: 'Crypsy Encrypted Vault',
      files: [uri],
    });
  } finally {
    await Filesystem.deleteFile({
      path: filename,
      directory: Directory.Cache,
    }).catch(() => {});
  }
  return true;
}
