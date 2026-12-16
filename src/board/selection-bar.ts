/**
 * Crypsy — Board Contextual Selection Bar Controller
 * Owns all 25 selection-bar DOM refs, dynamic group visibility/state updates
 * for text/stroke/tint/rotation/alignment controls, and toolbar button bindings.
 */

import { normalizeAngleDeg } from './geometry';
import type { BoardItemCommands } from './ops';
import { renderInkSwatchButtonsHtml } from './render';
import type {
  BoardAlignAxis,
  BoardItem,
  BoardStrokeItem,
  BoardTextItem,
  NoteColor,
} from '../types';
import { byId } from '../utils';

export interface BoardSelectionBarHost extends BoardItemCommands {
  updateColorDots: (pickerEl: HTMLElement, activeColor: NoteColor) => void;
  adjustFontSize: (delta: number) => void;
  setStrokeColor: (color: string) => void;
}

interface SelectionBarElements {
  bar: HTMLElement;
  textGroup: HTMLElement;
  fontDecBtn: HTMLButtonElement;
  fontSizeLabel: HTMLElement;
  fontIncBtn: HTMLButtonElement;
  boldBtn: HTMLButtonElement;
  italicBtn: HTMLButtonElement;
  alignLeftBtn: HTMLButtonElement;
  alignCenterBtn: HTMLButtonElement;
  alignRightBtn: HTMLButtonElement;
  strokeGroup: HTMLElement;
  strokeDecBtn: HTMLButtonElement;
  strokeWidthLabel: HTMLElement;
  strokeIncBtn: HTMLButtonElement;
  strokeColorPicker: HTMLElement;
  colorGroup: HTMLElement;
  colorPicker: HTMLElement;
  rotateLeftBtn: HTMLButtonElement;
  rotationLabel: HTMLButtonElement;
  rotateRightBtn: HTMLButtonElement;
  multiAlignGroup: HTMLElement;
  sendBackBtn: HTMLButtonElement;
  bringFrontBtn: HTMLButtonElement;
  duplicateBtn: HTMLButtonElement;
  deleteBtn: HTMLButtonElement;
}

export class BoardSelectionBar {
  private readonly host: BoardSelectionBarHost;
  private readonly els: SelectionBarElements;

  constructor(host: BoardSelectionBarHost) {
    this.host = host;
    this.els = {
      bar: byId('boardSelectionBar'),
      textGroup: byId('boardSelTextGroup'),
      fontDecBtn: byId<HTMLButtonElement>('boardSelFontDecBtn'),
      fontSizeLabel: byId('boardSelFontSizeLabel'),
      fontIncBtn: byId<HTMLButtonElement>('boardSelFontIncBtn'),
      boldBtn: byId<HTMLButtonElement>('boardSelBoldBtn'),
      italicBtn: byId<HTMLButtonElement>('boardSelItalicBtn'),
      alignLeftBtn: byId<HTMLButtonElement>('boardSelAlignLeftBtn'),
      alignCenterBtn: byId<HTMLButtonElement>('boardSelAlignCenterBtn'),
      alignRightBtn: byId<HTMLButtonElement>('boardSelAlignRightBtn'),
      strokeGroup: byId('boardSelStrokeGroup'),
      strokeDecBtn: byId<HTMLButtonElement>('boardSelStrokeDecBtn'),
      strokeWidthLabel: byId('boardSelStrokeWidthLabel'),
      strokeIncBtn: byId<HTMLButtonElement>('boardSelStrokeIncBtn'),
      strokeColorPicker: byId('boardSelStrokeColorPicker'),
      colorGroup: byId('boardSelColorGroup'),
      colorPicker: byId('boardSelColorPicker'),
      rotateLeftBtn: byId<HTMLButtonElement>('boardSelRotateLeftBtn'),
      rotationLabel: byId<HTMLButtonElement>('boardSelRotationLabel'),
      rotateRightBtn: byId<HTMLButtonElement>('boardSelRotateRightBtn'),
      multiAlignGroup: byId('boardSelMultiAlignGroup'),
      sendBackBtn: byId<HTMLButtonElement>('boardSelSendBackBtn'),
      bringFrontBtn: byId<HTMLButtonElement>('boardSelBringFrontBtn'),
      duplicateBtn: byId<HTMLButtonElement>('boardSelDuplicateBtn'),
      deleteBtn: byId<HTMLButtonElement>('boardSelDeleteBtn'),
    };

    this.els.strokeColorPicker.innerHTML = renderInkSwatchButtonsHtml();
    this.bindEvents();
  }

  public hide(): void {
    this.els.bar.classList.add('hidden');
  }

