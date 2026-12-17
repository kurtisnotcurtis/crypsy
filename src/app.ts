/**
 * Crypsy — Main Application Logic
 * Implements Card-Grid Notes + Spatial Boards UX + Cloud Folder Onboarding & Live File Sync:
 * - Search (title, description, tags) with live highlight
 * - Tags (create, filter, assign/remove per note)
 * - Pins (PINNED vs OTHERS sections)
 * - Card (Grid) / List view toggle
 * - Note Title & Description with color themes
 * - Transparent client-side AES-256-GCM encryption
 * - Cloud Folder Provisioning Wizard & Live Auto-Sync (`vault.crypsy.json`)
 */

import {
  buildBoardContextMenuEntries,
  buildNoteContextMenuEntries,
} from './ui/app-context-menus';
import { BoardEditorController } from './board/editor';
import {
  createBoardCardHtml,
  createNoteCardHtml,
  fitBoardMinimaps,
} from './ui/card-render';
import {
  captureCleanPortableTemplate,
  detectRunningCloudLocation,
  getConnectionStatus,
  getLastKnownFileModified,
  getSavedProviderMeta,
  isConnected,
  isNativeApp,
  markRemoteFingerprintNotified,
  markRemoteStampAccepted,
  onExternalUpdate,
  readVaultFromCloudFolder,
  reconnectSavedHandle,
  restoreSavedConnection,
  shareVaultWithNativeSheet,
  writeVaultToCloudFolder,
} from './vault/cloud-sync';
import { CloudWizardController } from './ui/cloud-wizard';
import { ContextMenuController, shouldBypassCustomContextMenu } from './ui/context-menu';
import { isValidEncryptedEnvelope } from './vault/crypto';
import { LockScreenController } from './vault/lock-screen';
import { toggleCheckboxLine } from './markdown';
import {
  NoteDraftController,
  renderTagPopoverOptions,
  updateColorDots,
} from './ui/note-draft-controller';
import {
  DEFAULT_PREFERENCES,
  createSeedNotes,
  loadPreferencesIntoState,
  savePreferencesFromState,
  validateNewPassphrase,
} from './preferences';
import { filterBoards, filterNotes } from './search-filter';
import { SidebarController, startInlineSidebarRename } from './ui/sidebar-controller';
import type {
  AppState,
  Board,
  CloudConnectionStatus,
  Note,
  NoteColor,
  VaultPayload,
  VaultSaveStatus,
} from './types';
import { UpdatesController } from './ui/updates';
import {
  byId,
  downloadBlobFile,
  escapeHtml,
  formatRelativeTime,
  isEditableElement,
  isExternalHttpUrl,
  isSafeDataImageUrl,
  normalizeTag,
} from './utils';
import { createBrowserVaultCache } from './vault/cache';
import { VaultModalController } from './vault/modal';
import {
  createNewBoard,
  deleteTagInVault,
  duplicateBoardInList,
  duplicateNoteInList,
  renameTagInVault,
} from './vault/mutations';
import { VaultSession, type PendingSyncConflict } from './vault/session';
import { createBrowserTabCoordinator } from './vault/tab-sync';

// Snapshot pristine portable HTML before any vault data is decrypted or rendered
captureCleanPortableTemplate();

const sessionAllowedExternalUrls = new Set<string>();
let lastActivityAt = Date.now();
let copiedSensitiveToClipboard = false;

// Application State
const state: AppState = {
  ...DEFAULT_PREFERENCES,
  notes: [],
  boards: [],
  tags: ['security', 'ideas', 'work', 'personal'],
  deletedIds: {},
  searchQuery: '',
  activeFilter: { type: 'all', tag: null },
  sessionKey: null,
  lastEncryptedEnvelope: null,
  selectedProviderId: 'onedrive',
  composer: {
    expanded: false,
    pinned: false,
    color: 'default',
    tags: [],
    images: [],
  },
  editingNoteId: null,
  editingDraft: null,
  activeBoardId: null,
};

// DOM Elements (all verified present in index.html)
const els = {
  searchInput: byId<HTMLInputElement>('searchInput'),
  clearSearchBtn: byId<HTMLButtonElement>('clearSearchBtn'),
  cloudSetupBtn: byId<HTMLButtonElement>('cloudSetupBtn'),
  cloudSetupBtnLabel: byId('cloudSetupBtnLabel'),
  lastUpdatedBadge: byId('lastUpdatedBadge'),
  lastUpdatedText: byId('lastUpdatedText'),
  viewToggleBtn: byId<HTMLButtonElement>('viewToggleBtn'),
  viewIconList: byId('viewIconList'),
  viewIconGrid: byId('viewIconGrid'),
  themeToggleBtn: byId<HTMLButtonElement>('themeToggleBtn'),
  themeIconSun: byId('themeIconSun'),
  themeIconMoon: byId('themeIconMoon'),
  themeToggleLabel: byId('themeToggleLabel'),
  encryptionBadge: byId('encryptionBadge'),

  reconnectCloudBanner: byId('reconnectCloudBanner'),
  reconnectBannerMsg: byId('reconnectBannerMsg'),
  resumeCloudSyncBtn: byId<HTMLButtonElement>('resumeCloudSyncBtn'),
  changeCloudFolderBtn: byId<HTMLButtonElement>('changeCloudFolderBtn'),

  syncConflictBanner: byId('syncConflictBanner'),
  syncConflictMsg: byId('syncConflictMsg'),
  conflictMergeBtn: byId<HTMLButtonElement>('conflictMergeBtn'),
  conflictKeepLocalBtn: byId<HTMLButtonElement>('conflictKeepLocalBtn'),
  conflictKeepRemoteBtn: byId<HTMLButtonElement>('conflictKeepRemoteBtn'),

  notesWorkspace: byId('notesWorkspace'),
  pinnedSection: byId('pinnedSection'),
  pinnedGrid: byId('pinnedGrid'),
  othersSection: byId('othersSection'),
  othersSectionLabel: byId('othersSectionLabel'),
  othersGrid: byId('othersGrid'),
  emptyState: byId('emptyState'),
  emptyStateTitle: byId('emptyStateTitle'),
  emptyStateSubtitle: byId('emptyStateSubtitle'),

  topbarLockBtn: byId<HTMLButtonElement>('topbarLockBtn'),
  imageLightboxBackdrop: byId('imageLightboxBackdrop'),
  closeLightboxBtn: byId<HTMLButtonElement>('closeLightboxBtn'),
  lightboxImage: byId<HTMLImageElement>('lightboxImage'),
};

