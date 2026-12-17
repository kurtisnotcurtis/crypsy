/**
 * Pure incoming-envelope guard evaluators and render-before-commit rollback helpers
 * extracted from `VaultSession`.
 */

import type { EncryptedEnvelope, VaultPayload, VaultSessionKey } from '../types';

export type IncomingGuardDecision =
  | { action: 'allow' }
  | { action: 'confirm'; kind: 'rollback' | 'downgrade' | 'empty'; message: string };

export function isPayloadEmpty(payload: VaultPayload): boolean {
  return payload.notes.length === 0 && (payload.boards?.length ?? 0) === 0;
}

export function evaluateIncomingEnvelopeGuards(params: {
  envelope: EncryptedEnvelope;
  payload: VaultPayload;
  wasNonEmpty: boolean;
  source: 'file' | 'cloud';
  bypassRollbackGuard?: boolean | undefined;
  highestAcceptedRevision: number;
  highestAcceptedVersion: number;
  cachedHighestRevision: number;
  cachedHighestVersion: number;
  lastEnvelopeRevision: number;
  lastEnvelopeVersion: number;
}): IncomingGuardDecision[] {
  if (params.source === 'file' || params.bypassRollbackGuard) {
    return [];
  }

  const knownMaxRev = Math.max(
    params.highestAcceptedRevision,
    params.cachedHighestRevision,
    params.lastEnvelopeRevision
  );
  const knownMaxVer = Math.max(
    params.highestAcceptedVersion,
    params.cachedHighestVersion,
    params.lastEnvelopeVersion
  );
  const incomingRev = params.envelope.revision ?? 0;
  const incomingVer = params.envelope.version ?? 1;

  const prompts: IncomingGuardDecision[] = [];

  if (knownMaxRev > 0 && incomingRev < knownMaxRev) {
    prompts.push({
      action: 'confirm',
      kind: 'rollback',
      message: `Warning: The incoming cloud vault is an older revision (rev ${incomingRev}) than your last accepted vault (rev ${knownMaxRev}). Loading it could roll back recent edits. Continue?`,
    });
  }

  if (knownMaxVer >= 2 && incomingVer < 2) {
    prompts.push({
      action: 'confirm',
      kind: 'downgrade',
      message:
        'Warning: The incoming cloud vault uses an unauthenticated v1 envelope format while this device previously used authenticated v2 envelopes. Continue?',
    });
  }

  if (params.wasNonEmpty && isPayloadEmpty(params.payload)) {
    prompts.push({
      action: 'confirm',
      kind: 'empty',
      message:
        'Warning: The incoming cloud vault contains 0 notes and 0 boards, which would replace your currently loaded vault. Continue?',
    });
  }

  return prompts;
}

export function applyAndRenderPayload(params: {
  host: {
    sessionKey: VaultSessionKey | null;
    lastEncryptedEnvelope: EncryptedEnvelope | null;
    applyPayload: (payload: VaultPayload) => void;
    clearSensitiveStateAndDom: () => void;
    renderAll: () => void;
    refreshBoardFromExternal: () => void;
  };
  normalized: VaultPayload;
  targetEnvelope: EncryptedEnvelope;
  prevEnvelope: EncryptedEnvelope | null;
  prevPayload?: VaultPayload | undefined;
  nextSessionKey?: VaultSessionKey | undefined;
  wrapRenderError?: boolean | undefined;
}): void {
  const { host, normalized, targetEnvelope, prevEnvelope, prevPayload, nextSessionKey, wrapRenderError } =
    params;

  if (nextSessionKey !== undefined) {
    host.sessionKey = nextSessionKey;
  }
  host.lastEncryptedEnvelope = targetEnvelope;

  try {
    host.applyPayload(normalized);
    host.renderAll();
    host.refreshBoardFromExternal();
  } catch (renderErr) {
    host.lastEncryptedEnvelope = prevEnvelope;
    if (prevPayload !== undefined) {
      try {
        host.applyPayload(prevPayload);
        host.renderAll();
        host.refreshBoardFromExternal();
      } catch {
        // ignore secondary render failure
      }
    } else {
      host.clearSensitiveStateAndDom();
      host.sessionKey = null;
    }

    if (wrapRenderError) {
      throw new Error(
        `Vault decrypted, but rendering failed: ${renderErr instanceof Error ? renderErr.message : String(renderErr)}`
      );
    }
    throw renderErr;
  }
}
