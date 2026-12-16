/**
 * Crypsy — Free-Form Spatial Board Editor
 * Supports pannable/zoomable dot-grid canvas, click-anywhere text boxes,
 * move/resize/rotate/align transforms, clipboard image & link pasting,
 * drag-and-drop image insertion, and in-session undo/redo.
 */

import {
  type BoardClipboardHost,
  handleBoardPasteEvent,
  pasteFromBoardSystemClipboard,
} from './clipboard';
import {
  buildCanvasContextMenuEntries,
  buildItemContextMenuEntries,
} from './context-menu';
import {
  type ActiveGesture,
  BoardGestureController,
  type HandleDir,
} from './gestures';
import {
  type ItemMetrics,
  getRotatedRectAabb,
  normalizeAngleDeg,
} from './geometry';
import { BoardHistory, cloneBoardItems } from './history';
import { BoardInkToolbar } from './ink-toolbar';
import { BoardLiveCanvas } from './live-canvas';
import {
  type BoardItemCommands,
  alignBoardItemsInPlace,
  bringItemsToFrontInPlace,
  cloneItemsForPaste,
  reconcileDeletedItemIds,
  sendItemsToBackInPlace,
  summarizeBoardItemsForClipboard,
} from './ops';
import { renderBoardItemHtml } from './render';
import { BoardSelectionBar } from './selection-bar';
import { BoardViewportController, MIN_ZOOM } from './viewport';
import {
  type ContextMenuController,
  shouldBypassCustomContextMenu,
} from '../ui/context-menu';
import {
  type StrokePoint,
  lassoSelectsRect,
  lassoSelectsStroke,
  normalizeRawStroke,
  segmentHitsStroke,
} from './ink';
import { noteImageFromFile, noteImageFromUrl } from '../media';
import {
  BOARD_GRID_STYLE_LABELS,
  type Board,
  type BoardImageItem,
  type BoardItem,
  type BoardLinkItem,
  type BoardStrokeItem,
  type BoardTextAlign,
  type BoardTextItem,
  type NoteColor,
  type NoteImage,
} from '../types';
import {
  autoResizeTextarea,
  byId,
  createId,
  escapeHtml,
  isEditableElement,
  isExternalHttpUrl,
} from '../utils';

export interface BoardEditorHost {
  getBoard: () => Board | null;
  getSearchQuery: () => string;
  getAllTags: () => string[];
  contextMenu: ContextMenuController;
  isLocked: () => boolean;
  onAddTagToVault: (tag: string) => void;
  renderTagPopoverOptions: (
    container: HTMLElement,
    searchValue: string,
    selectedTags: string[],
    onToggleTag: (tag: string) => void
  ) => void;
  updateColorDots: (pickerEl: HTMLElement, activeColor: NoteColor) => void;
  onBoardMutated: (board: Board, immediate?: boolean) => void;
  onDeleteBoard: (boardId: string) => void;
  onCloseBoard: () => void;
  onIdleForSync?: () => void;
  onOpenLightbox: (src: string) => void;
  isExternalImageAllowed?: (url: string) => boolean;
  onAllowExternalUrl?: (url: string) => void;
}

const MAX_UNDO_HISTORY = 40;

function createItemId(): string {
  return createId('bi');
}

export class BoardEditorController {
  private readonly host: BoardEditorHost;
  private readonly els = {
    backdrop: byId('boardEditorBackdrop'),
    shell: byId('boardEditorShell'),
    closeBtn: byId<HTMLButtonElement>('boardCloseBtn'),
    titleInput: byId<HTMLInputElement>('boardTitleInput'),
    pinBtn: byId<HTMLButtonElement>('boardPinBtn'),
    tagBtn: byId<HTMLButtonElement>('boardTagBtn'),
    tagPopover: byId('boardTagPopover'),
    tagSearch: byId<HTMLInputElement>('boardTagSearch'),
    tagOptions: byId('boardTagOptions'),
    tagsRow: byId('boardTagsRow'),
    colorPicker: byId('boardColorPicker'),
    addTextBtn: byId<HTMLButtonElement>('boardAddTextBtn'),
    addImageBtn: byId<HTMLButtonElement>('boardAddImageBtn'),
    imagePopover: byId('boardImagePopover'),
    uploadImageBtn: byId<HTMLButtonElement>('boardUploadImageBtn'),
    imageFileInput: byId<HTMLInputElement>('boardImageFileInput'),
    imageUrlInput: byId<HTMLInputElement>('boardImageUrlInput'),
    confirmImageUrlBtn: byId<HTMLButtonElement>('boardConfirmImageUrlBtn'),
    imageStatus: byId('boardImageStatus'),
    addLinkBtn: byId<HTMLButtonElement>('boardAddLinkBtn'),
    linkPopover: byId('boardLinkPopover'),
    linkUrlInput: byId<HTMLInputElement>('boardLinkUrlInput'),
    linkLabelInput: byId<HTMLInputElement>('boardLinkLabelInput'),
    linkError: byId('boardLinkError'),
    confirmLinkBtn: byId<HTMLButtonElement>('boardConfirmLinkBtn'),
    undoBtn: byId<HTMLButtonElement>('boardUndoBtn'),
    redoBtn: byId<HTMLButtonElement>('boardRedoBtn'),
    snapBtn: byId<HTMLButtonElement>('boardSnapBtn'),
    paperBtn: byId<HTMLButtonElement>('boardPaperBtn'),
    zoomOutBtn: byId<HTMLButtonElement>('boardZoomOutBtn'),
    zoomResetBtn: byId<HTMLButtonElement>('boardZoomResetBtn'),
    zoomInBtn: byId<HTMLButtonElement>('boardZoomInBtn'),
    fitBtn: byId<HTMLButtonElement>('boardFitBtn'),
    deleteBtn: byId<HTMLButtonElement>('boardDeleteBtn'),

    viewport: byId('boardCanvasViewport'),
    world: byId('boardCanvasWorld'),
    itemsLayer: byId('boardItemsLayer'),
    selectionOverlay: byId('boardSelectionOverlay'),
    inkLiveCanvas: byId<HTMLCanvasElement>('boardInkLiveCanvas'),
    marqueeRect: byId('boardMarqueeRect'),
    canvasHint: byId('boardCanvasHint'),
  };

  private selectedIds = new Set<string>();
  private editingItemId: string | null = null;
  private editingLinkLabelId: string | null = null;
  private textEditUndoPushed = false;
  private snapToGrid = false;
  private spacePressed = false;
  private lastCanvasCursor: { x: number; y: number } | null = null;
  private isRenderingItems = false;
  private overlayRenderedKey: string | null = null;
  private readonly history = new BoardHistory(MAX_UNDO_HISTORY);
  private readonly liveCanvas: BoardLiveCanvas;
  private readonly inkToolbar: BoardInkToolbar;
  private readonly selectionBar: BoardSelectionBar;
  private readonly viewportCtrl: BoardViewportController;
  private readonly gestures: BoardGestureController;
  private readonly itemCommands: BoardItemCommands;
  private copiedItems: BoardItem[] = [];
  private lastCopiedSummary = '';
  private copiedToOsClipboard = false;
  private hintResetTimer: number | null = null;
  private readonly defaultCanvasHint: string;

