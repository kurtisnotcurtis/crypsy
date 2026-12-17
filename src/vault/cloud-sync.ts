/**
 * Crypsy Cloud Folder Sync & Provisioning Coordinator
 *
 * Coordinates Browser File System Access API + IndexedDB handle persistence,
 * native Capacitor storage, optimistic concurrency checks, and background polling.
 */

import type {
  CloudConnectionStatus,
  CloudFileStamp,
  CloudProviderId,
  CloudProviderMeta,
  CloudReadResult,
  CloudWriteResult,
  EncryptedEnvelope,
  RestoreConnectionResult,
} from '../types';
import { idbDelete, idbGet, idbPut } from './cache';
import {
  PROVIDERS,
  detectOS,
  detectRunningCloudLocation,
  getProviderPathHint,
} from './cloud-providers';
import { envelopeFingerprint } from './crypto';
import {
  VAULT_FILENAME,
  getNativePlatform,
  getNativeProviderMeta,
  isFileNotFoundError,
  isNativeApp,
  isPermissionDeniedError,
  parseCloudEnvelopeText,
  pickBestNativeVaultCandidate,
  readNativeVault,
  shareVaultWithNativeSheet,
  writeNativeVaultText,
} from './native-storage';
import {
  PORTABLE_HTML_FILENAME,
  buildSelfContainedHtmlInBrowser,
  captureCleanPortableTemplate,
  writeCloudFolderAssets,
} from './portable-packager';

export {
  PORTABLE_HTML_FILENAME,
  PROVIDERS,
  VAULT_FILENAME,
  buildSelfContainedHtmlInBrowser,
  captureCleanPortableTemplate,
  detectOS,
  detectRunningCloudLocation,
  getNativePlatform,
  getProviderPathHint,
  isNativeApp,
  pickBestNativeVaultCandidate,
  shareVaultWithNativeSheet,
};

const IDB_NAME = 'crypsy_cloud_sync_db_v1';
const IDB_STORE = 'handles';
const HANDLE_KEY = 'active_cloud_dir_handle';
const META_STORAGE_KEY = 'crypsy_cloud_provider_meta_v1';

export type ExternalVaultUpdateCallback = (
  envelope: EncryptedEnvelope,
  stamp: CloudFileStamp
) => void;

let activeDirHandle: FileSystemDirectoryHandle | null = null;
let hasGrantedPermission = false;
let lastAcceptedFileStamp: CloudFileStamp | null = null;
let lastNotifiedFingerprint: string | null = null;
let lastPolledFileMeta: { lastModified: number; size: number } | null = null;
let pollInFlight = false;
let pollIntervalId: ReturnType<typeof setInterval> | null = null;
let onExternalVaultUpdateCallback: ExternalVaultUpdateCallback | null = null;

export function isFileSystemAccessSupported(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
}

export function getLastKnownFileModified(): number | null {
  return lastAcceptedFileStamp?.lastModified ?? null;
}

export function getLastAcceptedFileStamp(): CloudFileStamp | null {
  return lastAcceptedFileStamp;
}

export function markRemoteStampAccepted(stamp: CloudFileStamp | null): void {
  lastAcceptedFileStamp = stamp;
  lastNotifiedFingerprint = stamp?.fingerprint ?? null;
  lastPolledFileMeta = stamp ? { lastModified: stamp.lastModified, size: stamp.size } : null;
}

export function markRemoteFingerprintNotified(fingerprint: string | null): void {
  lastNotifiedFingerprint = fingerprint;
}

// IndexedDB helpers for persisting FileSystemDirectoryHandle across browser restarts
async function saveDirHandleToIDB(handle: FileSystemDirectoryHandle): Promise<void> {
  try {
    await idbPut(IDB_NAME, IDB_STORE, HANDLE_KEY, handle);
  } catch (e) {
    console.warn('Could not persist directory handle:', e);
  }
}

async function loadDirHandleFromIDB(): Promise<FileSystemDirectoryHandle | null> {
  try {
    return await idbGet<FileSystemDirectoryHandle>(IDB_NAME, IDB_STORE, HANDLE_KEY);
  } catch {
    return null;
  }
}

async function clearDirHandleFromIDB(): Promise<void> {
  try {
    await idbDelete(IDB_NAME, IDB_STORE, HANDLE_KEY);
  } catch {
    // ignore
  }
}

export function getSavedProviderMeta(): CloudProviderMeta | null {
  try {
    const raw = localStorage.getItem(META_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as CloudProviderMeta) : null;
  } catch {
    return null;
  }
}