// Preferences
function loadPreferences(): void {
  loadPreferencesIntoState(state);
}

function savePreferences(): void {
  savePreferencesFromState(state);
}

// Persistence debounce for board edits
let boardPersistTimer: number | null = null;

function clearBoardPersistTimer(): boolean {
  if (boardPersistTimer !== null) {
    window.clearTimeout(boardPersistTimer);
    boardPersistTimer = null;
    return true;
  }
  return false;
}

function scheduleBoardPersist(immediate = false): void {
  clearBoardPersistTimer();
  if (immediate) {
    void persistEncryptedVault()
      .then(() => vaultSession.flushPendingExternalUpdate())
      .catch((err) => {
        console.warn('Board persist failed:', err);
      });
    return;
  }
  boardPersistTimer = window.setTimeout(() => {
    boardPersistTimer = null;
    void persistEncryptedVault()
      .then(() => vaultSession.flushPendingExternalUpdate())
      .catch((err) => {
        console.warn('Debounced board persist failed:', err);
      });
  }, 500);
}

/**
 * Synchronously commits any open edit modal, composer draft, or board text edit into `state`.
 * Returns `true` if any data changed (so `lockVault` persists before clearing state).
 */
function commitOpenDraftsToState(): boolean {
  let dirty = clearBoardPersistTimer();

  if (boardEditor.isOpen() && boardEditor.commitPendingEdits()) {
    dirty = true;
  }

  if (noteDrafts.commitOpenDraftsToState()) {
    dirty = true;
  }

  return dirty;
}

function clearSensitiveStateAndDom(): void {
  clearBoardPersistTimer();
  sessionAllowedExternalUrls.clear();
  state.notes = [];
  state.boards = [];
  state.tags = [];
  state.deletedIds = {};
  state.activeBoardId = null;
  state.editingNoteId = null;
  state.editingDraft = null;
  state.searchQuery = '';
  els.searchInput.value = '';
  els.clearSearchBtn.classList.add('hidden');

  boardEditor.clearSensitiveMemory();
  contextMenu.close();
  noteDrafts.clearSensitiveDom();
  sidebarCtrl.clearSensitiveDom();
  closeLightbox();

  vaultModal.clearSensitiveUI();
  cloudWizard.close();
  updatesController.close();

  els.pinnedSection.classList.add('hidden');
  els.othersSection.classList.add('hidden');
  els.emptyState.classList.add('hidden');
  els.pinnedGrid.innerHTML = '';
  els.othersGrid.innerHTML = '';
}

function renderConflictBanner(conflict: PendingSyncConflict | null): void {
  if (!conflict) {
    els.syncConflictBanner.classList.add('hidden');
    return;
  }
  els.syncConflictMsg.textContent = conflict.message;
  els.syncConflictBanner.classList.remove('hidden');
}

// Vault Session Engine (Load / Save / Sync / Conflict / Lock)
const vaultSession: VaultSession = new VaultSession({
  cache: createBrowserVaultCache(),
  tabs: createBrowserTabCoordinator(),
  cloud: {
    isConnected,
    getConnectionStatus,
    readVault: readVaultFromCloudFolder,
    writeVault: writeVaultToCloudFolder,
    markRemoteStampAccepted,
    markRemoteFingerprintNotified,
    reconnectSavedHandle,
  },
  host: {
    get sessionKey() {
      return state.sessionKey;
    },
    set sessionKey(v) {
      state.sessionKey = v;
    },
    get lastEncryptedEnvelope() {
      return state.lastEncryptedEnvelope;
    },
    set lastEncryptedEnvelope(v) {
      state.lastEncryptedEnvelope = v;
    },
    getPayloadSnapshot: (): VaultPayload => ({
      notes: state.notes,
      tags: state.tags,
      boards: state.boards,
      ...(Object.keys(state.deletedIds).length > 0 ? { deletedIds: state.deletedIds } : {}),
    }),
    applyPayload: (payload: VaultPayload) => {
      state.notes = payload.notes;
      state.tags = payload.tags;
      state.boards = payload.boards ?? [];
      state.deletedIds = payload.deletedIds ? { ...payload.deletedIds } : {};
      if (state.activeBoardId && !state.boards.some((b) => b.id === state.activeBoardId)) {
        state.activeBoardId = null;
      }
    },
    hasLocalContent: () => state.notes.length > 0 || state.boards.length > 0,
    isBusyEditing: () =>
      boardEditor.isGestureActive() ||
      boardEditor.isEditingText() ||
      boardPersistTimer !== null ||
      state.editingNoteId !== null ||
      state.composer.expanded,
    commitOpenDrafts: commitOpenDraftsToState,
    clearSensitiveStateAndDom,
    renderAll: () => renderAll(),
    refreshBoardFromExternal: () => boardEditor.refreshFromExternal(),
    showLockScreen: (mode, errorMsg, options) => lockScreen.setMode(mode, errorMsg, options),
    hideLockScreen: () => lockScreen.hide(),
    onSaveStatusChanged: (status) => {
      updateLastUpdatedUI(status);
      vaultModal.updateCiphertextPreview();
    },
    onCloudStatusChanged: (status) => updateCloudStatusUI(status),
    onConflictChanged: (conflict) => renderConflictBanner(conflict),
    confirmAction: (message) => window.confirm(message),
  },
});

async function persistEncryptedVault(): Promise<void> {
  clearBoardPersistTimer();
  await vaultSession.persist();
}

/**
 * Shared mutation helper: applies state mutation, renders IMMEDIATELY before I/O,
 * then persists encrypted vault in the background/awaited path with surfaced status.
 */
async function commitMutation(mutate: () => boolean | void): Promise<void> {
  const result = mutate();
  if (result === false) return;
  renderAll();
  try {
    await persistEncryptedVault();
  } catch (err) {
    console.warn('Vault save failed:', err);
  }
}