  constructor(host: BoardEditorHost) {
    this.host = host;
    this.defaultCanvasHint =
      this.els.canvasHint?.textContent?.trim() ||
      'Click anywhere to type • Draw directly with stylus or Pen tool • Drag border to move • Ctrl+V to paste image or link';
    this.liveCanvas = new BoardLiveCanvas(this.els.inkLiveCanvas, this.els.viewport);
    this.inkToolbar = new BoardInkToolbar({
      viewport: this.els.viewport,
      onBeforeToolChange: () => {
        this.commitActiveTextEdit();
        this.renderItems();
      },
      onCloseAllPopovers: () => this.closePopovers(),
      onShowHint: (msg) => this.showTransientHint(msg),
    });
    this.itemCommands = {
      toggleBold: () => this.toggleSelectedBold(),
      toggleItalic: () => this.toggleSelectedItalic(),
      setTextAlign: (align) => this.setSelectedTextAlign(align),
      adjustStrokeWidth: (delta) => this.adjustSelectedStrokeWidth(delta),
      setColor: (color) => this.setSelectedColor(color),
      rotateBy: (deg) => this.rotateSelectedBy(deg),
      resetRotation: () => this.resetSelectedRotation(),
      align: (axis) => this.alignSelectedItems(axis),
      bringToFront: () => this.bringSelectedToFront(),
      sendToBack: () => this.sendSelectedToBack(),
      duplicate: () => this.duplicateSelected(),
      deleteSelected: () => this.deleteSelected(),
    };
    this.selectionBar = new BoardSelectionBar({
      ...this.itemCommands,
      updateColorDots: (pickerEl, color) => this.host.updateColorDots(pickerEl, color),
      adjustFontSize: (delta) =>
        this.mutateSelectedTextItems((it) => {
          it.fontSize = Math.max(11, Math.min(48, (it.fontSize || 15) + delta));
        }),
      setStrokeColor: (color) => this.setSelectedStrokeColor(color),
    });
    this.viewportCtrl = new BoardViewportController({
      viewport: this.els.viewport,
      world: this.els.world,
      paperBtn: this.els.paperBtn,
      zoomResetBtn: this.els.zoomResetBtn,
    });
    this.gestures = new BoardGestureController({
      viewport: this.els.viewport,
      marqueeRect: this.els.marqueeRect,
      getBoard: () => this.host.getBoard(),
      isLocked: () => this.host.isLocked(),
      getActiveTool: () => this.inkToolbar.getActiveTool(),
      isTouchDrawEnabled: () => this.inkToolbar.isTouchDrawEnabled(),
      getActiveInkPreset: () => this.inkToolbar.getActivePreset(),
      isSpacePressed: () => this.spacePressed,
      getSelectedIds: () => this.selectedIds,
      setSelectedIds: (next) => {
        this.selectedIds = next;
      },
      getEditingItemId: () => this.editingItemId,
      setEditingItemId: (id) => {
        this.editingItemId = id;
      },
      getEditingLinkLabelId: () => this.editingLinkLabelId,
      resetTextEditUndoPushed: () => {
        this.textEditUndoPushed = false;
      },
      commitActiveTextEdit: (skipItemId) => this.commitActiveTextEdit(skipItemId),
      getItemElement: (itemId) => this.getItemElement(itemId),
      getItemMetrics: (item) => this.getItemMetrics(item),
      getItemAabb: (item) => this.getItemAabb(item),
      clientToCanvas: (clientX, clientY, board) => this.clientToCanvas(clientX, clientY, board),
      applyViewport: (board) => this.applyViewport(board),
      snapValue: (v) => this.snapValue(v),
      pushUndoSnapshot: (board) => this.pushUndoSnapshot(board),
      renderItems: () => this.renderItems(),
      syncSelectionClasses: () => this.syncSelectionClasses(),
      updateSelectionOverlay: () => this.updateSelectionOverlay(),
      updateSelectionBar: () => this.updateSelectionBar(),
      renderLiveDrawOverlay: (board, gesture, pt) => this.renderLiveDrawOverlay(board, gesture, pt),
      clearLiveCanvas: () => this.clearLiveCanvas(),
      eraseStrokesAlongSegment: (board, segA, segB, gesture) =>
        this.eraseStrokesAlongSegment(board, segA, segB, gesture),
      commitStrokeFromGesture: (board, finished) => this.commitStrokeFromGesture(board, finished),
      commitLassoSelection: (board, finished) => this.commitLassoSelection(board, finished),
      createTextItem: (x, y, initialContent, startEditing) =>
        this.createTextItem(x, y, initialContent, startEditing),
      setLastCanvasCursor: (pt) => {
        this.lastCanvasCursor = pt;
      },
      openContextMenuForTarget: (board, clientX, clientY, target) =>
        this.openContextMenuForTarget(board, clientX, clientY, target),
      onBoardMutated: (board, immediate) => this.host.onBoardMutated(board, immediate),
      onIdleForSync: this.host.onIdleForSync,
    });
    this.bindEvents();
  }

  public isOpen(): boolean {
    return !this.els.backdrop.classList.contains('hidden');
  }

  public isGestureActive(): boolean {
    return this.gestures.isActive();
  }

  public isEditingText(): boolean {
    return this.editingItemId !== null || this.editingLinkLabelId !== null;
  }

  private openContextMenuForTarget(
    board: Board,
    clientX: number,
    clientY: number,
    target: HTMLElement | null
  ): void {
    this.closePopovers();
    let itemEl = target?.closest<HTMLElement>('[data-board-item-id]') ?? null;
    if (!itemEl && target?.closest('#boardSelectionOverlay') && this.selectedIds.size === 1) {
      const onlyId = Array.from(this.selectedIds)[0];
      itemEl = onlyId ? this.getItemElement(onlyId) : null;
    }

    const pt = this.clientToCanvas(clientX, clientY, board);
    if (itemEl) {
      const itemId = itemEl.getAttribute('data-board-item-id');
      const item = board.items.find((it) => it.id === itemId);
      if (item) {
        this.commitActiveTextEdit(item.id);
        if (!this.selectedIds.has(item.id)) {
          this.selectedIds = new Set([item.id]);
        }
        this.renderItems();
        this.updateSelectionBar();
        this.openItemContextMenu(clientX, clientY, board);
        return;
      }
    }

    this.lastCanvasCursor = { x: pt.x, y: pt.y };
    this.commitActiveTextEdit();
    this.selectedIds.clear();
    this.renderItems();
    this.updateSelectionBar();
    this.openCanvasContextMenu(clientX, clientY, board, pt);
  }

  private resetSessionState(): void {
    if (this.hintResetTimer !== null) {
      window.clearTimeout(this.hintResetTimer);
      this.hintResetTimer = null;
    }
    if (this.els.canvasHint) {
      this.els.canvasHint.textContent = this.defaultCanvasHint;
    }
    this.gestures.reset();
    this.selectedIds.clear();
    this.editingItemId = null;
    this.editingLinkLabelId = null;
    this.textEditUndoPushed = false;
    this.overlayRenderedKey = null;
    this.spacePressed = false;
    this.lastCanvasCursor = null;
    this.history.clear();
    this.clearLiveCanvas();
    this.els.viewport.classList.remove('space-pan');
    this.host.contextMenu.close();
    this.closePopovers();
  }

  public open(board: Board): void {
    this.resetSessionState();

    this.els.titleInput.value = board.title;
    this.els.shell.setAttribute('data-color', board.color || 'default');
    this.els.pinBtn.classList.toggle('active', board.pinned);
    this.host.updateColorDots(this.els.colorPicker, board.color || 'default');

    this.els.backdrop.classList.remove('hidden');
    this.renderBoardMeta(board);
    this.inkToolbar.updateUi();
    this.applyViewport(board);
    this.renderItems();
    this.updateSelectionBar();
    this.updateHistoryButtons();
    this.els.viewport.focus();
  }

  public close(): void {
    this.commitActiveTextEdit();
    this.resetSessionState();
    this.els.itemsLayer.innerHTML = '';
    this.els.selectionOverlay.innerHTML = '';
    this.els.titleInput.value = '';
    this.els.tagsRow.innerHTML = '';
    this.updateHistoryButtons();
    this.selectionBar.hide();
    this.els.backdrop.classList.add('hidden');
    this.host.onCloseBoard();
  }

  /**
   * Commits any active text-box or link-label edit into the board model before lock/save.
   * Mutates in-memory board state ONLY (does not start persistence or flush external updates).
   */
  public commitPendingEdits(): boolean {
    if (!this.isOpen()) return false;
    return this.commitActiveTextEdit(undefined, { silent: true });
  }

  /**
   * Clears all decrypted board snapshots, clipboard copies, and DOM nodes from memory on lock.
   */
  public consumeCopiedToOsClipboard(): boolean {
    const had = this.copiedToOsClipboard;
    this.copiedToOsClipboard = false;
    return had;
  }

  public clearSensitiveMemory(): void {
    this.copiedItems = [];
    this.lastCopiedSummary = '';
    this.copiedToOsClipboard = false;
    this.resetSessionState();
    this.els.itemsLayer.innerHTML = '';
    this.els.selectionOverlay.innerHTML = '';
    this.els.titleInput.value = '';
    this.els.tagsRow.innerHTML = '';
    this.els.tagSearch.value = '';
    this.els.tagOptions.innerHTML = '';
    this.els.imageUrlInput.value = '';
    this.els.imageStatus.textContent = '';
    this.els.linkUrlInput.value = '';
    this.els.linkLabelInput.value = '';
    this.els.linkError.textContent = '';
    this.updateHistoryButtons();
    this.selectionBar.hide();
    this.els.backdrop.classList.add('hidden');
  }