function saveProviderMeta(meta: CloudProviderMeta): void {
  try {
    localStorage.setItem(META_STORAGE_KEY, JSON.stringify(meta));
  } catch {
    // ignore storage errors
  }
}

function clearProviderMeta(): void {
  try {
    localStorage.removeItem(META_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

async function verifyPermission(
  fileHandle: FileSystemHandle | null,
  readWrite = true
): Promise<boolean> {
  if (!fileHandle) return false;
  const opts: FileSystemHandlePermissionDescriptor = readWrite ? { mode: 'readwrite' } : {};
  try {
    return (await fileHandle.queryPermission(opts)) === 'granted';
  } catch {
    return false;
  }
}

async function requestPermission(
  fileHandle: FileSystemHandle | null,
  readWrite = true
): Promise<boolean> {
  if (!fileHandle) return false;
  const opts: FileSystemHandlePermissionDescriptor = readWrite ? { mode: 'readwrite' } : {};
  if ((await fileHandle.queryPermission(opts)) === 'granted') {
    return true;
  }
  return (await fileHandle.requestPermission(opts)) === 'granted';
}

/**
 * Prompts user to pick a cloud directory via native OS folder picker.
 * Optionally creates a `Crypsy` subfolder or uses the selected folder directly.
 */
export async function pickCloudFolder(
  providerId: CloudProviderId,
  createSubfolder = true
): Promise<CloudProviderMeta> {
  if (!isFileSystemAccessSupported()) {
    throw new Error(
      'Your browser does not support direct folder linking (File System Access API). Use Chrome, Edge, or Brave, or run the local Crypsy installer script.'
    );
  }

  const pickedHandle = await window.showDirectoryPicker({
    mode: 'readwrite',
  });

  let targetHandle = pickedHandle;
  if (createSubfolder && pickedHandle.name.toLowerCase() !== 'crypsy') {
    targetHandle = await pickedHandle.getDirectoryHandle('Crypsy', {
      create: true,
    });
  }

  activeDirHandle = targetHandle;
  hasGrantedPermission = true;
  lastAcceptedFileStamp = null;
  lastNotifiedFingerprint = null;
  lastPolledFileMeta = null;
  await saveDirHandleToIDB(targetHandle);

  const provider = PROVIDERS[providerId] ?? PROVIDERS.custom;
  const meta: CloudProviderMeta = {
    providerId: provider.id,
    providerName: provider.name,
    folderName: targetHandle.name,
    parentFolderName: pickedHandle.name,
    linkedAt: new Date().toISOString(),
    lastSyncedAt: null,
  };
  saveProviderMeta(meta);
  startSyncPolling();
  return meta;
}

/**
 * Restores a previously saved directory handle on startup.
 */
export async function restoreSavedConnection(): Promise<RestoreConnectionResult> {
  if (isNativeApp()) {
    const meta = getNativeProviderMeta(getSavedProviderMeta());
    saveProviderMeta(meta);
    hasGrantedPermission = true;
    startSyncPolling();
    return { status: 'connected', meta };
  }

  const meta = getSavedProviderMeta();
  const handle = await loadDirHandleFromIDB();
  if (!handle || !meta) {
    activeDirHandle = null;
    hasGrantedPermission = false;
    return { status: 'unlinked', meta: null };
  }

  activeDirHandle = handle;
  const hasPerm = await verifyPermission(handle, true);
  hasGrantedPermission = hasPerm;
  if (hasPerm) {
    startSyncPolling();
    return { status: 'connected', meta };
  }
  return { status: 'needs_permission', meta };
}

export async function reconnectSavedHandle(): Promise<boolean> {
  if (!activeDirHandle) {
    activeDirHandle = await loadDirHandleFromIDB();
  }
  if (!activeDirHandle) {
    hasGrantedPermission = false;
    return false;
  }
  const granted = await requestPermission(activeDirHandle, true);
  hasGrantedPermission = granted;
  if (granted) {
    startSyncPolling();
  }
  return granted;
}

export async function unlinkCloudFolder(): Promise<void> {
  stopSyncPolling();
  activeDirHandle = null;
  hasGrantedPermission = false;
  lastAcceptedFileStamp = null;
  lastNotifiedFingerprint = null;
  lastPolledFileMeta = null;
  await clearDirHandleFromIDB();
  clearProviderMeta();
}

async function parseCloudFileObject(file: File): Promise<CloudReadResult> {
  const text = await file.text();
  return parseCloudEnvelopeText(text, { lastModified: file.lastModified, size: file.size });
}

async function readCloudFileRaw(handle: FileSystemDirectoryHandle): Promise<CloudReadResult> {
  let fileHandle: FileSystemFileHandle;
  try {
    fileHandle = await handle.getFileHandle(VAULT_FILENAME, { create: false });
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return { status: 'not_found' };
    }
    if (isPermissionDeniedError(err)) {
      hasGrantedPermission = false;
      return { status: 'no_permission' };
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : `Could not open ${VAULT_FILENAME}.`,
    };
  }

  try {
    const file = await fileHandle.getFile();
    return await parseCloudFileObject(file);
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      hasGrantedPermission = false;
      return { status: 'no_permission' };
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : `Could not read ${VAULT_FILENAME}.`,
    };
  }
}

/**
 * Reads `vault.crypsy.json` from the active cloud directory.
 * Returns `not_found` ONLY when the file does not exist; parse/shape errors return `corrupt`.
 */
export async function readVaultFromCloudFolder(): Promise<CloudReadResult> {
  if (isNativeApp()) {
    return readNativeVault();
  }
  const dirHandle = activeDirHandle;
  if (!dirHandle) {
    return { status: 'unlinked' };
  }
  const hasPerm = await verifyPermission(dirHandle, false);
  if (!hasPerm) {
    hasGrantedPermission = false;
    return { status: 'no_permission' };
  }
  return readCloudFileRaw(dirHandle);
}

async function checkWritePrecondition(
  readExisting: () => Promise<CloudReadResult>,
  options: { expectedFingerprint?: string | null },
  corruptLocationLabel: string
): Promise<CloudWriteResult | null> {
  const existing = await readExisting();
  if (existing.status === 'no_permission') {
    return { status: 'no_permission' };
  }
  if (existing.status === 'corrupt') {
    return {
      status: 'error',
      message: `${VAULT_FILENAME} ${corruptLocationLabel} is unreadable; refusing to overwrite.`,
    };
  }
  if (existing.status === 'error') {
    return { status: 'error', message: existing.message };
  }
  if (existing.status === 'ok') {
    const expectedFp =
      options.expectedFingerprint !== undefined
        ? options.expectedFingerprint
        : lastAcceptedFileStamp?.fingerprint ?? null;
    if (expectedFp === null || existing.stamp.fingerprint !== expectedFp) {
      lastNotifiedFingerprint = existing.stamp.fingerprint;
      return {
        status: 'conflict',
        remoteEnvelope: existing.envelope,
        stamp: existing.stamp,
      };
    }
  }
  return null;
}

/**
 * Writes the encrypted AES-256-GCM envelope to `vault.crypsy.json` in the active cloud folder.
 * Refuses to overwrite if the file on disk changed since it was last read/written (unless `force: true`).
 */
export async function writeVaultToCloudFolder(
  envelope: EncryptedEnvelope,
  options: { force?: boolean; expectedFingerprint?: string | null } = {}
): Promise<CloudWriteResult> {
  const serialized = JSON.stringify(envelope, null, 2);

  if (isNativeApp()) {
    // Optimistic concurrency check on native storage too (e.g., iCloud/Files app external edits)
    if (!options.force) {
      const blocked = await checkWritePrecondition(readNativeVault, options, 'on device');
      if (blocked) return blocked;
    }

    const ok = await writeNativeVaultText(serialized);
    if (!ok) {
      return { status: 'error', message: 'Failed to write encrypted vault to device storage.' };
    }
    const stamp: CloudFileStamp = {
      lastModified: Date.now(),
      size: serialized.length,
      fingerprint: envelopeFingerprint(envelope),
    };
    markRemoteStampAccepted(stamp);
    const meta = getNativeProviderMeta(getSavedProviderMeta());
    meta.lastSyncedAt = new Date().toISOString();
    saveProviderMeta(meta);
    return { status: 'ok', stamp };
  }

  const dirHandle = activeDirHandle;
  if (!dirHandle) {
    return { status: 'unlinked' };
  }
  const hasPerm = await verifyPermission(dirHandle, true);
  if (!hasPerm) {
    hasGrantedPermission = false;
    return { status: 'no_permission' };
  }
  hasGrantedPermission = true;

  // Optimistic concurrency check: refuse to overwrite a modified or corrupt remote file
  if (!options.force) {
    const blocked = await checkWritePrecondition(
      () => readCloudFileRaw(dirHandle),
      options,
      'on disk'
    );
    if (blocked) return blocked;
  }

  try {
    const fileHandle = await dirHandle.getFileHandle(VAULT_FILENAME, {
      create: true,
    });
    const writable = await fileHandle.createWritable();
    await writable.write(serialized);
    await writable.close();

    const updatedFile = await fileHandle.getFile();
    const stamp: CloudFileStamp = {
      lastModified: updatedFile.lastModified,
      size: updatedFile.size,
      fingerprint: envelopeFingerprint(envelope),
    };
    markRemoteStampAccepted(stamp);

    const meta = getSavedProviderMeta();
    if (meta) {
      meta.lastSyncedAt = new Date().toISOString();
      saveProviderMeta(meta);
    }
    return { status: 'ok', stamp };
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      hasGrantedPermission = false;
      return { status: 'no_permission' };
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : `Failed writing ${VAULT_FILENAME}.`,
    };
  }
}