async function lockVault(
  flushPending = false,
  errorMsg?: string,
  options: { userInitiated?: boolean } = {}
): Promise<void> {
  const boardCopied = boardEditor.consumeCopiedToOsClipboard();
  if (
    options.userInitiated &&
    (copiedSensitiveToClipboard || boardCopied) &&
    typeof navigator !== 'undefined' &&
    navigator.clipboard?.writeText
  ) {
    copiedSensitiveToClipboard = false;
    void navigator.clipboard.writeText('').catch(() => {});
  } else {
    copiedSensitiveToClipboard = false;
  }
  await vaultSession.lock({ flushPending, ...(errorMsg ? { errorMsg } : {}) });
}

async function initVault(): Promise<void> {
  loadPreferences();
  applyThemeUI();
  applyViewModeUI();
  sidebarCtrl.applySectionsUI();
  sidebarCtrl.closeIfMobile();

  onExternalUpdate(async (externalEnvelope, stamp) => {
    await vaultSession.handleExternalUpdate(externalEnvelope, stamp);
    updateCloudStatusUI();
  });

  const detectedCloud = detectRunningCloudLocation();
  if (detectedCloud && detectedCloud.providerId) {
    state.selectedProviderId = detectedCloud.providerId;
  }

  const cloudState = await restoreSavedConnection();
  updateCloudStatusUI(cloudState.status);

  setInterval(() => updateLastUpdatedUI(), 30000);
  updatesController.init();

  await vaultSession.init(cloudState.status);
  updateLastUpdatedUI();
}

function updateLastUpdatedUI(status: VaultSaveStatus = vaultSession.getSaveStatus()): void {
  els.lastUpdatedBadge.classList.remove('synced', 'saving', 'warning', 'error');

  if (status.state === 'saving') {
    els.lastUpdatedBadge.classList.remove('hidden');
    els.lastUpdatedBadge.classList.add('saving');
    els.lastUpdatedText.textContent = 'Saving...';
    els.lastUpdatedBadge.title = 'Encrypting and saving vault...';
    return;
  }

  if (status.state === 'failed') {
    els.lastUpdatedBadge.classList.remove('hidden');
    els.lastUpdatedBadge.classList.add('error');
    els.lastUpdatedText.textContent = 'Save failed';
    els.lastUpdatedBadge.title = status.message;
    return;
  }

  if (status.state === 'conflict') {
    els.lastUpdatedBadge.classList.remove('hidden');
    els.lastUpdatedBadge.classList.add('error');
    els.lastUpdatedText.textContent = 'Sync conflict';
    els.lastUpdatedBadge.title = status.message;
    return;
  }

  if (status.state === 'needs_permission') {
    els.lastUpdatedBadge.classList.remove('hidden');
    els.lastUpdatedBadge.classList.add('warning');
    els.lastUpdatedText.textContent = 'Saved locally (paused)';
    els.lastUpdatedBadge.title = status.message;
    return;
  }

  const meta = getSavedProviderMeta();
  const connected = isConnected();
  const fileModifiedMs = getLastKnownFileModified();
  const envelopeUpdatedMs =
    state.lastEncryptedEnvelope && state.lastEncryptedEnvelope.updatedAt
      ? Date.parse(state.lastEncryptedEnvelope.updatedAt)
      : 0;
  const syncedAtMs = meta && meta.lastSyncedAt ? Date.parse(meta.lastSyncedAt) : 0;
  const latestNoteMs = state.notes.reduce((max, n) => Math.max(max, n.updatedAt || 0), 0);
  const latestBoardMs = state.boards.reduce((max, b) => Math.max(max, b.updatedAt || 0), 0);
  const savedAtMs = status.state === 'saved' ? status.at : 0;

  const bestTimestamp = connected
    ? Math.max(fileModifiedMs || 0, syncedAtMs || 0, envelopeUpdatedMs || 0, savedAtMs)
    : Math.max(envelopeUpdatedMs || 0, latestNoteMs || 0, latestBoardMs || 0, savedAtMs);

  if (!bestTimestamp) {
    els.lastUpdatedBadge.classList.add('hidden');
    return;
  }

  const rel = formatRelativeTime(bestTimestamp);
  const fullDate = new Date(bestTimestamp).toLocaleString();
  const prefix = connected ? 'Synced' : 'Saved';

  els.lastUpdatedBadge.classList.remove('hidden');
  els.lastUpdatedBadge.classList.toggle('synced', connected);
  els.lastUpdatedText.textContent = `${prefix} ${rel}`;
  els.lastUpdatedBadge.title = `${prefix} at ${fullDate}`;
}

function updateCloudStatusUI(explicitStatus?: CloudConnectionStatus): void {
  const status = explicitStatus ?? getConnectionStatus();
  const meta = getSavedProviderMeta();
  const detectedCloud = detectRunningCloudLocation();

  if (status === 'needs_permission' && meta) {
    els.reconnectBannerMsg.innerHTML = `Linked to <strong>${escapeHtml(meta.providerName)} (${escapeHtml(meta.folderName)})</strong>. Click to resume live auto-sync.`;
    els.reconnectCloudBanner.classList.remove('hidden');
    els.cloudSetupBtn.classList.remove('synced', 'detected');
    els.cloudSetupBtnLabel.textContent = `Resume ${meta.providerName}`;
    els.cloudSetupBtn.title = `Permission needed to sync with ${meta.providerName} (/${meta.folderName})`;
    updateLastUpdatedUI();
    return;
  }

  els.reconnectCloudBanner.classList.add('hidden');

  if (status === 'connected' && meta) {
    els.cloudSetupBtn.classList.remove('detected');
    els.cloudSetupBtn.classList.add('synced');
    els.cloudSetupBtnLabel.textContent = `${meta.providerName}: /${meta.folderName}`;
    els.cloudSetupBtn.title = `Live auto-sync active with ${meta.providerName} (/${meta.folderName})`;
  } else if (detectedCloud && detectedCloud.providerName) {
    els.cloudSetupBtn.classList.remove('synced');
    els.cloudSetupBtn.classList.add('detected');
    els.cloudSetupBtnLabel.textContent = `In ${detectedCloud.providerName} (Link Sync)`;
    els.cloudSetupBtn.title = `Running from your ${detectedCloud.providerName} folder — click to link live auto-sync for vault.crypsy.json`;
  } else if (detectedCloud && detectedCloud.isPortableFile) {
    els.cloudSetupBtn.classList.remove('synced');
    els.cloudSetupBtn.classList.add('detected');
    els.cloudSetupBtnLabel.textContent = 'Portable Mode (Link Sync)';
    els.cloudSetupBtn.title =
      'Running as a local portable file — click to link your cloud folder for live auto-sync';
  } else {
    els.cloudSetupBtn.classList.remove('synced', 'detected');
    els.cloudSetupBtnLabel.textContent = 'Setup Cloud Folder';
    els.cloudSetupBtn.title = 'Connect or manage synced cloud provider folder';
  }

  updateLastUpdatedUI();
}