  public refreshFromExternal(): void {
    if (!this.isOpen() || this.gestures.isActive() || this.editingItemId || this.editingLinkLabelId) return;
    const board = this.host.getBoard();
    if (!board) {
      this.close();
      return;
    }
    // Clear pre-sync undo history so Ctrl+Z never reverts a synced remote update
    this.history.clear();
    this.updateHistoryButtons();
    const validIds = new Set(board.items.map((it) => it.id));
    for (const id of Array.from(this.selectedIds)) {
      if (!validIds.has(id)) this.selectedIds.delete(id);
    }
    this.els.titleInput.value = board.title;
    this.els.shell.setAttribute('data-color', board.color || 'default');
    this.els.pinBtn.classList.toggle('active', board.pinned);
    this.host.updateColorDots(this.els.colorPicker, board.color || 'default');
    this.renderBoardMeta(board);
    this.applyViewport(board);
    this.renderItems();
    this.updateSelectionBar();
  }

  /**
   * Handles Escape key precedence inside the Board Editor. Returns true if consumed.
   */
  public handleEscapeKey(): boolean {
    if (!this.isOpen()) return false;

    if (
      !this.els.tagPopover.classList.contains('hidden') ||
      !this.els.imagePopover.classList.contains('hidden') ||
      !this.els.linkPopover.classList.contains('hidden') ||
      this.inkToolbar.isPopoverOpen()
    ) {
      this.closePopovers();
      return true;
    }

    if (this.editingItemId || this.editingLinkLabelId) {
      this.commitActiveTextEdit();
      this.renderItems();
      this.updateSelectionBar();
      return true;
    }

    if (this.selectedIds.size > 0) {
      this.selectedIds.clear();
      this.renderItems();
      this.updateSelectionBar();
      return true;
    }

    if (this.inkToolbar.getActiveTool() !== 'select') {
      this.inkToolbar.setActiveTool('select');
      return true;
    }

    this.close();
    return true;
  }

  /**
   * Handles keyboard shortcuts (Delete, Ctrl+Z/Y, Ctrl+D) when Board Editor is open.
   */
  public handleKeyDown(e: KeyboardEvent): boolean {
    if (!this.isOpen()) return false;

    if (e.code === 'Space' && !isEditableElement(document.activeElement)) {
      if (!this.spacePressed) {
        this.spacePressed = true;
        this.els.viewport.classList.add('space-pan');
      }
      e.preventDefault();
      return true;
    }

    const editingText = isEditableElement(document.activeElement);
    if (editingText) return false;

    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
      e.preventDefault();
      this.undo();
      return true;
    }
    if ((mod && e.key.toLowerCase() === 'y') || (mod && e.shiftKey && e.key.toLowerCase() === 'z')) {
      e.preventDefault();
      this.redo();
      return true;
    }
    if (mod && e.key.toLowerCase() === 'd' && this.selectedIds.size > 0) {
      e.preventDefault();
      this.duplicateSelected();
      return true;
    }
    if (mod && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      this.selectAll();
      return true;
    }
    if (mod && e.key.toLowerCase() === 'c' && this.selectedIds.size > 0) {
      e.preventDefault();
      this.copySelected();
      return true;
    }
    if (mod && e.key.toLowerCase() === 'x' && this.selectedIds.size > 0) {
      e.preventDefault();
      this.cutSelected();
      return true;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && this.selectedIds.size > 0) {
      e.preventDefault();
      this.deleteSelected();
      return true;
    }

