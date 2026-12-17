/**
 * Spatial Board Pointer & Touch Gesture State Machine
 * Handles pan, pinch-zoom, ink draw, stroke erase, lasso, item move,
 * handle resize/rotate, marquee selection, and touch long-press context menu.
 */

import {
  type ItemMetrics,
  type ResizeHandleDir,
  clamp,
  computeResizedItemRect,
  normalizeAngleDeg,
} from './geometry';
import { type StrokePoint, computePointPressure } from './ink';
import type { BoardActiveTool, InkPreset } from './ink-toolbar';
import type { ItemAabb } from './ops';
import { MAX_ZOOM, MIN_ZOOM } from './viewport';
import type { Board, BoardInkTool, BoardItem } from '../types';

export type HandleDir = ResizeHandleDir | 'rotate';

export type ActiveGesture =
  | {
      kind: 'pan';
      pointerId: number;
      startClientX: number;
      startClientY: number;
      startPanX: number;
      startPanY: number;
    }
  | {
      kind: 'move';
      pointerId: number;
      startCanvasX: number;
      startCanvasY: number;
      moved: boolean;
      enterEditOnClick: boolean;
      snapshots: Map<string, { item: BoardItem; el: HTMLElement | null; x: number; y: number }>;
    }
  | {
      kind: 'resize';
      pointerId: number;
      itemId: string;
      handle: ResizeHandleDir;
      startCanvasX: number;
      startCanvasY: number;
      startMetrics: ItemMetrics;
      aspectRatio: number;
      preserveAspectByDefault: boolean;
      moved: boolean;
    }
  | {
      kind: 'rotate';
      pointerId: number;
      itemId: string;
      centerX: number;
      centerY: number;
      startAngleRad: number;
      startRotationDeg: number;
      moved: boolean;
    }
  | {
      kind: 'marquee';
      pointerId: number;
      startClientX: number;
      startClientY: number;
      startCanvasX: number;
      startCanvasY: number;
      additive: boolean;
      initialSelectedIds: ReadonlySet<string>;
      itemAabbs: Array<{ id: string; aabb: ItemAabb }>;
      moved: boolean;
    }
  | {
      kind: 'draw';
      pointerId: number;
      pointerType: string;
      tool: BoardInkTool;
      strokeColor: string;
      strokeWidth: number;
      opacity: number;
      rawPoints: StrokePoint[];
      lastTime: number;
      lastPressure: number;
      startPt: { x: number; y: number };
      straightLinePt: { x: number; y: number } | null;
    }
  | {
      kind: 'erase';
      pointerId: number;
      prevCanvasPt: { x: number; y: number };
      erasedAny: boolean;
      undoPushed: boolean;
    }
  | {
      kind: 'lasso';
      pointerId: number;
      points: [number, number][];
      additive: boolean;
    }
  | {
      kind: 'pinch';
      pointerIds: [number, number];
      startDist: number;
      startCanvasMidX: number;
      startCanvasMidY: number;
      startZoom: number;
    };

