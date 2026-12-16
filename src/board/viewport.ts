/**
 * Spatial Board Viewport Controller
 * Owns camera coordinates (pan/zoom), screen-to-canvas conversions,
 * grid style cycling, and fit-to-view bounds math.
 */

import { clamp } from './geometry';
import type { ItemAabb } from './ops';
import {
  BOARD_GRID_STYLES,
  BOARD_GRID_STYLE_LABELS,
  type Board,
  type BoardGridStyle,
  type BoardItem,
} from '../types';

export const GRID_STEP = 16;
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 2.5;

export interface BoardViewportElements {
  viewport: HTMLElement;
  world: HTMLElement;
  paperBtn: HTMLButtonElement;
  zoomResetBtn: HTMLButtonElement;
}

export class BoardViewportController {
  private readonly els: BoardViewportElements;

  constructor(els: BoardViewportElements) {
    this.els = els;
  }

  public snapValue(v: number, snapToGrid: boolean): number {
    return snapToGrid ? Math.round(v / GRID_STEP) * GRID_STEP : Math.round(v);
  }

  public clientToCanvas(clientX: number, clientY: number, board: Board): { x: number; y: number } {
    const rect = this.els.viewport.getBoundingClientRect();
    const vx = clientX - rect.left;
    const vy = clientY - rect.top;
    return {
      x: (vx - board.viewport.panX) / board.viewport.zoom,
      y: (vy - board.viewport.panY) / board.viewport.zoom,
    };
  }

  public getViewportCenterCanvas(board: Board): { x: number; y: number } {
    const rect = this.els.viewport.getBoundingClientRect();
    return {
      x: (rect.width / 2 - board.viewport.panX) / board.viewport.zoom,
      y: (rect.height / 2 - board.viewport.panY) / board.viewport.zoom,
    };
  }

  public applyViewport(board: Board): void {
    const { panX, panY, zoom } = board.viewport;
    const gridStyle: BoardGridStyle = board.gridStyle ?? 'dots';
    this.els.world.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
    this.els.viewport.setAttribute('data-grid', gridStyle);
    this.els.paperBtn.textContent = BOARD_GRID_STYLE_LABELS[gridStyle];

    if (gridStyle === 'ruled') {
      const ruleStep = 32 * zoom;
      this.els.viewport.style.backgroundSize = `100% ${ruleStep}px`;
    } else if (gridStyle === 'blank') {
      this.els.viewport.style.backgroundSize = '';
    } else {
      const dotStep = 24 * zoom;
      this.els.viewport.style.backgroundSize = `${dotStep}px ${dotStep}px`;
    }
    this.els.viewport.style.backgroundPosition = `${panX}px ${panY}px`;
    this.els.zoomResetBtn.textContent = `${Math.round(zoom * 100)}%`;
  }

  public setZoomAroundClientPoint(
    board: Board,
    nextZoomRaw: number,
    clientX?: number,
    clientY?: number
  ): void {
    const nextZoom = clamp(nextZoomRaw, MIN_ZOOM, MAX_ZOOM);
    const rect = this.els.viewport.getBoundingClientRect();
    const vx = clientX !== undefined ? clientX - rect.left : rect.width / 2;
    const vy = clientY !== undefined ? clientY - rect.top : rect.height / 2;
    const canvasX = (vx - board.viewport.panX) / board.viewport.zoom;
    const canvasY = (vy - board.viewport.panY) / board.viewport.zoom;

    board.viewport.zoom = nextZoom;
    board.viewport.panX = vx - canvasX * nextZoom;
    board.viewport.panY = vy - canvasY * nextZoom;
    this.applyViewport(board);
  }

  public fitBoardToView(board: Board, getItemAabb: (item: BoardItem) => ItemAabb): void {
    if (board.items.length === 0) {
      board.viewport = { panX: 0, panY: 0, zoom: 1 };
      this.applyViewport(board);
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const item of board.items) {
      const aabb = getItemAabb(item);
      minX = Math.min(minX, aabb.minX);
      minY = Math.min(minY, aabb.minY);
      maxX = Math.max(maxX, aabb.maxX);
      maxY = Math.max(maxY, aabb.maxY);
    }

    const rect = this.els.viewport.getBoundingClientRect();
    const pad = 64;
    const contentW = Math.max(100, maxX - minX);
    const contentH = Math.max(100, maxY - minY);
    const zoom = clamp(
      Math.min((rect.width - pad * 2) / contentW, (rect.height - pad * 2) / contentH),
      MIN_ZOOM,
      1.25
    );
    board.viewport.zoom = zoom;
    board.viewport.panX = rect.width / 2 - ((minX + maxX) / 2) * zoom;
    board.viewport.panY = rect.height / 2 - ((minY + maxY) / 2) * zoom;
    this.applyViewport(board);
  }

  public cycleBoardGridStyle(board: Board): void {
    const current = board.gridStyle ?? 'dots';
    const next =
      BOARD_GRID_STYLES[(BOARD_GRID_STYLES.indexOf(current) + 1) % BOARD_GRID_STYLES.length]!;
    board.gridStyle = next;
    this.applyViewport(board);
  }
}