    return false;
  }

  public handleKeyUp(e: KeyboardEvent): void {
    if (e.code === 'Space' && this.spacePressed) {
      this.spacePressed = false;
      this.els.viewport.classList.remove('space-pan');
    }
  }

  private getClipboardHost(): BoardClipboardHost {
    return {
      getInsertCanvasPoint: (b) => this.getInsertCanvasPoint(b),
      isEditingItemText: () => Boolean(this.editingItemId || this.editingLinkLabelId),
      hasCopiedItems: () => this.copiedItems.length > 0,
      getLastCopiedSummary: () => this.lastCopiedSummary,
      pasteCopiedItemsAt: (b, x, y) => this.pasteCopiedItemsAt(b, x, y),
      insertImageItem: (img, x, y) => this.insertImageItem(img, x, y),
      insertLinkItem: (url, label, x, y) => this.insertLinkItem(url, label, x, y),
      createTextItem: (x, y, content, startEditing) =>
        this.createTextItem(x, y, content, startEditing),
      showTransientHint: (msg) => this.showTransientHint(msg),
    };
  }

  /**
   * Handles clipboard paste (images, image URLs, web links) onto the open Board canvas.
   */
  public async handlePaste(e: ClipboardEvent): Promise<boolean> {
    if (!this.isOpen()) return false;
    const board = this.host.getBoard();
    if (!board) return false;

    const active = document.activeElement;
    if (
      active === this.els.titleInput ||
      active === this.els.tagSearch ||
      active === this.els.imageUrlInput ||
      active === this.els.linkUrlInput ||
      active === this.els.linkLabelInput
    ) {
      return false;
    }

    return handleBoardPasteEvent(e, board, this.getClipboardHost());
  }

  private closePopovers(): void {
    this.els.tagPopover.classList.add('hidden');
    this.els.imagePopover.classList.add('hidden');
    this.els.linkPopover.classList.add('hidden');
    this.inkToolbar.closePopover();
    this.els.linkError.classList.add('hidden');
  }

  private cycleBoardGridStyle(): void {
    const board = this.host.getBoard();
    if (!board) return;
    this.viewportCtrl.cycleBoardGridStyle(board);
    this.host.onBoardMutated(board, true);
  }

  private clearLiveCanvas(): void {
    this.liveCanvas.clear();
  }

  private renderLiveDrawOverlay(
    board: Board,
    gesture: ActiveGesture | null = this.gestures.getActiveGesture(),
    pt?: { x: number; y: number }
  ): void {
    if (!gesture) return;

    if (gesture.kind === 'draw') {
      const pts: StrokePoint[] = gesture.straightLinePt
        ? [
            [gesture.startPt.x, gesture.startPt.y, 0.58],
            [gesture.straightLinePt.x, gesture.straightLinePt.y, 0.58],
          ]
        : gesture.rawPoints;
      this.liveCanvas.renderDrawStroke(
        board,
        pts,
        gesture.tool,
        gesture.strokeColor,
        gesture.strokeWidth,
        gesture.opacity
      );
    } else if (gesture.kind === 'erase' && pt) {
      this.liveCanvas.renderEraserCursor(board, pt);
    } else if (gesture.kind === 'lasso' && gesture.points.length >= 2) {
      this.liveCanvas.renderLassoPolygon(board, gesture.points);
    }
  }

  private eraseStrokesAlongSegment(
    board: Board,
    segA: { x: number; y: number },
    segB: { x: number; y: number },
    gesture: Extract<ActiveGesture, { kind: 'erase' }>
  ): void {
    const hitRadius = 10 / Math.max(MIN_ZOOM, board.viewport.zoom);
    const hitIds: string[] = [];
    for (const item of board.items) {
      if (item.type !== 'stroke') continue;
      const m = this.getItemMetrics(item);
      if (segmentHitsStroke(item, m.w, m.h, segA.x, segA.y, segB.x, segB.y, hitRadius)) {
        hitIds.push(item.id);
      }
    }
    if (hitIds.length === 0) return;

    if (!gesture.undoPushed) {
      this.pushUndoSnapshot(board);
      gesture.undoPushed = true;
    }
    const hitSet = new Set(hitIds);
    const now = Date.now();
    board.deletedItemIds = board.deletedItemIds ?? {};
    for (const id of hitIds) {
      board.deletedItemIds[id] = now;
      this.selectedIds.delete(id);
      this.getItemElement(id)?.remove();
    }
    board.items = board.items.filter((it) => !hitSet.has(it.id));
    gesture.erasedAny = true;
    this.updateSelectionOverlay();
    this.updateSelectionBar();
  }

  private commitStrokeFromGesture(
    board: Board,
    finished: Extract<ActiveGesture, { kind: 'draw' }>
  ): void {
    const sourcePts: StrokePoint[] = finished.straightLinePt
      ? [
          [finished.startPt.x, finished.startPt.y, 0.58],
          [finished.straightLinePt.x, finished.straightLinePt.y, 0.58],
        ]
      : finished.rawPoints;
    if (sourcePts.length === 0) return;

    const norm = normalizeRawStroke(sourcePts, finished.tool, finished.strokeWidth);
    const strokeItem: BoardStrokeItem = {
      id: createItemId(),
      type: 'stroke',
      tool: finished.tool,
      strokeColor: finished.strokeColor,
      strokeWidth: finished.strokeWidth,
      opacity: finished.opacity,
      x: norm.x,
      y: norm.y,
      width: norm.width,
      height: norm.height,
      sourceWidth: norm.sourceWidth,
      sourceHeight: norm.sourceHeight,
      rotation: 0,
      zIndex: this.nextZIndex(board),
      points: norm.points,
    };

    this.pushUndoSnapshot(board);
    board.items.push(strokeItem);
    const strokeHtml = renderBoardItemHtml(strokeItem, this.host.getSearchQuery(), {
      selected: false,
      editingText: false,
      editingLinkLabel: false,
      allowExternalUrl: this.host.isExternalImageAllowed,
    });
    this.els.itemsLayer.insertAdjacentHTML('beforeend', strokeHtml);
    this.host.onBoardMutated(board, false);
  }

  private commitLassoSelection(
    board: Board,
    finished: Extract<ActiveGesture, { kind: 'lasso' }>
  ): void {
    const poly = finished.points;
    let perimeter = 0;
    for (let i = 1; i < poly.length; i++) {
      perimeter += Math.hypot(poly[i]![0] - poly[i - 1]![0], poly[i]![1] - poly[i - 1]![1]);
    }
    if (poly.length < 3 || perimeter < 12) {
      if (!finished.additive) {
        this.selectedIds.clear();
        this.renderItems();
        this.updateSelectionBar();
      }
      return;
    }

    const nextSel = finished.additive ? new Set(this.selectedIds) : new Set<string>();
    for (const item of board.items) {
      const m = this.getItemMetrics(item);
      if (item.type === 'stroke') {
        if (lassoSelectsStroke(item, m.w, m.h, poly)) {
          nextSel.add(item.id);
        }
      } else if (lassoSelectsRect(m.x, m.y, m.w, m.h, m.rotation, poly)) {
        nextSel.add(item.id);
      }
    }
    this.selectedIds = nextSel;
    this.renderItems();
    this.updateSelectionBar();
  }

  private clientToCanvas(clientX: number, clientY: number, board: Board): { x: number; y: number } {
    return this.viewportCtrl.clientToCanvas(clientX, clientY, board);
  }

  private getViewportCenterCanvas(board: Board): { x: number; y: number } {
    return this.viewportCtrl.getViewportCenterCanvas(board);
  }

  private getInsertCanvasPoint(board: Board): { x: number; y: number } {
    if (this.lastCanvasCursor) {
      return { ...this.lastCanvasCursor };
    }
    const center = this.getViewportCenterCanvas(board);
    return { x: Math.round(center.x - 110), y: Math.round(center.y - 40) };
  }

  private snapValue(v: number): number {
    return this.viewportCtrl.snapValue(v, this.snapToGrid);
  }

  private nextZIndex(board: Board): number {
    return board.items.reduce((max, item) => Math.max(max, item.zIndex || 0), 0) + 1;
  }

  private pushUndoSnapshot(board: Board): void {
    this.history.push(board.items);
    this.updateHistoryButtons();
  }

  private applyHistoryStep(direction: 'undo' | 'redo'): void {
    const board = this.host.getBoard();
    if (!board) return;
    this.commitActiveTextEdit();
    const previousItems = board.items;
    const nextItems =
      direction === 'undo'
        ? this.history.undo(previousItems)
        : this.history.redo(previousItems);
    if (!nextItems) return;
    reconcileDeletedItemIds(board, previousItems, nextItems);
    board.items = nextItems;
    this.selectedIds.clear();
    this.editingItemId = null;
    this.editingLinkLabelId = null;
    this.textEditUndoPushed = false;
    this.renderItems();
    this.updateSelectionBar();
    this.updateHistoryButtons();
    this.host.onBoardMutated(board, true);
  }

  private undo(): void {
    this.applyHistoryStep('undo');
  }

  private redo(): void {
    this.applyHistoryStep('redo');
  }

  private updateHistoryButtons(): void {
    this.els.undoBtn.disabled = !this.history.canUndo();
    this.els.redoBtn.disabled = !this.history.canRedo();
  }

  private applyViewport(board: Board): void {
    this.viewportCtrl.applyViewport(board);
  }

  private setZoomAroundClientPoint(nextZoomRaw: number, clientX?: number, clientY?: number): void {
    const board = this.host.getBoard();
    if (!board) return;
    this.viewportCtrl.setZoomAroundClientPoint(board, nextZoomRaw, clientX, clientY);
  }

  private fitBoardToView(): void {
    const board = this.host.getBoard();
    if (!board) return;
    this.viewportCtrl.fitBoardToView(board, (item) => this.getItemAabb(item));
  }

  private renderBoardMeta(board: Board): void {
    this.els.tagsRow.innerHTML = board.tags
      .map(
        (t) => `
      <span class="tag-chip">
        #${escapeHtml(t)}
        <button type="button" class="tag-chip-remove" data-remove-board-tag="${escapeHtml(t)}">&times;</button>
      </span>
    `
      )
      .join('');
  }

  private getItemElement(itemId: string): HTMLElement | null {
    return this.els.itemsLayer.querySelector<HTMLElement>(`[data-board-item-id="${CSS.escape(itemId)}"]`);
  }

  private getItemMetrics(item: BoardItem): ItemMetrics {
    const el = this.getItemElement(item.id);
    const fallbackH = item.type === 'stroke' ? item.sourceHeight : 80;
    const w = el && el.offsetWidth > 0 ? el.offsetWidth : item.width || 220;
    const h = el && el.offsetHeight > 0 ? el.offsetHeight : item.height || fallbackH;
    return {
      x: item.x,
      y: item.y,
      w,
      h,
      rotation: item.rotation || 0,
    };
  }

  private getItemAabb(item: BoardItem): { minX: number; minY: number; maxX: number; maxY: number } {
    const { x, y, w, h, rotation } = this.getItemMetrics(item);
    return getRotatedRectAabb(x, y, w, h, rotation);
  }

  private renderItems(): void {
    const board = this.host.getBoard();
    if (!board) {
      this.els.itemsLayer.innerHTML = '';
      this.updateSelectionOverlay();
      return;
    }

    const existingTa = this.editingItemId
      ? this.els.itemsLayer.querySelector<HTMLTextAreaElement>(
          `[data-board-textarea="${CSS.escape(this.editingItemId)}"]`
        )
      : null;
    const preservedSelection =
      existingTa && document.activeElement === existingTa
        ? {
            start: existingTa.selectionStart ?? existingTa.value.length,
            end: existingTa.selectionEnd ?? existingTa.value.length,
          }
        : null;

    const query = this.host.getSearchQuery();
    const sorted = [...board.items].sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));

    this.isRenderingItems = true;
    try {
      this.els.itemsLayer.innerHTML = sorted
        .map((item) =>
          renderBoardItemHtml(item, query, {
            selected: this.selectedIds.has(item.id),
            editingText: this.editingItemId === item.id,
            editingLinkLabel: this.editingLinkLabelId === item.id,
            allowExternalUrl: this.host.isExternalImageAllowed,
          })
        )
        .join('');
    } finally {
      this.isRenderingItems = false;
    }

    if (this.editingItemId) {
      const ta = this.els.itemsLayer.querySelector<HTMLTextAreaElement>(
        `[data-board-textarea="${CSS.escape(this.editingItemId)}"]`
      );
      if (ta) {
        autoResizeTextarea(ta, 40);
        ta.focus();
        const len = ta.value.length;
        if (preservedSelection) {
          ta.setSelectionRange(
            Math.min(len, preservedSelection.start),
            Math.min(len, preservedSelection.end)
          );
        } else {
          ta.setSelectionRange(len, len);
        }
      }
    }

    if (this.editingLinkLabelId) {
      const inp = this.els.itemsLayer.querySelector<HTMLInputElement>(
        `[data-board-link-input="${CSS.escape(this.editingLinkLabelId)}"]`
      );
      if (inp) {
        inp.focus();
        inp.select();
      }
    }

    this.updateSelectionOverlay();
  }

  private syncSelectionClasses(): void {
    this.els.itemsLayer.querySelectorAll<HTMLElement>('[data-board-item-id]').forEach((el) => {
      const id = el.getAttribute('data-board-item-id');
      el.classList.toggle('selected', Boolean(id && this.selectedIds.has(id)));
    });
    this.updateSelectionOverlay();
  }

  private updateSelectionOverlay(): void {
    const board = this.host.getBoard();
    if (!board || this.selectedIds.size !== 1) {
      this.els.selectionOverlay.classList.add('hidden');
      this.els.selectionOverlay.innerHTML = '';
      this.overlayRenderedKey = null;
      return;
    }

    const singleId = Array.from(this.selectedIds)[0];
    const item = board.items.find((it) => it.id === singleId);
    if (!item) {
      this.els.selectionOverlay.classList.add('hidden');
      this.els.selectionOverlay.innerHTML = '';
      this.overlayRenderedKey = null;
      return;
    }

    const m = this.getItemMetrics(item);
    this.els.selectionOverlay.classList.remove('hidden');
    this.els.selectionOverlay.style.left = `${m.x}px`;
    this.els.selectionOverlay.style.top = `${m.y}px`;
    this.els.selectionOverlay.style.width = `${m.w}px`;
    this.els.selectionOverlay.style.height = `${m.h}px`;
    this.els.selectionOverlay.style.transform = `rotate(${m.rotation}deg)`;

    const handleGroup = item.type === 'image' || item.type === 'stroke' ? '4' : '6';
    const key = `${item.id}:${handleGroup}`;
    if (this.overlayRenderedKey !== key) {
      this.overlayRenderedKey = key;
      const handles: HandleDir[] =
        handleGroup === '4'
          ? ['nw', 'ne', 'sw', 'se', 'rotate']
          : ['nw', 'ne', 'sw', 'se', 'w', 'e', 'rotate'];
      this.els.selectionOverlay.innerHTML =
        '<div class="board-rotate-stem"></div><div class="board-rotate-angle hidden"></div>' +
        handles
          .map(
            (h) =>
              `<div class="board-handle" data-handle="${h}" title="${
                h === 'rotate' ? 'Drag to rotate (Shift snaps 15°)' : 'Drag to resize'
              }"></div>`
          )
          .join('');
    }

    const angleEl = this.els.selectionOverlay.querySelector<HTMLElement>('.board-rotate-angle');
    if (angleEl) {
      const isRotating = this.gestures.getActiveGesture()?.kind === 'rotate';
      angleEl.classList.toggle('hidden', !isRotating);
      if (isRotating) {
        angleEl.textContent = `${normalizeAngleDeg(m.rotation)}°`;
      }
    }
  }

  private updateSelectionBar(): void {
    const board = this.host.getBoard();
    if (!board || this.selectedIds.size === 0) {
      this.selectionBar.hide();
      return;
    }
    const selectedItems = board.items.filter((it) => this.selectedIds.has(it.id));
    this.selectionBar.update(selectedItems);
  }

  private commitActiveTextEdit(
    preserveItemId?: string,
    options: { silent?: boolean } = {}
  ): boolean {
    const board = this.host.getBoard();
    if (!board) return false;
    let mutated = false;

    if (this.editingItemId) {
      const ta = this.els.itemsLayer.querySelector<HTMLTextAreaElement>(
        `[data-board-textarea="${CSS.escape(this.editingItemId)}"]`
      );
      const idx = board.items.findIndex((it) => it.id === this.editingItemId);
      const item = idx !== -1 ? board.items[idx] : undefined;
      if (item && item.type === 'text' && ta) {
        const nextVal = ta.value;
        if (nextVal.trim() === '' && item.id !== preserveItemId) {
          if (!this.textEditUndoPushed) {
            this.pushUndoSnapshot(board);
          }
          board.items.splice(idx, 1);
          if (item.content !== '') {
            board.deletedItemIds = board.deletedItemIds ?? {};
            board.deletedItemIds[item.id] = Date.now();
          }
          this.selectedIds.delete(item.id);
          if (!options.silent) {
            this.host.onBoardMutated(board, true);
          } else {
            board.updatedAt = Date.now();
          }
          mutated = true;
        } else if (item.content !== nextVal) {
          if (!this.textEditUndoPushed) {
            this.pushUndoSnapshot(board);
          }
          item.content = nextVal;
          if (!options.silent) {
            this.host.onBoardMutated(board, true);
          } else {
            board.updatedAt = Date.now();
          }
          mutated = true;
        }
      }
      this.editingItemId = null;
      this.textEditUndoPushed = false;
      if (!options.silent) {
        this.host.onIdleForSync?.();
      }
    }

    if (this.editingLinkLabelId) {
      const inp = this.els.itemsLayer.querySelector<HTMLInputElement>(
        `[data-board-link-input="${CSS.escape(this.editingLinkLabelId)}"]`
      );
      const item = board.items.find((it) => it.id === this.editingLinkLabelId);
      if (item && item.type === 'link' && inp) {
        const nextLabel = inp.value.trim();
        if (item.label !== nextLabel) {
          this.pushUndoSnapshot(board);
          item.label = nextLabel || undefined;
          if (!options.silent) {
            this.host.onBoardMutated(board, true);
          } else {
            board.updatedAt = Date.now();
          }
          mutated = true;
        }
      }
      this.editingLinkLabelId = null;
      this.textEditUndoPushed = false;
      if (!options.silent) {
        this.host.onIdleForSync?.();
      }
    }

    return mutated;
  }

  private createTextItem(x: number, y: number, initialContent = '', startEditing = true): void {
    const board = this.host.getBoard();
    if (!board) return;
    this.commitActiveTextEdit();
    this.pushUndoSnapshot(board);

    const newItem: BoardTextItem = {
      id: createItemId(),
      type: 'text',
      x: this.snapValue(x),
      y: this.snapValue(y),
      width: 240,
      rotation: 0,
      zIndex: this.nextZIndex(board),
      color: 'default',
      content: initialContent,
      align: 'left',
      fontSize: 15,
    };

    board.items.push(newItem);
    this.selectedIds = new Set([newItem.id]);
    this.editingItemId = startEditing ? newItem.id : null;
    this.textEditUndoPushed = startEditing;
    this.renderItems();
    this.updateSelectionBar();
    if (!startEditing) {
      this.host.onBoardMutated(board, true);
    }
  }

  private async insertImageItem(noteImg: NoteImage, x: number, y: number): Promise<void> {
    const initialBoard = this.host.getBoard();
    if (!initialBoard || this.host.isLocked()) return;
    const targetBoardId = initialBoard.id;
    this.commitActiveTextEdit();

    const shouldBlockProbe =
      isExternalHttpUrl(noteImg.src) &&
      this.host.isExternalImageAllowed !== undefined &&
      !this.host.isExternalImageAllowed(noteImg.src);

    const dims = shouldBlockProbe
      ? { w: 280, h: 200 }
      : await new Promise<{ w: number; h: number }>((resolve) => {
          let settled = false;
          const finish = (result: { w: number; h: number }): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
          };
          const probe = new Image();
          probe.referrerPolicy = 'no-referrer';
          const timer = setTimeout(() => {
            probe.onload = null;
            probe.onerror = null;
            finish({ w: 280, h: 200 });
          }, 4000);
          probe.onload = () => {
            const nw = probe.naturalWidth || 320;
            const nh = probe.naturalHeight || 220;
            const scale = Math.min(1, 360 / nw, 320 / nh);
            finish({
              w: Math.max(120, Math.round(nw * scale)),
              h: Math.max(90, Math.round(nh * scale)),
            });
          };
          probe.onerror = () => finish({ w: 280, h: 200 });
          probe.src = noteImg.src;
        });

    // Re-fetch live board reference after await (prevents mutating a replaced/locked board)
    if (this.host.isLocked() || !this.isOpen()) return;
    const board = this.host.getBoard();
    if (!board || board.id !== targetBoardId) return;

    this.pushUndoSnapshot(board);
    const newItem: BoardImageItem = {
      id: createItemId(),
      type: 'image',
      x: this.snapValue(x),
      y: this.snapValue(y),
      width: dims.w,
      height: dims.h,
      rotation: 0,
      zIndex: this.nextZIndex(board),
      color: 'default',
      image: noteImg,
    };

    board.items.push(newItem);
    this.selectedIds = new Set([newItem.id]);
    this.renderItems();
    this.updateSelectionBar();
    this.host.onBoardMutated(board, true);
  }

  private insertLinkItem(rawUrl: string, label?: string, x?: number, y?: number): void {
    const board = this.host.getBoard();
    if (!board) return;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      throw new Error('Invalid URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Only http:// and https:// URLs are supported');
    }

    this.commitActiveTextEdit();
    this.pushUndoSnapshot(board);
    const pos =
      x !== undefined && y !== undefined ? { x, y } : this.getInsertCanvasPoint(board);

    const newItem: BoardLinkItem = {
      id: createItemId(),
      type: 'link',
      x: this.snapValue(pos.x),
      y: this.snapValue(pos.y),
      width: 260,
      rotation: 0,
      zIndex: this.nextZIndex(board),
      color: 'default',
      url: parsed.href,
      label: label?.trim() || parsed.hostname,
    };

    board.items.push(newItem);
    this.selectedIds = new Set([newItem.id]);
    this.renderItems();
    this.updateSelectionBar();
    this.host.onBoardMutated(board, true);
  }

  private mutateSelectedItems(mutator: (items: BoardItem[], board: Board) => void): void {
    const board = this.host.getBoard();
    if (!board || this.selectedIds.size === 0) return;
    const selected = board.items.filter((it) => this.selectedIds.has(it.id));
    if (selected.length === 0) return;
    this.pushUndoSnapshot(board);
    mutator(selected, board);
    this.renderItems();
    this.updateSelectionBar();
    this.host.onBoardMutated(board, true);
  }

  private alignSelectedItems(axis: 'left' | 'centerX' | 'right' | 'top' | 'centerY'): void {
    this.mutateSelectedItems((selected) => {
      const entries = selected.map((item) => ({ item, aabb: this.getItemAabb(item) }));
      alignBoardItemsInPlace(entries, axis);
    });
  }

  private duplicateSelected(): void {
    const board = this.host.getBoard();
    if (!board || this.selectedIds.size === 0) return;
    const selected = board.items.filter((it) => this.selectedIds.has(it.id));
    if (selected.length === 0) return;
    this.pushUndoSnapshot(board);
    let nextZ = this.nextZIndex(board);
    const nextSel = new Set<string>();
    for (const orig of selected) {
      const copy = structuredClone(orig);
      copy.id = createItemId();
      copy.x += 24;
      copy.y += 24;
      copy.zIndex = nextZ++;
      board.items.push(copy);
      nextSel.add(copy.id);
    }
    this.editingItemId = null;
    this.editingLinkLabelId = null;
    this.selectedIds = nextSel;
    this.renderItems();
    this.updateSelectionBar();
    this.host.onBoardMutated(board, true);
  }

  private deleteSelected(): void {
    const board = this.host.getBoard();
    if (!board || this.selectedIds.size === 0) return;
    this.pushUndoSnapshot(board);
    const now = Date.now();
    board.deletedItemIds = board.deletedItemIds ?? {};
    for (const id of this.selectedIds) {
      board.deletedItemIds[id] = now;
    }
    board.items = board.items.filter((it) => !this.selectedIds.has(it.id));
    this.selectedIds.clear();
    this.editingItemId = null;
    this.editingLinkLabelId = null;
    this.renderItems();
    this.updateSelectionBar();
    this.host.onBoardMutated(board, true);
  }

  private selectAll(): void {
    const board = this.host.getBoard();
    if (!board || board.items.length === 0) return;
    this.commitActiveTextEdit();
    this.selectedIds = new Set(board.items.map((it) => it.id));
    this.renderItems();
    this.updateSelectionBar();
  }

  private copySelected(): void {
    const board = this.host.getBoard();
    if (!board || this.selectedIds.size === 0) return;
    const selected = board.items.filter((it) => this.selectedIds.has(it.id));
    if (selected.length === 0) return;

    this.copiedItems = cloneBoardItems(selected);
    this.lastCopiedSummary = summarizeBoardItemsForClipboard(selected);

    if (this.lastCopiedSummary && navigator.clipboard?.writeText) {
      this.copiedToOsClipboard = true;
      void navigator.clipboard.writeText(this.lastCopiedSummary).catch(() => {
        // Ignore clipboard permission errors on restricted origins
      });
    }
    this.showTransientHint(
      `Copied ${selected.length} item${selected.length === 1 ? '' : 's'} to clipboard.`
    );
  }

  private cutSelected(): void {
    this.copySelected();
    this.deleteSelected();
  }

  private pasteCopiedItemsAt(board: Board, targetX: number, targetY: number): void {
    if (this.copiedItems.length === 0) return;
    this.commitActiveTextEdit();
    this.pushUndoSnapshot(board);

    const copies = cloneItemsForPaste(
      this.copiedItems,
      targetX,
      targetY,
      this.nextZIndex(board),
      (v) => this.snapValue(v)
    );
    const nextSel = new Set<string>();
    for (const copy of copies) {
      board.items.push(copy);
      nextSel.add(copy.id);
    }

    this.selectedIds = nextSel;
    this.renderItems();
    this.updateSelectionBar();
    this.host.onBoardMutated(board, true);
  }

  private async pasteFromContextMenu(x: number, y: number): Promise<void> {
    const board = this.host.getBoard();
    if (!board) return;
    this.lastCanvasCursor = { x: Math.round(x), y: Math.round(y) };
    await pasteFromBoardSystemClipboard(board, x, y, this.getClipboardHost());
  }

  private showTransientHint(message: string): void {
    if (!this.els.canvasHint) return;
    if (this.hintResetTimer !== null) {
      window.clearTimeout(this.hintResetTimer);
      this.hintResetTimer = null;
    }
    this.els.canvasHint.textContent = message;
    this.hintResetTimer = window.setTimeout(() => {
      this.hintResetTimer = null;
      if (this.els.canvasHint) {
        this.els.canvasHint.textContent = this.defaultCanvasHint;
      }
    }, 2600);
  }

  private setSelectedColor(color: NoteColor): void {
    this.mutateSelectedItems((items) => {
      for (const it of items) it.color = color;
    });
  }

  private mutateSelectedStrokeItems(fn: (item: BoardStrokeItem) => void): void {
    this.mutateSelectedItems((items) => {
      for (const item of items) {
        if (item.type === 'stroke') fn(item);
      }
    });
  }

  private setSelectedStrokeColor(color: string): void {
    this.mutateSelectedStrokeItems((it) => {
      it.strokeColor = color;
    });
  }

  private adjustSelectedStrokeWidth(delta: number): void {
    this.mutateSelectedStrokeItems((it) => {
      const minW = it.tool === 'highlighter' ? 8 : 1;
      const maxW = it.tool === 'highlighter' ? 36 : 16;
      it.strokeWidth = Math.max(minW, Math.min(maxW, Math.round((it.strokeWidth + delta) * 2) / 2));
    });
  }

  private mutateSelectedTextItems(fn: (item: BoardTextItem) => void): void {
    this.mutateSelectedItems((items) => {
      for (const item of items) {
        if (item.type === 'text') fn(item);
      }
    });
  }

  private setSelectedTextAlign(align: BoardTextAlign): void {
    this.mutateSelectedTextItems((it) => {
      it.align = align;
    });
  }

  private toggleSelectedBold(): void {
    this.mutateSelectedTextItems((it) => {
      it.bold = !it.bold;
    });
  }

  private toggleSelectedItalic(): void {
    this.mutateSelectedTextItems((it) => {
      it.italic = !it.italic;
    });
  }

  private rotateSelectedBy(deltaDeg: number): void {
    this.mutateSelectedItems((items) => {
      for (const it of items) it.rotation = normalizeAngleDeg((it.rotation || 0) + deltaDeg);
    });
  }

  private resetSelectedRotation(): void {
    this.mutateSelectedItems((items) => {
      for (const it of items) it.rotation = 0;
    });
  }

  private bringSelectedToFront(): void {
    this.mutateSelectedItems((_items, board) => {
      bringItemsToFrontInPlace(board.items, this.selectedIds);
    });
  }

  private sendSelectedToBack(): void {
    this.mutateSelectedItems((_items, board) => {
      sendItemsToBackInPlace(board.items, this.selectedIds);
    });
  }

  private openImagePopover(): void {
    this.closePopovers();
    this.els.imageStatus.textContent = 'Tip: Paste images anywhere on the board with Ctrl+V';
    this.els.imageStatus.style.color = 'var(--text-secondary)';
    this.els.imagePopover.classList.remove('hidden');
    this.els.imageUrlInput.focus();
  }

  private openLinkPopover(): void {
    this.closePopovers();
    this.els.linkUrlInput.value = '';
    this.els.linkLabelInput.value = '';
    this.els.linkPopover.classList.remove('hidden');
    this.els.linkUrlInput.focus();
  }

  private openCanvasContextMenu(
    clientX: number,
    clientY: number,
    board: Board,
    pt: { x: number; y: number }
  ): void {
    const entries = buildCanvasContextMenuEntries(board, pt, {
      activeTool: this.inkToolbar.getActiveTool(),
      snapToGrid: this.snapToGrid,
      gridStyleLabel: BOARD_GRID_STYLE_LABELS[board.gridStyle ?? 'dots'],
      setSelectTool: () => this.inkToolbar.setActiveTool('select'),
      createTextAt: (x, y) => this.createTextItem(x, y, '', true),
      pasteAt: (x, y) => this.pasteFromContextMenu(x, y),
      openImagePopover: () => this.openImagePopover(),
      openLinkPopover: () => this.openLinkPopover(),
      selectAll: () => this.selectAll(),
      fitBoardToView: () => this.fitBoardToView(),
      resetZoomAt: () => this.setZoomAroundClientPoint(1, clientX, clientY),
      toggleSnapToGrid: () => {
        this.snapToGrid = !this.snapToGrid;
        this.els.snapBtn.classList.toggle('active', this.snapToGrid);
      },
      cyclePaperStyle: () => this.cycleBoardGridStyle(),
    });
    this.host.contextMenu.open(clientX, clientY, entries);
  }

  private openItemContextMenu(clientX: number, clientY: number, board: Board): void {
    const selected = board.items.filter((it) => this.selectedIds.has(it.id));
    if (selected.length === 0) return;

    const entries = buildItemContextMenuEntries(selected, {
      ...this.itemCommands,
      editText: (id) => {
        this.textEditUndoPushed = false;
        this.editingItemId = id;
        this.renderItems();
        this.updateSelectionBar();
      },
      openLightbox: (src) => this.host.onOpenLightbox(src),
      renameLink: (id) => {
        this.textEditUndoPushed = false;
        this.editingLinkLabelId = id;
        this.renderItems();
        this.updateSelectionBar();
      },
      copyUrl: (url) => {
        if (navigator.clipboard?.writeText) {
          this.copiedToOsClipboard = true;
          void navigator.clipboard.writeText(url).catch(() => {});
        }
        this.showTransientHint('Copied URL to clipboard.');
      },
      cut: () => this.cutSelected(),
      copy: () => this.copySelected(),
    });
    this.host.contextMenu.open(clientX, clientY, entries);
  }

  private bindEvents(): void {
    this.bindTopToolbarEvents();
    this.bindCanvasEvents();
  }

  private bindTopToolbarEvents(): void {
    // Top Toolbar Events
    this.els.closeBtn.addEventListener('click', () => {
      this.close();
    });

    this.els.titleInput.addEventListener('input', () => {
      const board = this.host.getBoard();
      if (!board) return;
      board.title = this.els.titleInput.value;
      this.host.onBoardMutated(board, false);
    });

    this.els.titleInput.addEventListener('blur', () => {
      const board = this.host.getBoard();
      if (!board) return;
      board.title = this.els.titleInput.value.trim() || 'Untitled Board';
      this.els.titleInput.value = board.title;
      this.host.onBoardMutated(board, true);
    });

    this.els.pinBtn.addEventListener('click', () => {
      const board = this.host.getBoard();
      if (!board) return;
      board.pinned = !board.pinned;
      this.els.pinBtn.classList.toggle('active', board.pinned);
      this.host.onBoardMutated(board, true);
    });

    this.els.colorPicker.addEventListener('click', (e) => {
      const board = this.host.getBoard();
      const target = e.target as HTMLElement | null;
      const dot = target?.closest('.color-dot');
      if (!board || !dot) return;
      const color = (dot.getAttribute('data-color') ?? 'default') as NoteColor;
      board.color = color;
      this.els.shell.setAttribute('data-color', color);
      this.host.updateColorDots(this.els.colorPicker, color);
      this.host.onBoardMutated(board, true);
    });

    const toggleBoardTag = (tag: string): void => {
      const board = this.host.getBoard();
      if (!board) return;
      if (!this.host.getAllTags().includes(tag)) {
        this.host.onAddTagToVault(tag);
      }
      if (board.tags.includes(tag)) {
        board.tags = board.tags.filter((t) => t !== tag);
      } else {
        board.tags.push(tag);
      }
      this.renderBoardMeta(board);
      this.host.renderTagPopoverOptions(
        this.els.tagOptions,
        this.els.tagSearch.value,
        board.tags,
        toggleBoardTag
      );
      this.host.onBoardMutated(board, true);
    };

    this.els.tagBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const board = this.host.getBoard();
      if (!board) return;
      const isHidden = this.els.tagPopover.classList.contains('hidden');
      this.closePopovers();
      if (isHidden) {
        this.els.tagSearch.value = '';
        this.host.renderTagPopoverOptions(this.els.tagOptions, '', board.tags, toggleBoardTag);
        this.els.tagPopover.classList.remove('hidden');
        this.els.tagSearch.focus();
      }
    });

    this.els.tagSearch.addEventListener('input', () => {
      const board = this.host.getBoard();
      if (!board) return;
      this.host.renderTagPopoverOptions(
        this.els.tagOptions,
        this.els.tagSearch.value,
        board.tags,
        toggleBoardTag
      );
    });

    this.els.tagsRow.addEventListener('click', (e) => {
      const board = this.host.getBoard();
      const target = e.target as HTMLElement | null;
      const rmBtn = target?.closest('[data-remove-board-tag]');
      if (!board || !rmBtn) return;
      const tag = rmBtn.getAttribute('data-remove-board-tag');
      if (!tag) return;
      board.tags = board.tags.filter((t) => t !== tag);
      this.renderBoardMeta(board);
      this.host.onBoardMutated(board, true);
    });

    this.els.addTextBtn.addEventListener('click', () => {
      const board = this.host.getBoard();
      if (!board) return;
      const pos = this.getInsertCanvasPoint(board);
      this.createTextItem(pos.x, pos.y, '', true);
    });

    this.els.addImageBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isHidden = this.els.imagePopover.classList.contains('hidden');
      if (isHidden) {
        this.openImagePopover();
      } else {
        this.closePopovers();
      }
    });

    this.els.uploadImageBtn.addEventListener('click', () => {
      this.els.imageFileInput.click();
    });

    this.els.imageFileInput.addEventListener('change', async () => {
      const board = this.host.getBoard();
      if (!board || !this.els.imageFileInput.files?.length) return;
      const pos = this.getInsertCanvasPoint(board);
      let idx = 0;
      for (const file of Array.from(this.els.imageFileInput.files)) {
        if (!file.type.startsWith('image/')) continue;
        try {
          const img = await noteImageFromFile(file);
          await this.insertImageItem(img, pos.x + idx * 24, pos.y + idx * 24);
          idx++;
        } catch (err) {
          console.warn('Could not load board image file:', err);
        }
      }
      this.els.imageFileInput.value = '';
      this.closePopovers();
    });

    const submitImageUrl = async (): Promise<void> => {
      const board = this.host.getBoard();
      const raw = this.els.imageUrlInput.value.trim();
      if (!board || !raw) return;
      this.els.imageStatus.textContent = 'Downloading & processing image...';
      this.els.imageStatus.style.color = 'var(--text-secondary)';
      try {
        const img = await noteImageFromUrl(raw);
        const pos = this.getInsertCanvasPoint(board);
        await this.insertImageItem(img, pos.x, pos.y);
        this.els.imageUrlInput.value = '';
        this.closePopovers();
      } catch (err) {
        this.els.imageStatus.textContent =
          err instanceof Error ? err.message : 'Could not load image URL.';
        this.els.imageStatus.style.color = 'var(--danger)';
      }
    };

    this.els.confirmImageUrlBtn.addEventListener('click', () => {
      void submitImageUrl();
    });
    this.els.imageUrlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void submitImageUrl();
      }
    });

    this.els.addLinkBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isHidden = this.els.linkPopover.classList.contains('hidden');
      if (isHidden) {
        this.openLinkPopover();
      } else {
        this.closePopovers();
      }
    });

    const submitLink = (): void => {
      const url = this.els.linkUrlInput.value.trim();
      const label = this.els.linkLabelInput.value.trim();
      if (!url) return;
      try {
        this.insertLinkItem(url, label || undefined);
        this.closePopovers();
      } catch (err) {
        this.els.linkError.textContent = err instanceof Error ? err.message : 'Invalid URL';
        this.els.linkError.classList.remove('hidden');
      }
    };

    this.els.confirmLinkBtn.addEventListener('click', submitLink);
    this.els.linkUrlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitLink();
      }
    });
    this.els.linkLabelInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitLink();
      }
    });

    this.els.undoBtn.addEventListener('click', () => this.undo());
    this.els.redoBtn.addEventListener('click', () => this.redo());
    this.els.snapBtn.addEventListener('click', () => {
      this.snapToGrid = !this.snapToGrid;
      this.els.snapBtn.classList.toggle('active', this.snapToGrid);
    });
    this.els.paperBtn.addEventListener('click', () => {
      this.cycleBoardGridStyle();
    });

    this.els.zoomOutBtn.addEventListener('click', () => {
      const board = this.host.getBoard();
      if (board) this.setZoomAroundClientPoint(board.viewport.zoom - 0.15);
    });
    this.els.zoomInBtn.addEventListener('click', () => {
      const board = this.host.getBoard();
      if (board) this.setZoomAroundClientPoint(board.viewport.zoom + 0.15);
    });
    this.els.zoomResetBtn.addEventListener('click', () => {
      this.setZoomAroundClientPoint(1);
    });
    this.els.fitBtn.addEventListener('click', () => {
      this.fitBoardToView();
    });

    this.els.deleteBtn.addEventListener('click', () => {
      const board = this.host.getBoard();
      if (!board) return;
      this.host.onDeleteBoard(board.id);
    });
  }

  private bindCanvasEvents(): void {
    this.els.itemsLayer.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      const allowBtn = target?.closest<HTMLElement>('[data-allow-external-url]');
      if (allowBtn) {
        e.stopPropagation();
        const url = allowBtn.getAttribute('data-allow-external-url');
        if (url) {
          this.host.onAllowExternalUrl?.(url);
          this.renderItems();
        }
      }
    });

    // Canvas Text Input Events
    this.els.itemsLayer.addEventListener('input', (e) => {
      const target = e.target;
      if (target instanceof HTMLTextAreaElement && target.hasAttribute('data-board-textarea')) {
        autoResizeTextarea(target, 40);
        const board = this.host.getBoard();
        const itemId = target.getAttribute('data-board-textarea');
        const item = board?.items.find((it) => it.id === itemId);
        if (board && item && item.type === 'text') {
          if (!this.textEditUndoPushed && item.content !== target.value) {
            this.pushUndoSnapshot(board);
            this.textEditUndoPushed = true;
          }
          item.content = target.value;
          if (item.height && target.scrollHeight + 16 > item.height) {
            item.height = undefined;
            const itemEl = target.closest<HTMLElement>('[data-board-item-id]');
            if (itemEl) itemEl.style.height = '';
          }
          this.updateSelectionOverlay();
          this.host.onBoardMutated(board, false);
        }
      }
    });

    this.els.itemsLayer.addEventListener('focusout', (e) => {
      if (this.isRenderingItems || this.gestures.isActive()) return;
      const target = e.target;
      if (
        target instanceof HTMLTextAreaElement &&
        target.hasAttribute('data-board-textarea') &&
        this.editingItemId === target.getAttribute('data-board-textarea')
      ) {
        this.commitActiveTextEdit();
        this.renderItems();
        this.updateSelectionBar();
      } else if (
        target instanceof HTMLInputElement &&
        target.hasAttribute('data-board-link-input') &&
        this.editingLinkLabelId === target.getAttribute('data-board-link-input')
      ) {
        this.commitActiveTextEdit();
        this.renderItems();
        this.updateSelectionBar();
      }
    });

    this.els.itemsLayer.addEventListener('keydown', (e) => {
      const target = e.target;
      if (
        e.key === 'Enter' &&
        target instanceof HTMLInputElement &&
        target.hasAttribute('data-board-link-input')
      ) {
        e.preventDefault();
        this.commitActiveTextEdit();
        this.renderItems();
        this.updateSelectionBar();
      }
    });

    this.els.viewport.addEventListener('dblclick', (e) => {
      const board = this.host.getBoard();
      if (!board) return;
      const target = e.target as HTMLElement | null;
      const itemEl =
        target?.closest<HTMLElement>('[data-board-item-id]') ??
        document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-board-item-id]') ??
        null;
      if (!itemEl) return;
      const itemId = itemEl.getAttribute('data-board-item-id');
      const item = board.items.find((it) => it.id === itemId);
      if (!item) return;

      if (item.type === 'text') {
        this.commitActiveTextEdit();
        this.selectedIds = new Set([item.id]);
        this.editingItemId = item.id;
        this.textEditUndoPushed = false;
        this.renderItems();
        this.updateSelectionBar();
      } else if (item.type === 'image') {
        if (!this.host.isExternalImageAllowed || this.host.isExternalImageAllowed(item.image.src)) {
          this.host.onOpenLightbox(item.image.src);
        }
      } else if (item.type === 'link') {
        this.commitActiveTextEdit();
        this.selectedIds = new Set([item.id]);
        this.editingLinkLabelId = item.id;
        this.textEditUndoPushed = false;
        this.renderItems();
        this.updateSelectionBar();
      }
    });

    // Close popovers on backdrop/toolbar click
    this.els.shell.addEventListener('click', (e) => {
      const target = e.target as Node | null;
      if (target && !this.els.tagPopover.contains(target) && !this.els.tagBtn.contains(target)) {
        this.els.tagPopover.classList.add('hidden');
      }
      if (
        target &&
        !this.els.imagePopover.contains(target) &&
        !this.els.addImageBtn.contains(target)
      ) {
        this.els.imagePopover.classList.add('hidden');
      }
      if (
        target &&
        !this.els.linkPopover.contains(target) &&
        !this.els.addLinkBtn.contains(target)
      ) {
        this.els.linkPopover.classList.add('hidden');
      }
      this.inkToolbar.closePopoverIfOutside(target);
    });

    // Drag & Drop Image Files onto Board Canvas
    this.els.viewport.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types.includes('Files')) {
        e.preventDefault();
      }
    });

    this.els.viewport.addEventListener('drop', async (e) => {
      const board = this.host.getBoard();
      if (!board || !e.dataTransfer?.files?.length) return;
      e.preventDefault();
      const pos = this.clientToCanvas(e.clientX, e.clientY, board);
      let idx = 0;
      for (const file of Array.from(e.dataTransfer.files)) {
        if (!file.type.startsWith('image/')) continue;
        try {
          const img = await noteImageFromFile(file);
          await this.insertImageItem(img, pos.x + idx * 24, pos.y + idx * 24);
          idx++;
        } catch (err) {
          console.warn('Could not drop image onto board:', err);
        }
      }
    });

    // Wheel Zoom & Two-Finger Pan
    this.els.viewport.addEventListener(
      'wheel',
      (e) => {
        const board = this.host.getBoard();
        if (!board) return;
        e.preventDefault();
        if (e.ctrlKey || e.metaKey) {
          const factor = e.deltaY < 0 ? 1.1 : 0.9;
          this.setZoomAroundClientPoint(board.viewport.zoom * factor, e.clientX, e.clientY);
        } else {
          board.viewport.panX -= e.deltaX;
          board.viewport.panY -= e.deltaY;
          this.applyViewport(board);
        }
      },
      { passive: false }
    );

    // Pointer Interactions (Pan, Pinch, Draw, Erase, Lasso, Handle Resize/Rotate, Item Drag, Marquee, Click-Anywhere Text)
    this.els.viewport.addEventListener('pointerdown', (e) => this.gestures.handlePointerDown(e));
    this.els.viewport.addEventListener('pointermove', (e) => this.gestures.handlePointerMove(e));
    this.els.viewport.addEventListener('pointerup', (e) => this.gestures.handlePointerFinish(e));
    this.els.viewport.addEventListener('pointercancel', (e) => this.gestures.handlePointerFinish(e));

    // Custom Right-Click Context Menu on Canvas & Board Items
    this.els.viewport.addEventListener('contextmenu', (e) => {
      const board = this.host.getBoard();
      if (!board || this.host.isLocked() || shouldBypassCustomContextMenu(e)) {
        return;
      }

      e.preventDefault();
      e.stopPropagation();
      this.openContextMenuForTarget(board, e.clientX, e.clientY, e.target as HTMLElement | null);
    });

    window.addEventListener('blur', () => {
      if (this.spacePressed) {
        this.spacePressed = false;
        this.els.viewport.classList.remove('space-pan');
      }
    });
  }
}