// Theme & View Mode UI
function applyThemeUI(): void {
  document.documentElement.setAttribute('data-theme', state.theme);
  const isLight = state.theme === 'light';
  const metaTheme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', isLight ? '#ffffff' : '#202124');
  }
  els.themeToggleLabel.textContent = isLight ? 'Light mode' : 'Dark mode';
  els.themeIconSun.classList.toggle('hidden', isLight);
  els.themeIconMoon.classList.toggle('hidden', !isLight);
  els.themeToggleBtn.title = isLight ? 'Switch to Dark theme' : 'Switch to Light theme';
  els.themeToggleBtn.setAttribute('aria-pressed', String(isLight));
}

function applyViewModeUI(): void {
  if (state.viewMode === 'list') {
    els.notesWorkspace.classList.remove('view-grid');
    els.notesWorkspace.classList.add('view-list');
    els.viewIconList.classList.add('hidden');
    els.viewIconGrid.classList.remove('hidden');
    els.viewToggleBtn.title = 'Switch to Card Grid view';
  } else {
    els.notesWorkspace.classList.remove('view-list');
    els.notesWorkspace.classList.add('view-grid');
    els.viewIconGrid.classList.add('hidden');
    els.viewIconList.classList.remove('hidden');
    els.viewToggleBtn.title = 'Switch to List view';
  }
}

// Shared Custom Context Menu, Cloud Wizard, Updates, Note Drafts, Sidebar & Spatial Boards Controllers
const contextMenu = new ContextMenuController();

const noteDrafts = new NoteDraftController({
  getNotes: () => state.notes,
  getTags: () => state.tags,
  getActiveFilter: () => state.activeFilter,
  getComposer: () => state.composer,
  setComposer: (next) => {
    state.composer = next;
  },
  getEditingNoteId: () => state.editingNoteId,
  setEditingNoteId: (id) => {
    state.editingNoteId = id;
  },
  getEditingDraft: () => state.editingDraft,
  setEditingDraft: (draft) => {
    state.editingDraft = draft;
  },
  isExternalImageAllowed,
  onRenderAll: () => renderAll(),
  onRenderSidebar: () => sidebarCtrl.renderSidebar(),
  onCommitMutation: commitMutation,
  onPersistVault: persistEncryptedVault,
  onFlushExternalUpdate: () => vaultSession.flushPendingExternalUpdate(),
  onDeleteNote: deleteNote,
  onOpenLightbox: openLightbox,
});

const sidebarCtrl: SidebarController = new SidebarController({
  getNotes: () => state.notes,
  getBoards: () => state.boards,
  getTags: () => state.tags,
  getActiveFilter: () => state.activeFilter,
  setActiveFilter: (filter) => {
    state.activeFilter = filter;
  },
  getSearchQuery: () => state.searchQuery,
  clearSearchQuery: () => {
    state.searchQuery = '';
    els.searchInput.value = '';
    els.clearSearchBtn.classList.add('hidden');
  },
  getActiveBoardId: () => state.activeBoardId,
  getSectionPrefs: () => ({
    boardsSectionExpanded: state.boardsSectionExpanded,
    tagsSectionExpanded: state.tagsSectionExpanded,
    guideSectionExpanded: state.guideSectionExpanded,
  }),
  setSectionPrefs: (patch) => {
    Object.assign(state, patch);
  },
  savePreferences,
  isBoardEditorOpen: () => boardEditor.isOpen(),
  closeBoardEditor: () => boardEditor.close(),
  openBoardEditor: (boardId) => openBoardEditor(boardId),
  createBoard,
  deleteBoard,
  openBoardContextMenu,
  addTag: async (tag) => {
    if (!state.tags.includes(tag)) {
      await commitMutation(() => {
        state.tags.push(tag);
      });
    } else {
      renderAll();
    }
  },
  renameTag,
  deleteTag,
  renderAll: () => renderAll(),
  fitBoardMinimaps,
  contextMenu,
  getLockOverlayEl: () => lockScreen.getOverlayEl(),
});

async function shareOrDownloadVaultJson(): Promise<void> {
  if (!state.lastEncryptedEnvelope) return;
  const filename = `crypsy-vault-${new Date().toISOString().slice(0, 10)}.crypsy.json`;

  if (isNativeApp()) {
    try {
      await shareVaultWithNativeSheet(state.lastEncryptedEnvelope, filename);
      return;
    } catch (err) {
      if (err instanceof Error && /cancel|abort/i.test(err.message)) return;
    }
  }

  const jsonText = JSON.stringify(state.lastEncryptedEnvelope, null, 2);

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function' && typeof File === 'function') {
    try {
      const vaultFile = new File([jsonText], filename, { type: 'application/json' });
      const canShareFiles =
        typeof navigator.canShare !== 'function' || navigator.canShare({ files: [vaultFile] });
      if (canShareFiles) {
        await navigator.share({
          files: [vaultFile],
          title: 'Crypsy Encrypted Vault',
        });
        return;
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
    }
  }

  downloadBlobFile(jsonText, filename, 'application/json');
}