export interface BoardGestureHost {
  viewport: HTMLElement;
  marqueeRect: HTMLElement;
  getBoard: () => Board | null;
  isLocked: () => boolean;
  getActiveTool: () => BoardActiveTool;
  isTouchDrawEnabled: () => boolean;
  getActiveInkPreset: () => InkPreset;
  isSpacePressed: () => boolean;
  getSelectedIds: () => ReadonlySet<string>;
  setSelectedIds: (next: Set<string>) => void;
  getEditingItemId: () => string | null;
  setEditingItemId: (id: string | null) => void;
  getEditingLinkLabelId: () => string | null;
  resetTextEditUndoPushed: () => void;
  commitActiveTextEdit: (skipItemId?: string) => boolean;
  getItemElement: (itemId: string) => HTMLElement | null;
  getItemMetrics: (item: BoardItem) => ItemMetrics;
  getItemAabb: (item: BoardItem) => ItemAabb;
  clientToCanvas: (clientX: number, clientY: number, board: Board) => { x: number; y: number };
  applyViewport: (board: Board) => void;
  snapValue: (v: number) => number;
  pushUndoSnapshot: (board: Board) => void;
  renderItems: () => void;
  syncSelectionClasses: () => void;
  updateSelectionOverlay: () => void;
  updateSelectionBar: () => void;
  renderLiveDrawOverlay: (
    board: Board,
    gesture: ActiveGesture | null,
    pt?: { x: number; y: number }
  ) => void;
  clearLiveCanvas: () => void;
  eraseStrokesAlongSegment: (
    board: Board,
    segA: { x: number; y: number },
    segB: { x: number; y: number },
    gesture: Extract<ActiveGesture, { kind: 'erase' }>
  ) => void;
  commitStrokeFromGesture: (
    board: Board,
    finished: Extract<ActiveGesture, { kind: 'draw' }>
  ) => void;
  commitLassoSelection: (
    board: Board,
    finished: Extract<ActiveGesture, { kind: 'lasso' }>
  ) => void;
  createTextItem: (x: number, y: number, initialContent: string, startEditing: boolean) => void;
  setLastCanvasCursor: (pt: { x: number; y: number }) => void;
  openContextMenuForTarget: (
    board: Board,
    clientX: number,
    clientY: number,
    target: HTMLElement | null
  ) => void;
  onBoardMutated: (board: Board, immediate?: boolean) => void;
  onIdleForSync?: (() => void) | undefined;
}

export class BoardGestureController {
  private readonly host: BoardGestureHost;
  private activeTouchPoints = new Map<number, { clientX: number; clientY: number }>();
  private longPressState: {
    timerId: number;
    pointerId: number;
    startClientX: number;
    startClientY: number;
  } | null = null;
  private gesture: ActiveGesture | null = null;

  constructor(host: BoardGestureHost) {
    this.host = host;
  }

  public isActive(): boolean {
    return this.gesture !== null;
  }

  public getActiveGesture(): ActiveGesture | null {
    return this.gesture;
  }

  public clearLongPressTimer(): void {
    if (this.longPressState) {
      window.clearTimeout(this.longPressState.timerId);
      this.longPressState = null;
    }
  }

  public reset(): void {
    if (this.gesture && 'pointerId' in this.gesture) {
      try {
        if (this.host.viewport.hasPointerCapture(this.gesture.pointerId)) {
          this.host.viewport.releasePointerCapture(this.gesture.pointerId);
        }
      } catch {
        // ignore if capture already released
      }
    }
    this.gesture = null;
    this.activeTouchPoints.clear();
    this.clearLongPressTimer();
    this.host.viewport.classList.remove('panning');
    this.host.marqueeRect.classList.add('hidden');
  }