  public update(selectedItems: BoardItem[]): void {
    if (selectedItems.length === 0) {
      this.hide();
      return;
    }

    this.els.bar.classList.remove('hidden');
    const textItems = selectedItems.filter((it): it is BoardTextItem => it.type === 'text');
    const strokeItems = selectedItems.filter((it): it is BoardStrokeItem => it.type === 'stroke');
    const allStrokes = strokeItems.length > 0 && strokeItems.length === selectedItems.length;

    if (textItems.length > 0 && textItems.length === selectedItems.length) {
      this.els.textGroup.classList.remove('hidden');
      const primary = textItems[0]!;
      this.els.fontSizeLabel.textContent = `${primary.fontSize || 15}px`;
      this.els.boldBtn.classList.toggle('active', Boolean(primary.bold));
      this.els.italicBtn.classList.toggle('active', Boolean(primary.italic));
      this.els.alignLeftBtn.classList.toggle('active', (primary.align || 'left') === 'left');
      this.els.alignCenterBtn.classList.toggle('active', primary.align === 'center');
      this.els.alignRightBtn.classList.toggle('active', primary.align === 'right');
    } else {
      this.els.textGroup.classList.add('hidden');
    }

    if (allStrokes) {
      this.els.strokeGroup.classList.remove('hidden');
      this.els.colorGroup.classList.add('hidden');
      const primaryStroke = strokeItems[0]!;
      this.els.strokeWidthLabel.textContent = `${primaryStroke.strokeWidth}px`;
      this.els.strokeColorPicker
        .querySelectorAll<HTMLElement>('[data-ink-color]')
        .forEach((btn) => {
          btn.classList.toggle(
            'active',
            btn.getAttribute('data-ink-color') === primaryStroke.strokeColor
          );
        });
    } else {
      this.els.strokeGroup.classList.add('hidden');
      this.els.colorGroup.classList.remove('hidden');
    }

    const first = selectedItems[0]!;
    this.host.updateColorDots(this.els.colorPicker, first.color || 'default');
    this.els.rotationLabel.textContent = `${normalizeAngleDeg(first.rotation || 0)}°`;
    this.els.multiAlignGroup.classList.toggle('hidden', selectedItems.length < 2);
  }

  private bindEvents(): void {
    this.els.fontDecBtn.addEventListener('click', () => this.host.adjustFontSize(-2));
    this.els.fontIncBtn.addEventListener('click', () => this.host.adjustFontSize(2));
    this.els.boldBtn.addEventListener('click', () => this.host.toggleBold());
    this.els.italicBtn.addEventListener('click', () => this.host.toggleItalic());

    this.els.alignLeftBtn.addEventListener('click', () => this.host.setTextAlign('left'));
    this.els.alignCenterBtn.addEventListener('click', () => this.host.setTextAlign('center'));
    this.els.alignRightBtn.addEventListener('click', () => this.host.setTextAlign('right'));

    this.els.strokeDecBtn.addEventListener('click', () => this.host.adjustStrokeWidth(-1));
    this.els.strokeIncBtn.addEventListener('click', () => this.host.adjustStrokeWidth(1));
    this.els.strokeColorPicker.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      const btn = target?.closest<HTMLElement>('[data-ink-color]');
      const color = btn?.getAttribute('data-ink-color');
      if (color) this.host.setStrokeColor(color);
    });

    this.els.colorPicker.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      const dot = target?.closest('.color-dot');
      if (!dot) return;
      this.host.setColor((dot.getAttribute('data-color') ?? 'default') as NoteColor);
    });

    this.els.rotateLeftBtn.addEventListener('click', () => this.host.rotateBy(-15));
    this.els.rotateRightBtn.addEventListener('click', () => this.host.rotateBy(15));
    this.els.rotationLabel.addEventListener('click', () => this.host.resetRotation());

    this.els.multiAlignGroup.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      const btn = target?.closest<HTMLElement>('[data-board-align]');
      const axis = btn?.getAttribute('data-board-align') as BoardAlignAxis | null;
      if (axis) this.host.align(axis);
    });

    this.els.bringFrontBtn.addEventListener('click', () => this.host.bringToFront());
    this.els.sendBackBtn.addEventListener('click', () => this.host.sendToBack());
    this.els.duplicateBtn.addEventListener('click', () => this.host.duplicate());
    this.els.deleteBtn.addEventListener('click', () => this.host.deleteSelected());

    // Prevent toolbar buttons from stealing focus/blurring active text editing
    this.els.bar.addEventListener('mousedown', (e) => {
      if (!(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) {
        e.preventDefault();
      }
    });
  }
}