async function importEncryptedVaultFile(file: File, backdropToClose?: HTMLElement): Promise<void> {
  try {
    const text = await file.text();
    const parsed: unknown = JSON.parse(text);
    if (!isValidEncryptedEnvelope(parsed)) {
      throw new Error('Invalid .crypsy vault file: missing or malformed encryption fields.');
    }
    const outcome = await vaultSession.importEnvelope(parsed, {
      requireConfirmIfNonEmpty: true,
      source: 'file',
    });
    if (outcome !== 'cancelled') {
      backdropToClose?.classList.add('hidden');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Invalid .crypsy vault file.';
    if (lockScreen.isOpen()) {
      lockScreen.showError(msg);
    } else {
      alert(msg);
    }
  }
}

const cloudWizard = new CloudWizardController({
  getSelectedProviderId: () => state.selectedProviderId,
  setSelectedProviderId: (id) => {
    state.selectedProviderId = id;
  },
  onLoadCloudEnvelope: (envelope, stamp) =>
    vaultSession.importEnvelope(envelope, {
      requireConfirmIfNonEmpty: true,
      source: 'cloud',
      stamp,
    }),
  persistEncryptedVault,
  updateCloudStatusUI,
  shareOrDownloadVaultJson,
  importEncryptedVaultFile,
});

const updatesController = new UpdatesController({
  getAutoCheckUpdates: () => state.autoCheckUpdates,
  setAutoCheckUpdates: (enabled) => {
    state.autoCheckUpdates = enabled;
    savePreferences();
  },
});

const vaultModal = new VaultModalController({
  getLastEnvelope: () => state.lastEncryptedEnvelope,
  getAutoLockMinutes: () => state.autoLockMinutes,
  setAutoLockMinutes: (minutes) => {
    state.autoLockMinutes = minutes;
    lastActivityAt = Date.now();
    savePreferences();
  },
  getLockOnHide: () => state.lockOnHide,
  setLockOnHide: (enabled) => {
    state.lockOnHide = enabled;
    savePreferences();
  },
  getBlockExternalMedia: () => state.blockExternalMedia,
  setBlockExternalMedia: (enabled) => {
    state.blockExternalMedia = enabled;
    if (enabled) {
      sessionAllowedExternalUrls.clear();
    }
    savePreferences();
    renderNotes();
    noteDrafts.refreshImages();
    if (boardEditor.isOpen()) {
      boardEditor.refreshFromExternal();
    }
  },
  validateNewPassphrase,
  onRekeyPassphrase: async (currentPassphrase, nextPassphrase) => {
    await vaultSession.rekeyPassphrase(currentPassphrase, nextPassphrase);
  },
  onLockNow: async () => {
    await lockVault(true, undefined, { userInitiated: true });
  },
  onExportVault: shareOrDownloadVaultJson,
  onImportVaultFile: importEncryptedVaultFile,
});

const lockScreen: LockScreenController = new LockScreenController({
  isPendingCloudPermission: () => getConnectionStatus() === 'needs_permission',
  isUnlocked: () => vaultSession.isUnlocked(),
  getSelectedProviderId: () => state.selectedProviderId,
  validateNewPassphrase,
  onCreateOrUpgradeVault: async (mode, passphrase) => {
    await vaultSession.createOrUpgradeVault(mode, passphrase, {
      notes: createSeedNotes(),
      tags: ['security', 'ideas', 'work', 'personal'],
      boards: [],
    });
  },
  onUnlockVault: async (passphrase) => {
    await vaultSession.unlockWithPassphrase(passphrase);
  },
  onTryLegacyUpgrade: () => vaultSession.tryBeginLegacyUpgrade(),
  onCancelPendingImport: () => vaultSession.cancelPendingImport(),
  onResumeCloudSync: () => vaultSession.resumeCloudSync(),
  onCloudStatusConnected: () => updateCloudStatusUI('connected'),
  onLoadCloudEnvelope: async (envelope, stamp) => {
    await vaultSession.importEnvelope(envelope, { source: 'cloud', stamp });
  },
  onImportVaultFile: (file) => importEncryptedVaultFile(file),
});

const boardEditor: BoardEditorController = new BoardEditorController({
  getBoard: () => state.boards.find((b) => b.id === state.activeBoardId) ?? null,
  getSearchQuery: () => state.searchQuery,
  getAllTags: () => state.tags,
  contextMenu,
  isLocked: () => lockScreen.isOpen(),
  onAddTagToVault: (tag) => {
    const clean = normalizeTag(tag);
    if (clean && !state.tags.includes(clean)) {
      state.tags.push(clean);
    }
  },
  renderTagPopoverOptions: (container, searchValue, selectedTags, onToggleTag) =>
    renderTagPopoverOptions(container, searchValue, selectedTags, state.tags, onToggleTag),
  updateColorDots,
  onBoardMutated: (board, immediate = false) => {
    board.updatedAt = Date.now();
    sidebarCtrl.renderSidebar();
    if (!boardEditor.isOpen()) {
      renderNotes();
    }
    updateLastUpdatedUI();
    scheduleBoardPersist(immediate);
  },
  onDeleteBoard: (boardId) => {
    void deleteBoard(boardId);
  },
  onCloseBoard: () => {
    if (clearBoardPersistTimer()) {
      void persistEncryptedVault().catch((err) => {
        console.warn('Board close persist failed:', err);
      });
    }
    state.activeBoardId = null;
    renderAll();
    void vaultSession.flushPendingExternalUpdate();
  },
  onIdleForSync: () => {
    void vaultSession.flushPendingExternalUpdate();
  },
  onOpenLightbox: (src) => {
    openLightbox(src);
  },
  isExternalImageAllowed: (url) => isExternalImageAllowed(url),
  onAllowExternalUrl: (url) => {
    sessionAllowedExternalUrls.add(url);
  },
});

function isExternalImageAllowed(src: string): boolean {
  if (isSafeDataImageUrl(src)) return true;
  if (!isExternalHttpUrl(src)) return false;
  if (!state.blockExternalMedia) return true;
  return sessionAllowedExternalUrls.has(src);
}

async function createBoard(rawTitle?: string): Promise<void> {
  const initialTag = state.activeFilter.type === 'tag' ? state.activeFilter.tag : null;
  const board = createNewBoard(state.boards.length, rawTitle, initialTag);
  state.boards.unshift(board);
  state.boardsSectionExpanded = true;
  state.activeFilter = { type: 'boards', tag: null };
  savePreferences();
  sidebarCtrl.applySectionsUI();
  openBoardEditor(board.id);
  try {
    await persistEncryptedVault();
  } catch (err) {
    console.warn('Failed to persist new board:', err);
  }
}

function openBoardEditor(boardId: string): void {
  const board = state.boards.find((b) => b.id === boardId);
  if (!board) return;
  state.activeBoardId = board.id;
  renderAll();
  boardEditor.open(board);
}

async function deleteBoard(boardId: string): Promise<void> {
  const board = state.boards.find((b) => b.id === boardId);
  if (!board) return;
  const label = board.title.trim() || 'Untitled Board';
  if (!window.confirm(`Delete board "${label}"? This cannot be undone.`)) {
    return;
  }
  await commitMutation(() => {
    state.boards = state.boards.filter((b) => b.id !== boardId);
    state.deletedIds[boardId] = Date.now();
    if (state.activeBoardId === boardId) {
      state.activeBoardId = null;
      if (boardEditor.isOpen()) {
        boardEditor.close();
      }
    }
  });
}

async function toggleNotePin(noteId: string): Promise<void> {
  await commitMutation(() => {
    const note = state.notes.find((n) => n.id === noteId);
    if (!note) return false;
    note.pinned = !note.pinned;
    note.updatedAt = Date.now();
  });
}

async function deleteNote(noteId: string): Promise<boolean> {
  const note = state.notes.find((n) => n.id === noteId);
  if (!note) return false;
  const label = note.title.trim() || 'Untitled note';
  if (!window.confirm(`Delete note "${label}"? This cannot be undone.`)) {
    return false;
  }
  await commitMutation(() => {
    state.notes = state.notes.filter((n) => n.id !== noteId);
    state.deletedIds[noteId] = Date.now();
  });
  return true;
}

async function duplicateNote(noteId: string): Promise<void> {
  await commitMutation(() => Boolean(duplicateNoteInList(state.notes, noteId)));
}

async function setNoteColor(noteId: string, color: NoteColor): Promise<void> {
  await commitMutation(() => {
    const note = state.notes.find((n) => n.id === noteId);
    if (!note || note.color === color) return false;
    note.color = color;
    note.updatedAt = Date.now();
  });
}

async function toggleBoardPin(boardId: string): Promise<void> {
  await commitMutation(() => {
    const board = state.boards.find((b) => b.id === boardId);
    if (!board) return false;
    board.pinned = !board.pinned;
    board.updatedAt = Date.now();
  });
}

async function duplicateBoard(boardId: string): Promise<void> {
  await commitMutation(() => Boolean(duplicateBoardInList(state.boards, boardId)));
}

async function setBoardColor(boardId: string, color: NoteColor): Promise<void> {
  await commitMutation(() => {
    const board = state.boards.find((b) => b.id === boardId);
    if (!board || board.color === color) return false;
    board.color = color;
    board.updatedAt = Date.now();
  });
}

async function deleteTag(tagToDelete: string): Promise<void> {
  await commitMutation(() => {
    deleteTagInVault(state, tagToDelete);
  });
}

async function renameTag(oldTag: string, rawNextTag: string): Promise<void> {
  const changed = renameTagInVault(state, oldTag, rawNextTag);
  if (!changed) {
    sidebarCtrl.renderSidebar();
    return;
  }
  await commitMutation(() => true);
}

function openNoteContextMenu(clientX: number, clientY: number, note: Note): void {
  contextMenu.open(
    clientX,
    clientY,
    buildNoteContextMenuEntries(note, {
      onEdit: () => noteDrafts.openEditModal(note.id),
      onTogglePin: () => toggleNotePin(note.id),
      onDuplicate: () => duplicateNote(note.id),
      onCopyText: () => {
        const text = [note.title, note.description].filter(Boolean).join('\n\n');
        if (text && navigator.clipboard?.writeText) {
          copiedSensitiveToClipboard = true;
          void navigator.clipboard.writeText(text).catch(() => {});
        }
      },
      onSetColor: (c) => setNoteColor(note.id, c),
      onDelete: () => void deleteNote(note.id),
    })
  );
}

function openBoardContextMenu(
  clientX: number,
  clientY: number,
  board: Board,
  sidebarRowEl?: HTMLElement
): void {
  const onRename = sidebarRowEl
    ? () =>
        startInlineSidebarRename(
          sidebarRowEl,
          board.title || 'Untitled Board',
          async (val) => {
            const nextTitle = val.trim();
            if (nextTitle && nextTitle !== board.title) {
              await commitMutation(() => {
                board.title = nextTitle;
                board.updatedAt = Date.now();
              });
              if (state.activeBoardId === board.id) {
                boardEditor.refreshFromExternal();
              }
            } else {
              sidebarCtrl.renderSidebar();
            }
          },
          () => sidebarCtrl.renderSidebar()
        )
    : undefined;

  contextMenu.open(
    clientX,
    clientY,
    buildBoardContextMenuEntries(board, {
      onOpen: () => openBoardEditor(board.id),
      ...(onRename ? { onRename } : {}),
      onTogglePin: () => toggleBoardPin(board.id),
      onDuplicate: () => duplicateBoard(board.id),
      onSetColor: (c) => setBoardColor(board.id, c),
      onDelete: () => void deleteBoard(board.id),
    })
  );
}

// Filtering & Search
function getFilteredNotes(): Note[] {
  return filterNotes(state.notes, state.activeFilter, state.searchQuery);
}

function getFilteredBoards(): Board[] {
  return filterBoards(state.boards, state.activeFilter, state.searchQuery);
}

async function toggleNoteCheckbox(noteId: string, lineIndex: number): Promise<void> {
  await commitMutation(() => {
    const note = state.notes.find((n) => n.id === noteId);
    if (!note || typeof note.description !== 'string') return false;
    const nextDesc = toggleCheckboxLine(note.description, lineIndex);
    if (nextDesc === null) return false;
    note.description = nextDesc;
    note.updatedAt = Date.now();
  });
}

type WorkspaceCardEntry =
  | { kind: 'note'; item: Note; pinned: boolean; updatedAt: number }
  | { kind: 'board'; item: Board; pinned: boolean; updatedAt: number };

function renderWorkspaceCardHtml(entry: WorkspaceCardEntry): string {
  return entry.kind === 'board'
    ? createBoardCardHtml(entry.item, state.searchQuery, isExternalImageAllowed)
    : createNoteCardHtml(entry.item, state.searchQuery, isExternalImageAllowed);
}

function renderNotes(): void {
  const entries: WorkspaceCardEntry[] = [
    ...getFilteredNotes().map((item) => ({
      kind: 'note' as const,
      item,
      pinned: item.pinned,
      updatedAt: item.updatedAt,
    })),
    ...getFilteredBoards().map((item) => ({
      kind: 'board' as const,
      item,
      pinned: item.pinned,
      updatedAt: item.updatedAt,
    })),
  ].sort((a, b) => b.updatedAt - a.updatedAt);

  const pinnedEntries = entries.filter((e) => e.pinned);
  const otherEntries = entries.filter((e) => !e.pinned);

  if (entries.length === 0) {
    els.pinnedSection.classList.add('hidden');
    els.othersSection.classList.add('hidden');
    els.emptyStateTitle.textContent =
      state.activeFilter.type === 'boards' ? 'No encrypted boards yet' : 'No encrypted notes found';
    els.emptyStateSubtitle.textContent =
      state.activeFilter.type === 'boards'
        ? 'Create a spatial board above or from the Boards menu in the sidebar.'
        : 'Create a note above or try adjusting your search or tag filter.';
    els.emptyState.classList.remove('hidden');
    return;
  }

  els.emptyState.classList.add('hidden');

  if (pinnedEntries.length > 0) {
    els.pinnedSection.classList.remove('hidden');
    els.pinnedGrid.innerHTML = pinnedEntries.map(renderWorkspaceCardHtml).join('');
  } else {
    els.pinnedSection.classList.add('hidden');
    els.pinnedGrid.innerHTML = '';
  }

  if (otherEntries.length > 0) {
    els.othersSection.classList.remove('hidden');
    els.othersSectionLabel.classList.toggle('hidden', pinnedEntries.length === 0);
    els.othersGrid.innerHTML = otherEntries.map(renderWorkspaceCardHtml).join('');
  } else {
    els.othersSection.classList.add('hidden');
    els.othersGrid.innerHTML = '';
  }

  fitBoardMinimaps();
}

function renderAll(): void {
  sidebarCtrl.renderSidebar();
  sidebarCtrl.renderFilterBanner();
  renderNotes();
  vaultModal.updateCiphertextPreview();
  updateLastUpdatedUI();
}

function openLightbox(src: string): void {
  if (!src || !isExternalImageAllowed(src)) return;
  els.lightboxImage.src = src;
  els.imageLightboxBackdrop.classList.remove('hidden');
}

function closeLightbox(): void {
  els.imageLightboxBackdrop.classList.add('hidden');
  els.lightboxImage.removeAttribute('src');
}

// Event Listeners
function bindEvents(): void {
  els.searchInput.addEventListener('input', () => {
    state.searchQuery = els.searchInput.value;
    els.clearSearchBtn.classList.toggle('hidden', !state.searchQuery);
    sidebarCtrl.renderFilterBanner();
    renderNotes();
  });

  els.clearSearchBtn.addEventListener('click', () => {
    state.searchQuery = '';
    els.searchInput.value = '';
    els.clearSearchBtn.classList.add('hidden');
    sidebarCtrl.renderFilterBanner();
    renderNotes();
    els.searchInput.focus();
  });

  els.viewToggleBtn.addEventListener('click', () => {
    state.viewMode = state.viewMode === 'grid' ? 'list' : 'grid';
    applyViewModeUI();
    fitBoardMinimaps();
    savePreferences();
  });

  window.addEventListener('resize', fitBoardMinimaps);
  els.notesWorkspace.addEventListener(
    'load',
    (e) => {
      if ((e.target as HTMLElement | null)?.closest('.board-card-minimap')) {
        fitBoardMinimaps();
      }
    },
    true
  );

  els.themeToggleBtn.addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    applyThemeUI();
    savePreferences();
  });

  // Cloud Setup, Reconnect Banner & Conflict Resolution Banner
  els.cloudSetupBtn.addEventListener('click', () => {
    cloudWizard.open();
  });

  els.resumeCloudSyncBtn.addEventListener('click', async () => {
    const res = await vaultSession.resumeCloudSync();
    if (res.error) {
      alert(res.error);
    }
  });

  els.changeCloudFolderBtn.addEventListener('click', () => {
    cloudWizard.open(1);
  });

  els.conflictMergeBtn.addEventListener('click', async () => {
    try {
      await vaultSession.resolveConflict('merge');
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Could not merge conflicting vault changes.');
    }
  });

  els.conflictKeepLocalBtn.addEventListener('click', async () => {
    if (!window.confirm('Overwrite the cloud vault file with your local copy?')) return;
    try {
      await vaultSession.resolveConflict('keep_local');
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Could not push local vault to cloud.');
    }
  });

  els.conflictKeepRemoteBtn.addEventListener('click', async () => {
    if (!window.confirm('Discard unsynced local changes and load the cloud copy?')) return;
    try {
      await vaultSession.resolveConflict('keep_remote');
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Could not load cloud vault copy.');
    }
  });

  // Card interactions
  els.notesWorkspace.addEventListener('click', async (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;

    if (target.closest('[data-allow-external-url]')) {
      return;
    }

    const checkbox = target.closest('[data-toggle-checkbox]');
    if (checkbox) {
      e.stopPropagation();
      const noteId = checkbox.getAttribute('data-toggle-checkbox');
      const lineIndexRaw = checkbox.getAttribute('data-line-index');
      if (noteId && lineIndexRaw !== null) {
        await toggleNoteCheckbox(noteId, parseInt(lineIndexRaw, 10));
      }
      return;
    }

    const boardPinBtn = target.closest('[data-toggle-board-pin]');
    if (boardPinBtn) {
      e.stopPropagation();
      const id = boardPinBtn.getAttribute('data-toggle-board-pin');
      if (id) await toggleBoardPin(id);
      return;
    }

    const deleteBoardBtn = target.closest('[data-delete-board]');
    if (deleteBoardBtn) {
      e.stopPropagation();
      const id = deleteBoardBtn.getAttribute('data-delete-board');
      if (id) await deleteBoard(id);
      return;
    }

    const pinBtn = target.closest('[data-toggle-pin]');
    if (pinBtn) {
      e.stopPropagation();
      const id = pinBtn.getAttribute('data-toggle-pin');
      if (id) await toggleNotePin(id);
      return;
    }

    const deleteBtn = target.closest('[data-delete-note]');
    if (deleteBtn) {
      e.stopPropagation();
      const id = deleteBtn.getAttribute('data-delete-note');
      if (id) await deleteNote(id);
      return;
    }

    const tagChip = target.closest('[data-filter-tag]');
    if (tagChip) {
      e.stopPropagation();
      const tag = tagChip.getAttribute('data-filter-tag');
      if (tag) {
        state.activeFilter = { type: 'tag', tag };
        renderAll();
      }
      return;
    }

    const lightboxEl = target.closest('[data-lightbox-src]');
    if (lightboxEl) {
      e.stopPropagation();
      openLightbox(lightboxEl.getAttribute('data-lightbox-src') ?? '');
      return;
    }

    const card = target.closest('.note-card');
    if (card) {
      const boardId = card.getAttribute('data-board-id');
      if (boardId) {
        openBoardEditor(boardId);
        return;
      }
      const noteId = card.getAttribute('data-note-id');
      if (noteId) {
        noteDrafts.openEditModal(noteId);
      }
    }
  });

  els.notesWorkspace.addEventListener('contextmenu', (e) => {
    if (shouldBypassCustomContextMenu(e, lockScreen.getOverlayEl())) return;
    const target = e.target as HTMLElement | null;
    const card = target?.closest('.note-card');
    if (!card) return;

    const boardId = card.getAttribute('data-board-id');
    if (boardId) {
      const board = state.boards.find((b) => b.id === boardId);
      if (!board) return;
      e.preventDefault();
      openBoardContextMenu(e.clientX, e.clientY, board);
      return;
    }

    const noteId = card.getAttribute('data-note-id');
    if (noteId) {
      const note = state.notes.find((n) => n.id === noteId);
      if (!note) return;
      e.preventDefault();
      openNoteContextMenu(e.clientX, e.clientY, note);
    }
  });

  document.addEventListener('paste', (e) => {
    if (lockScreen.isOpen()) {
      return;
    }
    if (boardEditor.isOpen()) {
      void boardEditor.handlePaste(e);
      return;
    }
    if (isEditableElement(document.activeElement)) {
      return;
    }
    noteDrafts.handleGlobalPaste(e);
  });

  els.closeLightboxBtn.addEventListener('click', () => {
    closeLightbox();
  });

  els.imageLightboxBackdrop.addEventListener('click', (e) => {
    if (e.target === els.imageLightboxBackdrop) {
      closeLightbox();
    }
  });

  els.encryptionBadge.addEventListener('click', () => vaultModal.open());
  els.topbarLockBtn.addEventListener('click', () => {
    if (state.sessionKey || !lockScreen.isOpen()) {
      void lockVault(true, undefined, { userInitiated: true });
    }
  });

  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    const allowBtn = target?.closest<HTMLElement>('[data-allow-external-url]');
    if (!allowBtn) return;
    e.stopPropagation();
    const url = allowBtn.getAttribute('data-allow-external-url');
    if (!url) return;
    sessionAllowedExternalUrls.add(url);
    renderNotes();
    noteDrafts.refreshImages();
  });

  const recordUserActivity = (): void => {
    lastActivityAt = Date.now();
  };
  for (const evt of ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const) {
    document.addEventListener(evt, recordUserActivity, { passive: true });
  }
  const checkIdleAutoLock = (): void => {
    if (
      (state.sessionKey || !lockScreen.isOpen()) &&
      state.autoLockMinutes > 0 &&
      Date.now() - lastActivityAt >= state.autoLockMinutes * 60_000
    ) {
      void lockVault(true, `Vault auto-locked after ${state.autoLockMinutes} minutes of inactivity.`);
    }
  };
  window.setInterval(checkIdleAutoLock, 15_000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (state.lockOnHide && (state.sessionKey || !lockScreen.isOpen())) {
        void lockVault(true, 'Vault locked when tab was hidden.');
      }
    } else if (document.visibilityState === 'visible') {
      checkIdleAutoLock();
    }
  });
  window.addEventListener('focus', checkIdleAutoLock);
  window.addEventListener('pageshow', checkIdleAutoLock);

  document.addEventListener('keydown', (e) => {
    if (lockScreen.isOpen()) {
      return;
    }

    if (contextMenu.handleKeyDown(e)) {
      return;
    }

    if (e.key === 'Escape') {
      if (!els.imageLightboxBackdrop.classList.contains('hidden')) {
        closeLightbox();
        return;
      }
      if (boardEditor.handleEscapeKey()) {
        return;
      }
      if (noteDrafts.isEditModalOpen()) {
        void noteDrafts.saveAndCloseEditModal();
      } else if (cloudWizard.isOpen()) {
        cloudWizard.close();
      } else if (vaultModal.isOpen()) {
        vaultModal.close();
      } else if (updatesController.isOpen()) {
        updatesController.close();
      } else if (noteDrafts.isComposerExpanded()) {
        void noteDrafts.saveComposerNote();
      }
      return;
    }

    if (
      els.imageLightboxBackdrop.classList.contains('hidden') &&
      boardEditor.handleKeyDown(e)
    ) {
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      if (state.sessionKey || !lockScreen.isOpen()) {
        void lockVault(true, undefined, { userInitiated: true });
      }
      return;
    }

    const isTyping = isEditableElement(document.activeElement);
    if (
      !boardEditor.isOpen() &&
      ((e.key === '/' && !isTyping) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k'))
    ) {
      e.preventDefault();
      els.searchInput.focus();
    }
  });

  document.addEventListener('keyup', (e) => {
    boardEditor.handleKeyUp(e);
  });
}

function bootstrapApp(): void {
  bindEvents();
  void initVault();
}

bootstrapApp();