  private startPinchGesture(board: Board): void {
    this.clearLongPressTimer();
    if (this.gesture && this.gesture.kind !== 'pinch') {
      const interrupted = this.gesture;
      try {
        if (this.host.viewport.hasPointerCapture(interrupted.pointerId)) {
          this.host.viewport.releasePointerCapture(interrupted.pointerId);
        }
      } catch {
        // ignore
      }
      this.host.clearLiveCanvas();
      this.host.marqueeRect.classList.add('hidden');
      this.host.viewport.classList.remove('panning');
      this.gesture = null;

      // Preserve already-applied edits before switching to two-finger pinch
      if (
        (interrupted.kind === 'move' && interrupted.moved) ||
        (interrupted.kind === 'resize' && interrupted.moved) ||
        (interrupted.kind === 'rotate' && interrupted.moved) ||
        (interrupted.kind === 'erase' && interrupted.erasedAny)
      ) {
        this.host.onBoardMutated(board, true);
        this.host.updateSelectionOverlay();
        this.host.updateSelectionBar();
      }
    }

    if (this.activeTouchPoints.size === 2) {
      const entries = Array.from(this.activeTouchPoints.entries());
      const [id1, p1] = entries[0]!;
      const [id2, p2] = entries[1]!;
      const rect = this.host.viewport.getBoundingClientRect();
      const midX = (p1.clientX + p2.clientX) * 0.5;
      const midY = (p1.clientY + p2.clientY) * 0.5;
      const dist = Math.max(12, Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY));
      this.gesture = {
        kind: 'pinch',
        pointerIds: [id1, id2],
        startDist: dist,
        startCanvasMidX: (midX - rect.left - board.viewport.panX) / board.viewport.zoom,
        startCanvasMidY: (midY - rect.top - board.viewport.panY) / board.viewport.zoom,
        startZoom: board.viewport.zoom,
      };
    }
  }

  private armTouchLongPress(e: PointerEvent, target: HTMLElement | null): void {
    this.clearLongPressTimer();
    const touchClientX = e.clientX;
    const touchClientY = e.clientY;
    const touchTarget = target;
    const touchPointerId = e.pointerId;
    const timerId = window.setTimeout(() => {
      const activeBoard = this.host.getBoard();
      if (!activeBoard || !this.longPressState || this.longPressState.pointerId !== touchPointerId) {
        return;
      }
      this.longPressState = null;
      if (
        this.gesture &&
        this.gesture.kind !== 'pinch' &&
        this.gesture.pointerId === touchPointerId
      ) {
        if (this.host.viewport.hasPointerCapture(touchPointerId)) {
          this.host.viewport.releasePointerCapture(touchPointerId);
        }
        this.host.viewport.classList.remove('panning');
        this.gesture = null;
      }
      this.host.openContextMenuForTarget(activeBoard, touchClientX, touchClientY, touchTarget);
    }, 520);
    this.longPressState = {
      timerId,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
    };
  }

  private startHandleGesture(e: PointerEvent, board: Board, handleEl: HTMLElement): boolean {
    const handle = handleEl.getAttribute('data-handle') as HandleDir | null;
    const singleId = Array.from(this.host.getSelectedIds())[0];
    const item = board.items.find((it) => it.id === singleId);
    if (!handle || !item) return false;

    e.preventDefault();
    e.stopPropagation();
    if (this.host.getEditingItemId() || this.host.getEditingLinkLabelId()) {
      this.host.commitActiveTextEdit(item.id);
      this.host.renderItems();
    }
    this.host.viewport.setPointerCapture(e.pointerId);
    const pt = this.host.clientToCanvas(e.clientX, e.clientY, board);
    const m = this.host.getItemMetrics(item);

    if (handle === 'rotate') {
      const cx = m.x + m.w / 2;
      const cy = m.y + m.h / 2;
      this.gesture = {
        kind: 'rotate',
        pointerId: e.pointerId,
        itemId: item.id,
        centerX: cx,
        centerY: cy,
        startAngleRad: Math.atan2(pt.y - cy, pt.x - cx),
        startRotationDeg: m.rotation,
        moved: false,
      };
    } else {
      this.gesture = {
        kind: 'resize',
        pointerId: e.pointerId,
        itemId: item.id,
        handle,
        startCanvasX: pt.x,
        startCanvasY: pt.y,
        startMetrics: m,
        aspectRatio: m.w / Math.max(1, m.h),
        preserveAspectByDefault: item.type === 'image' || item.type === 'stroke',
        moved: false,
      };
    }
    return true;
  }

  private startItemMoveGesture(
    e: PointerEvent,
    board: Board,
    itemEl: HTMLElement,
    target: HTMLElement | null
  ): boolean {
    const itemId = itemEl.getAttribute('data-board-item-id');
    const item = board.items.find((it) => it.id === itemId);
    if (!item) return false;

    e.preventDefault();
    const clickedTextInterior = Boolean(target?.closest('.board-text-view, .board-text-input'));
    const wasEditingThisItem = this.host.getEditingItemId() === item.id;
    const hadActiveEdit =
      this.host.getEditingItemId() !== null || this.host.getEditingLinkLabelId() !== null;

    this.host.commitActiveTextEdit(item.id);

    const selectedIds = this.host.getSelectedIds();
    if (e.shiftKey) {
      const next = new Set(selectedIds);
      if (next.has(item.id)) {
        next.delete(item.id);
      } else {
        next.add(item.id);
      }
      this.host.setSelectedIds(next);
    } else if (!selectedIds.has(item.id)) {
      this.host.setSelectedIds(new Set([item.id]));
    }

    const updatedSelectedIds = this.host.getSelectedIds();
    if (hadActiveEdit) {
      this.host.renderItems();
    } else {
      this.host.syncSelectionClasses();
    }
    this.host.updateSelectionBar();

    if (updatedSelectedIds.has(item.id)) {
      this.host.viewport.setPointerCapture(e.pointerId);
      const pt = this.host.clientToCanvas(e.clientX, e.clientY, board);
      const snapshots = new Map<
        string,
        { item: BoardItem; el: HTMLElement | null; x: number; y: number }
      >();
      for (const selId of updatedSelectedIds) {
        const selItem = board.items.find((it) => it.id === selId);
        if (selItem) {
          snapshots.set(selId, {
            item: selItem,
            el: this.host.getItemElement(selId),
            x: selItem.x,
            y: selItem.y,
          });
        }
      }
      this.gesture = {
        kind: 'move',
        pointerId: e.pointerId,
        startCanvasX: pt.x,
        startCanvasY: pt.y,
        moved: false,
        enterEditOnClick:
          item.type === 'text' &&
          clickedTextInterior &&
          !wasEditingThisItem &&
          !e.shiftKey &&
          updatedSelectedIds.size === 1,
        snapshots,
      };
    }
    return true;
  }

  public handlePointerDown(e: PointerEvent): void {
    const board = this.host.getBoard();
    if (!board) return;

    const target = e.target as HTMLElement | null;
    if (e.pointerType === 'touch') {
      this.activeTouchPoints.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
      if (this.activeTouchPoints.size >= 2) {
        this.startPinchGesture(board);
        return;
      }
    }

    const activeTool = this.host.getActiveTool();
    const touchDrawEnabled = this.host.isTouchDrawEnabled();

    if (
      target?.closest('a, [data-allow-external-url]') &&
      e.pointerType !== 'pen' &&
      activeTool === 'select'
    ) {
      return;
    }

    if (
      e.pointerType === 'touch' &&
      activeTool === 'select' &&
      !touchDrawEnabled &&
      !this.host.isLocked() &&
      !target?.closest('[data-handle], [data-board-textarea], [data-board-link-input]')
    ) {
      this.armTouchLongPress(e, target);
    }

    // Middle click or Space+Left click -> Pan
    if (e.button === 1 || (e.button === 0 && this.host.isSpacePressed())) {
      e.preventDefault();
      this.host.viewport.setPointerCapture(e.pointerId);
      this.host.viewport.classList.add('panning');
      this.gesture = {
        kind: 'pan',
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: board.viewport.panX,
        startPanY: board.viewport.panY,
      };
      return;
    }

    // Hardware stylus barrel eraser OR Eraser tool -> Erase strokes under pointer
    const isBarrelEraser =
      e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32) !== 0);
    if (isBarrelEraser || (e.button === 0 && activeTool === 'eraser')) {
      e.preventDefault();
      this.host.commitActiveTextEdit();
      this.host.viewport.setPointerCapture(e.pointerId);
      const pt = this.host.clientToCanvas(e.clientX, e.clientY, board);
      const eraseGesture: Extract<ActiveGesture, { kind: 'erase' }> = {
        kind: 'erase',
        pointerId: e.pointerId,
        prevCanvasPt: pt,
        erasedAny: false,
        undoPushed: false,
      };
      this.gesture = eraseGesture;
      this.host.eraseStrokesAlongSegment(board, pt, pt, eraseGesture);
      this.host.renderLiveDrawOverlay(board, this.gesture, pt);
      return;
    }

    if (e.button !== 0) return;

    // 1. Handle on single selected item
    const handleEl = activeTool === 'select' ? target?.closest<HTMLElement>('[data-handle]') : null;
    if (
      handleEl &&
      this.host.getSelectedIds().size === 1 &&
      this.startHandleGesture(e, board, handleEl)
    ) {
      return;
    }

    // 1b. Armed Lasso / Pen / Highlighter OR auto-detected stylus Pen input
    const isPenInput = e.pointerType === 'pen';
    const isTouchDraw = e.pointerType === 'touch' && touchDrawEnabled;
    const isArmedDrawTool = activeTool === 'pen' || activeTool === 'highlighter';
    if (activeTool === 'lasso') {
      e.preventDefault();
      this.host.commitActiveTextEdit();
      this.host.viewport.focus();
      this.host.viewport.setPointerCapture(e.pointerId);
      const pt = this.host.clientToCanvas(e.clientX, e.clientY, board);
      this.gesture = {
        kind: 'lasso',
        pointerId: e.pointerId,
        points: [[pt.x, pt.y]],
        additive: e.shiftKey,
      };
      this.host.renderLiveDrawOverlay(board, this.gesture);
      return;
    }

    if (isArmedDrawTool || isPenInput || isTouchDraw) {
      e.preventDefault();
      this.host.commitActiveTextEdit();
      this.host.viewport.focus();
      this.host.viewport.setPointerCapture(e.pointerId);
      const pt = this.host.clientToCanvas(e.clientX, e.clientY, board);
      const preset = this.host.getActiveInkPreset();
      const initialPressure = computePointPressure(e.pressure, e.pointerType, 0, 0, 16, 0.55);
      this.gesture = {
        kind: 'draw',
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        tool: preset.tool,
        strokeColor: preset.color,
        strokeWidth: preset.width,
        opacity: preset.opacity,
        rawPoints: [[pt.x, pt.y, initialPressure]],
        lastTime: performance.now(),
        lastPressure: initialPressure,
        startPt: { x: pt.x, y: pt.y },
        straightLinePt: null,
      };
      this.host.renderLiveDrawOverlay(board, this.gesture);
      return;
    }

    // 2. Clicking inside an actively edited textarea or link input
    if (
      (target instanceof HTMLTextAreaElement && target.hasAttribute('data-board-textarea')) ||
      (target instanceof HTMLInputElement && target.hasAttribute('data-board-link-input'))
    ) {
      return;
    }

    // 3. Clicking an existing board item (border selects/moves without entering edit; text interior enters edit on click)
    const itemEl = target?.closest<HTMLElement>('[data-board-item-id]');
    if (itemEl && this.startItemMoveGesture(e, board, itemEl, target)) {
      return;
    }

    // 4. Empty canvas click/drag -> touch pan (when Touch Draw is off) or marquee / click-to-type
    e.preventDefault();
    this.host.viewport.focus();
    this.host.viewport.setPointerCapture(e.pointerId);
    if (e.pointerType === 'touch' && !touchDrawEnabled) {
      this.host.viewport.classList.add('panning');
      this.gesture = {
        kind: 'pan',
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: board.viewport.panX,
        startPanY: board.viewport.panY,
      };
      return;
    }

    const pt = this.host.clientToCanvas(e.clientX, e.clientY, board);
    this.host.setLastCanvasCursor({ x: pt.x, y: pt.y });
    const itemAabbs = board.items.map((item) => ({
      id: item.id,
      aabb: this.host.getItemAabb(item),
    }));
    this.gesture = {
      kind: 'marquee',
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startCanvasX: pt.x,
      startCanvasY: pt.y,
      additive: e.shiftKey,
      initialSelectedIds: new Set(this.host.getSelectedIds()),
      itemAabbs,
      moved: false,
    };
  }

  private updatePinchGesture(
    board: Board,
    gesture: Extract<ActiveGesture, { kind: 'pinch' }>
  ): void {
    const p1 = this.activeTouchPoints.get(gesture.pointerIds[0]);
    const p2 = this.activeTouchPoints.get(gesture.pointerIds[1]);
    if (!p1 || !p2) return;

    const rect = this.host.viewport.getBoundingClientRect();
    const midX = (p1.clientX + p2.clientX) * 0.5;
    const midY = (p1.clientY + p2.clientY) * 0.5;
    const dist = Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY);
    const nextZoom = clamp(gesture.startZoom * (dist / gesture.startDist), MIN_ZOOM, MAX_ZOOM);
    board.viewport.zoom = nextZoom;
    board.viewport.panX = midX - rect.left - gesture.startCanvasMidX * nextZoom;
    board.viewport.panY = midY - rect.top - gesture.startCanvasMidY * nextZoom;
    this.host.applyViewport(board);
  }

  private updateDrawGesture(
    e: PointerEvent,
    board: Board,
    pt: { x: number; y: number },
    gesture: Extract<ActiveGesture, { kind: 'draw' }>
  ): void {
    if (e.shiftKey) {
      gesture.straightLinePt = { x: pt.x, y: pt.y };
      this.host.renderLiveDrawOverlay(board, gesture);
      return;
    }
    gesture.straightLinePt = null;
    const coalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
    const samples = coalesced.length > 0 ? coalesced : [e];
    const minDist = 0.65 / Math.max(MIN_ZOOM, board.viewport.zoom);
    const rect = this.host.viewport.getBoundingClientRect();
    const { panX, panY, zoom } = board.viewport;

    for (const ev of samples) {
      const evX = (ev.clientX - rect.left - panX) / zoom;
      const evY = (ev.clientY - rect.top - panY) / zoom;
      const last = gesture.rawPoints[gesture.rawPoints.length - 1]!;
      const dx = evX - last[0];
      const dy = evY - last[1];
      if (Math.hypot(dx, dy) < minDist) continue;
      const now = performance.now();
      const dt = Math.max(1, now - gesture.lastTime);
      const pressure = computePointPressure(
        ev.pressure,
        gesture.pointerType,
        dx,
        dy,
        dt,
        gesture.lastPressure
      );
      gesture.lastTime = now;
      gesture.lastPressure = pressure;
      gesture.rawPoints.push([evX, evY, pressure]);
    }
    this.host.renderLiveDrawOverlay(board, gesture);
  }

  private updateMoveGesture(
    e: PointerEvent,
    board: Board,
    pt: { x: number; y: number },
    gesture: Extract<ActiveGesture, { kind: 'move' }>
  ): void {
    const dx = pt.x - gesture.startCanvasX;
    const dy = pt.y - gesture.startCanvasY;
    if (!gesture.moved && Math.hypot(dx, dy) > 3) {
      gesture.moved = true;
      this.host.pushUndoSnapshot(board);
    }
    if (!gesture.moved) return;

    let adjDx = dx;
    let adjDy = dy;
    if (e.shiftKey) {
      if (Math.abs(dx) > Math.abs(dy)) adjDy = 0;
      else adjDx = 0;
    }

    for (const orig of gesture.snapshots.values()) {
      orig.item.x = this.host.snapValue(orig.x + adjDx);
      orig.item.y = this.host.snapValue(orig.y + adjDy);
      if (orig.el) {
        orig.el.style.left = `${orig.item.x}px`;
        orig.el.style.top = `${orig.item.y}px`;
      }
    }
    this.host.updateSelectionOverlay();
  }

  private updateResizeGesture(
    e: PointerEvent,
    board: Board,
    pt: { x: number; y: number },
    gesture: Extract<ActiveGesture, { kind: 'resize' }>
  ): void {
    const dx = pt.x - gesture.startCanvasX;
    const dy = pt.y - gesture.startCanvasY;
    if (!gesture.moved && Math.hypot(dx, dy) > 2) {
      gesture.moved = true;
      this.host.pushUndoSnapshot(board);
    }
    if (!gesture.moved) return;

    const item = board.items.find((it) => it.id === gesture.itemId);
    if (!item) return;

    const minW = item.type === 'stroke' ? 12 : item.type === 'image' ? 60 : 120;
    const minH = item.type === 'stroke' ? 12 : item.type === 'image' ? 45 : 40;
    const next = computeResizedItemRect({
      startMetrics: gesture.startMetrics,
      handle: gesture.handle,
      dx,
      dy,
      minW,
      minH,
      preserveAspect: gesture.preserveAspectByDefault && !e.shiftKey,
      aspectRatio: gesture.aspectRatio,
    });

    item.x = next.x;
    item.y = next.y;
    item.width = next.width;
    if (item.type === 'image' || item.type === 'stroke' || next.changedHeight) {
      item.height = next.height;
    }

    const el = this.host.getItemElement(item.id);
    if (el) {
      el.style.left = `${item.x}px`;
      el.style.top = `${item.y}px`;
      el.style.width = `${item.width}px`;
      if (item.height) el.style.height = `${item.height}px`;
    }
    this.host.updateSelectionOverlay();
  }

  private updateRotateGesture(
    e: PointerEvent,
    board: Board,
    pt: { x: number; y: number },
    gesture: Extract<ActiveGesture, { kind: 'rotate' }>
  ): void {
    const angleNow = Math.atan2(pt.y - gesture.centerY, pt.x - gesture.centerX);
    const deltaDeg = ((angleNow - gesture.startAngleRad) * 180) / Math.PI;
    if (!gesture.moved && Math.abs(deltaDeg) > 1) {
      gesture.moved = true;
      this.host.pushUndoSnapshot(board);
    }
    if (!gesture.moved) return;

    const item = board.items.find((it) => it.id === gesture.itemId);
    if (!item) return;

    let nextDeg = gesture.startRotationDeg + deltaDeg;
    if (e.shiftKey) {
      nextDeg = Math.round(nextDeg / 15) * 15;
    }
    item.rotation = normalizeAngleDeg(nextDeg);
    const el = this.host.getItemElement(item.id);
    if (el) {
      el.style.transform = `rotate(${item.rotation}deg)`;
    }
    this.host.updateSelectionOverlay();
    this.host.updateSelectionBar();
  }

  private updateMarqueeGesture(
    e: PointerEvent,
    pt: { x: number; y: number },
    gesture: Extract<ActiveGesture, { kind: 'marquee' }>
  ): void {
    const dist = Math.hypot(e.clientX - gesture.startClientX, e.clientY - gesture.startClientY);
    if (!gesture.moved && dist > 5) {
      gesture.moved = true;
      this.host.commitActiveTextEdit();
      this.host.marqueeRect.classList.remove('hidden');
    }
    if (!gesture.moved) return;

    const rect = this.host.viewport.getBoundingClientRect();
    const x1 = Math.min(gesture.startClientX, e.clientX) - rect.left;
    const y1 = Math.min(gesture.startClientY, e.clientY) - rect.top;
    const w = Math.abs(e.clientX - gesture.startClientX);
    const h = Math.abs(e.clientY - gesture.startClientY);
    this.host.marqueeRect.style.left = `${x1}px`;
    this.host.marqueeRect.style.top = `${y1}px`;
    this.host.marqueeRect.style.width = `${w}px`;
    this.host.marqueeRect.style.height = `${h}px`;

    const minCX = Math.min(gesture.startCanvasX, pt.x);
    const maxCX = Math.max(gesture.startCanvasX, pt.x);
    const minCY = Math.min(gesture.startCanvasY, pt.y);
    const maxCY = Math.max(gesture.startCanvasY, pt.y);

    const nextSel = gesture.additive ? new Set(gesture.initialSelectedIds) : new Set<string>();
    for (const entry of gesture.itemAabbs) {
      const { aabb } = entry;
      const overlaps =
        aabb.maxX >= minCX && aabb.minX <= maxCX && aabb.maxY >= minCY && aabb.minY <= maxCY;
      if (overlaps) nextSel.add(entry.id);
    }
    this.host.setSelectedIds(nextSel);
    this.host.syncSelectionClasses();
    this.host.updateSelectionBar();
  }

  public handlePointerMove(e: PointerEvent): void {
    const board = this.host.getBoard();
    if (!board) return;

    if (e.pointerType === 'touch' && this.activeTouchPoints.has(e.pointerId)) {
      this.activeTouchPoints.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
    }

    if (this.longPressState && this.longPressState.pointerId === e.pointerId) {
      if (
        Math.hypot(
          e.clientX - this.longPressState.startClientX,
          e.clientY - this.longPressState.startClientY
        ) > 6
      ) {
        this.clearLongPressTimer();
      }
    }

    if (this.gesture?.kind === 'pinch') {
      if (this.gesture.pointerIds.includes(e.pointerId)) {
        this.updatePinchGesture(board, this.gesture);
      }
      return;
    }

    if (!this.gesture || this.gesture.pointerId !== e.pointerId) return;

    if (this.gesture.kind === 'pan') {
      board.viewport.panX = this.gesture.startPanX + (e.clientX - this.gesture.startClientX);
      board.viewport.panY = this.gesture.startPanY + (e.clientY - this.gesture.startClientY);
      this.host.applyViewport(board);
      return;
    }

    const pt = this.host.clientToCanvas(e.clientX, e.clientY, board);

    switch (this.gesture.kind) {
      case 'draw':
        this.updateDrawGesture(e, board, pt, this.gesture);
        break;
      case 'erase':
        this.host.eraseStrokesAlongSegment(board, this.gesture.prevCanvasPt, pt, this.gesture);
        this.gesture.prevCanvasPt = pt;
        this.host.renderLiveDrawOverlay(board, this.gesture, pt);
        break;
      case 'lasso': {
        const last = this.gesture.points[this.gesture.points.length - 1];
        if (
          !last ||
          Math.hypot(pt.x - last[0], pt.y - last[1]) >= 3 / Math.max(MIN_ZOOM, board.viewport.zoom)
        ) {
          this.gesture.points.push([pt.x, pt.y]);
        }
        this.host.renderLiveDrawOverlay(board, this.gesture);
        break;
      }
      case 'move':
        this.updateMoveGesture(e, board, pt, this.gesture);
        break;
      case 'resize':
        this.updateResizeGesture(e, board, pt, this.gesture);
        break;
      case 'rotate':
        this.updateRotateGesture(e, board, pt, this.gesture);
        break;
      case 'marquee':
        this.updateMarqueeGesture(e, pt, this.gesture);
        break;
    }
  }

  public handlePointerFinish(e: PointerEvent): void {
    if (e.pointerType === 'touch') {
      this.activeTouchPoints.delete(e.pointerId);
    }
    if (this.longPressState && this.longPressState.pointerId === e.pointerId) {
      this.clearLongPressTimer();
    }

    const board = this.host.getBoard();
    if (!this.gesture) return;
    if (this.gesture.kind === 'pinch') {
      if (!this.gesture.pointerIds.includes(e.pointerId)) return;
      this.gesture = null;
      this.host.onIdleForSync?.();
      return;
    }
    if (this.gesture.pointerId !== e.pointerId) return;
    const finished = this.gesture;
    this.gesture = null;

    if (this.host.viewport.hasPointerCapture(e.pointerId)) {
      this.host.viewport.releasePointerCapture(e.pointerId);
    }
    this.host.viewport.classList.remove('panning');
    this.host.marqueeRect.classList.add('hidden');
    this.host.clearLiveCanvas();

    if (!board) return;

    switch (finished.kind) {
      case 'pan':
        break;
      case 'draw':
        if (e.type !== 'pointercancel' || e.pointerType !== 'touch') {
          this.host.commitStrokeFromGesture(board, finished);
        }
        break;
      case 'erase':
        if (finished.erasedAny) {
          this.host.onBoardMutated(board, true);
        }
        break;
      case 'lasso':
        if (e.type !== 'pointercancel') {
          this.host.commitLassoSelection(board, finished);
        }
        break;
      case 'marquee': {
        if (!finished.moved && e.type !== 'pointercancel') {
          // Deselect-before-create: clear active selection/edit first; if already clear, click anywhere to type!
          const selectedIds = this.host.getSelectedIds();
          const hadSelectionOrEdit =
            selectedIds.size > 0 ||
            this.host.getEditingItemId() !== null ||
            this.host.getEditingLinkLabelId() !== null;
          this.host.commitActiveTextEdit();
          this.host.setSelectedIds(new Set());
          this.host.renderItems();
          this.host.updateSelectionBar();

          if (!hadSelectionOrEdit) {
            this.host.createTextItem(finished.startCanvasX, finished.startCanvasY, '', true);
          }
        }
        break;
      }
      case 'move':
      case 'resize':
      case 'rotate':
        if (finished.moved) {
          this.host.onBoardMutated(board, true);
          this.host.updateSelectionOverlay();
          this.host.updateSelectionBar();
        } else if (
          finished.kind === 'move' &&
          finished.enterEditOnClick &&
          e.type !== 'pointercancel' &&
          this.host.getSelectedIds().size === 1
        ) {
          const singleId = Array.from(this.host.getSelectedIds())[0];
          const clickedItem = board.items.find((it) => it.id === singleId);
          if (clickedItem && clickedItem.type === 'text') {
            this.host.setEditingItemId(clickedItem.id);
            this.host.resetTextEditUndoPushed();
            this.host.renderItems();
            this.host.updateSelectionBar();
          }
        }
        break;
    }

    this.host.onIdleForSync?.();
  }
}
