/**
 * Static cloud provider metadata, OS platform detection, and file:// location heuristics.
 */

import type {
  CloudLocationInfo,
  CloudProviderConfig,
  CloudProviderId,
  OsPlatform,
} from '../types';

export const PROVIDERS: Record<CloudProviderId, CloudProviderConfig> = {
  gdrive: {
    id: 'gdrive',
    name: 'Google Drive',
    tagline: 'Sync via Google Drive for Desktop',
    paths: {
      windows: 'G:\\My Drive\\Crypsy   or   %UserProfile%\\Google Drive\\Crypsy',
      mac: '~/Library/CloudStorage/GoogleDrive/My Drive/Crypsy',
      linux: '~/GoogleDrive/Crypsy',
    },
    folderHint: 'Select your "My Drive" folder (or a "Crypsy" folder inside it)',
  },
  onedrive: {
    id: 'onedrive',
    name: 'Microsoft OneDrive',
    tagline: 'Sync via Windows / macOS OneDrive Client',
    paths: {
      windows: '%UserProfile%\\OneDrive\\Crypsy',
      mac: '~/Library/CloudStorage/OneDrive-Personal/Crypsy',
      linux: '~/OneDrive/Crypsy',
    },
    folderHint: 'Select your "OneDrive" folder (or a "Crypsy" folder inside it)',
  },
  dropbox: {
    id: 'dropbox',
    name: 'Dropbox',
    tagline: 'Sync via Dropbox Desktop Client',
    paths: {
      windows: '%UserProfile%\\Dropbox\\Crypsy',
      mac: '~/Library/CloudStorage/Dropbox/Crypsy',
      linux: '~/Dropbox/Crypsy',
    },
    folderHint: 'Select your "Dropbox" folder (or a "Crypsy" folder inside it)',
  },
  icloud: {
    id: 'icloud',
    name: 'iCloud Drive',
    tagline: 'Sync via Apple iCloud Drive',
    paths: {
      windows: '%UserProfile%\\iCloudDrive\\Crypsy',
      mac: '~/Library/Mobile Documents/com~apple~CloudDocs/Crypsy',
      linux: '~/iCloud/Crypsy',
    },
    folderHint: 'Select your "iCloud Drive" folder (or a "Crypsy" folder inside it)',
  },
  custom: {
    id: 'custom',
    name: 'Nextcloud / Syncthing / Custom',
    tagline: 'Any local synced folder or USB drive',
    paths: {
      windows: 'C:\\Users\\You\\Sync\\Crypsy',
      mac: '~/Sync/Crypsy',
      linux: '~/Sync/Crypsy',
    },
    folderHint: 'Select any folder synced by your preferred tool',
  },
};

export function detectOS(): OsPlatform {
  const ua = navigator.userAgent.toLowerCase();
  const platform = (navigator.platform || '').toLowerCase();
  if (ua.includes('win') || platform.includes('win')) return 'windows';
  if (ua.includes('mac') || platform.includes('mac')) return 'mac';
  return 'linux';
}

export function getProviderPathHint(providerId: CloudProviderId): string {
  const os = detectOS();
  const provider = PROVIDERS[providerId] ?? PROVIDERS.custom;
  return provider.paths[os] ?? provider.paths.windows;
}

/**
 * Detects if Crypsy is currently opened from a local file:// path inside
 * a known synced cloud storage folder (OneDrive, Google Drive, Dropbox, iCloud, etc.).
 */
export function detectRunningCloudLocation(): CloudLocationInfo | null {
  if (typeof window === 'undefined' || window.location.protocol !== 'file:') {
    return null;
  }

  let decodedPath = '';
  try {
    decodedPath = decodeURIComponent(window.location.pathname || '');
  } catch {
    decodedPath = window.location.pathname || '';
  }

  const normalized = decodedPath.replace(/\\/g, '/');
  const lower = normalized.toLowerCase();

  const rules: Array<{ id: CloudProviderId; name: string; patterns: string[] }> = [
    { id: 'onedrive', name: 'OneDrive', patterns: ['/onedrive'] },
    { id: 'gdrive', name: 'Google Drive', patterns: ['/my drive/', '/google drive/', '/googledrive'] },
    { id: 'dropbox', name: 'Dropbox', patterns: ['/dropbox/'] },
    { id: 'icloud', name: 'iCloud Drive', patterns: ['/iclouddrive/', '/icloud drive/', '/com~apple~clouddocs/'] },
    { id: 'custom', name: 'Nextcloud', patterns: ['/nextcloud/'] },
    { id: 'custom', name: 'Syncthing', patterns: ['/syncthing/'] },
    { id: 'custom', name: 'ownCloud', patterns: ['/owncloud/'] },
    { id: 'custom', name: 'pCloud', patterns: ['/pcloud'] },
    { id: 'custom', name: 'Box', patterns: ['/box/'] },
  ];

  const parts = normalized.split('/').filter(Boolean);
  const folderName = parts.length >= 2 ? (parts[parts.length - 2] ?? '') : '';

  for (const rule of rules) {
    if (rule.patterns.some((p) => lower.includes(p))) {
      return {
        isPortableFile: true,
        providerId: rule.id,
        providerName: rule.name,
        folderName,
        filePath: normalized,
      };
    }
  }

  return {
    isPortableFile: true,
    providerId: null,
    providerName: null,
    folderName,
    filePath: normalized,
  };
}
