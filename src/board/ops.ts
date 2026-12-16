/**
 * Crypsy — Pure Board Item Alignment, Z-Order & Clipboard Copy/Paste Helpers
 */

import type { Board, BoardAlignAxis, BoardItem, BoardTextAlign, NoteColor } from '../types';
import { createId } from '../utils';

export interface BoardItemCommands {
  toggleBold: () => void;
  toggleItalic: () => void;
  setTextAlign: (align: BoardTextAlign) => void;
  adjustStrokeWidth: (delta: number) => void;
  setColor: (color: NoteColor) => void;
  rotateBy: (deltaDeg: number) => void;
  resetRotation: () => void;
  align: (axis: BoardAlignAxis) => void;
  bringToFront: () => void;
  sendToBack: () => void;
  duplicate: () => void;
  deleteSelected: () => void;
}

export interface ItemAabb {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function alignBoardItemsInPlace(
  entries: ReadonlyArray<{ item: BoardItem; aabb: ItemAabb }>,
  axis: BoardAlignAxis
): void {
  if (entries.length < 2) return;
  const minX = Math.min(...entries.map((e) => e.aabb.minX));
  const maxX = Math.max(...entries.map((e) => e.aabb.maxX));
  const minY = Math.min(...entries.map((e) => e.aabb.minY));
  const maxY = Math.max(...entries.map((e) => e.aabb.maxY));
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;

  for (const { item, aabb } of entries) {
    if (axis === 'left') item.x += minX - aabb.minX;
    if (axis === 'right') item.x += maxX - aabb.maxX;
    if (axis === 'centerX') item.x += midX - (aabb.minX + aabb.maxX) / 2;
    if (axis === 'top') item.y += minY - aabb.minY;
    if (axis === 'centerY') item.y += midY - (aabb.minY + aabb.maxY) / 2;
  }
}

function reorderSelectedItemsInPlace(
  boardItems: BoardItem[],
  selectedIds: ReadonlySet<string>,
  placement: 'back' | 'front'
): void {
  if (boardItems.length === 0 || selectedIds.size === 0) return;
  const sorted = [...boardItems].sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
  const selected = sorted.filter((it) => selectedIds.has(it.id));
  const others = sorted.filter((it) => !selectedIds.has(it.id));
  const ordered = placement === 'back' ? [...selected, ...others] : [...others, ...selected];
  ordered.forEach((it, idx) => {
    it.zIndex = idx + 1;
  });
}

/**
 * Re-indexes all board items 1..N placing selected items strictly behind unselected items
 * while preserving relative z-order within each group.
 */
export function sendItemsToBackInPlace(
  boardItems: BoardItem[],
  selectedIds: ReadonlySet<string>
): void {
  reorderSelectedItemsInPlace(boardItems, selectedIds, 'back');
}

/**
 * Re-indexes all board items 1..N placing selected items strictly in front of unselected items
 * while preserving relative z-order within each group.
 */
export function bringItemsToFrontInPlace(
  boardItems: BoardItem[],
  selectedIds: ReadonlySet<string>
): void {
  reorderSelectedItemsInPlace(boardItems, selectedIds, 'front');
}

export function summarizeBoardItemsForClipboard(items: readonly BoardItem[]): string {
  const parts = items
    .map((it) => {
      if (it.type === 'text') return it.content;
      if (it.type === 'link') return it.url;
      if (it.type === 'stroke') return '';
      return it.image.sourceType === 'external' ? it.image.src : it.image.alt || '[Board Image]';
    })
    .filter(Boolean);

  if (parts.length > 0) {
    return parts.join('\n\n');
  }

  const strokeCount = items.filter((it) => it.type === 'stroke').length;
  if (strokeCount > 0) {
    return `[Crypsy Ink: ${strokeCount} stroke${strokeCount === 1 ? '' : 's'}]`;
  }
  return '';
}

export function cloneItemsForPaste(
  sourceItems: readonly BoardItem[],
  targetX: number,
  targetY: number,
  startZIndex: number,
  snapValue: (v: number) => number
): BoardItem[] {
  if (sourceItems.length === 0) return [];
  const minX = sourceItems.reduce((m, it) => Math.min(m, it.x), Infinity);
  const minY = sourceItems.reduce((m, it) => Math.min(m, it.y), Infinity);
  let dx = Math.round(targetX - minX);
  let dy = Math.round(targetY - minY);
  if (dx === 0 && dy === 0) {
    dx = 24;
    dy = 24;
  }

  let z = startZIndex;
  return sourceItems.map((src) => {
    const copy = structuredClone(src);
    copy.id = createId('bi');
    copy.x = snapValue(src.x + dx);
    copy.y = snapValue(src.y + dy);
    copy.zIndex = z++;
    return copy;
  });
}

/**
 * Updates `board.deletedItemIds` tombstones when replacing `previousItems` with `nextItems`
 * (e.g., on undo/redo): clears tombstones for restored items and records tombstones for removed items.
 */
export function reconcileDeletedItemIds(
  board: Pick<Board, 'deletedItemIds'>,
  previousItems: readonly BoardItem[],
  nextItems: readonly BoardItem[],
  now = Date.now()
): void {
  const nextIds = new Set(nextItems.map((item) => item.id));
  if (board.deletedItemIds) {
    for (const id of nextIds) {
      delete board.deletedItemIds[id];
    }
  }
  for (const prevItem of previousItems) {
    if (!nextIds.has(prevItem.id)) {
      if (!board.deletedItemIds) board.deletedItemIds = {};
      board.deletedItemIds[prevItem.id] = now;
    }
  }
  if (board.deletedItemIds && Object.keys(board.deletedItemIds).length === 0) {
    delete board.deletedItemIds;
  }
}