/**
 * Provisions `README-CRYPSY.txt` and optionally a self-contained `Crypsy-Portable.html`
 * directly into the user's cloud folder so they can open Crypsy on any other synced computer.
 */
export async function provisionCloudFolderAssets(includePortableHtml = true): Promise<boolean> {
  if (!activeDirHandle || !hasGrantedPermission) {
    throw new Error('No cloud folder linked with write permission.');
  }
  return writeCloudFolderAssets(activeDirHandle, VAULT_FILENAME, includePortableHtml);
}

/**
 * Polls `vault.crypsy.json` in the cloud directory (or native Files storage) to detect
 * changes synced from other devices. Checks lightweight file metadata (`lastModified` + `size`)
 * before reading/parsing the full JSON body, skips ticks while backgrounded, and does NOT
 * advance `lastAcceptedFileStamp` until callers explicitly call `markRemoteStampAccepted(stamp)`.
 */
function startSyncPolling(): void {
  stopSyncPolling();
  pollIntervalId = setInterval(async () => {
    if (pollInFlight || !onExternalVaultUpdateCallback) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

    pollInFlight = true;
    try {
      if (isNativeApp()) {
        const res = await readNativeVault();
        if (res.status !== 'ok') return;
        const acceptedFp = lastAcceptedFileStamp?.fingerprint ?? null;
        if (
          res.stamp.fingerprint !== acceptedFp &&
          res.stamp.fingerprint !== lastNotifiedFingerprint
        ) {
          lastNotifiedFingerprint = res.stamp.fingerprint;
          onExternalVaultUpdateCallback(res.envelope, res.stamp);
        }
        return;
      }

      const dirHandle = activeDirHandle;
      if (!dirHandle || !hasGrantedPermission) return;
      const hasPerm = await verifyPermission(dirHandle, false);
      if (!hasPerm) {
        hasGrantedPermission = false;
        return;
      }

      // Cheap metadata check before reading & parsing the entire vault file
      let file: File;
      try {
        const fileHandle = await dirHandle.getFileHandle(VAULT_FILENAME, { create: false });
        file = await fileHandle.getFile();
      } catch (metaErr) {
        if (isFileNotFoundError(metaErr)) return;
        if (isPermissionDeniedError(metaErr)) {
          hasGrantedPermission = false;
          return;
        }
        throw metaErr;
      }

      if (
        lastPolledFileMeta &&
        file.lastModified === lastPolledFileMeta.lastModified &&
        file.size === lastPolledFileMeta.size
      ) {
        return;
      }

      const res = await parseCloudFileObject(file);
      if (res.status !== 'ok') return;
      lastPolledFileMeta = { lastModified: res.stamp.lastModified, size: res.stamp.size };

      const acceptedFp = lastAcceptedFileStamp?.fingerprint ?? null;
      if (
        res.stamp.fingerprint !== acceptedFp &&
        res.stamp.fingerprint !== lastNotifiedFingerprint
      ) {
        lastNotifiedFingerprint = res.stamp.fingerprint;
        onExternalVaultUpdateCallback(res.envelope, res.stamp);
      }
    } catch {
      // Ignore transient poll errors
    } finally {
      pollInFlight = false;
    }
  }, 3500);
}

export function stopSyncPolling(): void {
  if (pollIntervalId) {
    clearInterval(pollIntervalId);
    pollIntervalId = null;
  }
}

export function onExternalUpdate(cb: ExternalVaultUpdateCallback): () => void {
  onExternalVaultUpdateCallback = cb;
  return () => {
    if (onExternalVaultUpdateCallback === cb) {
      onExternalVaultUpdateCallback = null;
    }
  };
}

export function getConnectionStatus(): CloudConnectionStatus {
  if (isNativeApp()) return 'connected';
  if (activeDirHandle && hasGrantedPermission) return 'connected';
  if (activeDirHandle || getSavedProviderMeta()) return 'needs_permission';
  return 'unlinked';
}

export function isConnected(): boolean {
  return isNativeApp() || (Boolean(activeDirHandle) && hasGrantedPermission);
}
