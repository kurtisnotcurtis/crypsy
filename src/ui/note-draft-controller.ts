/**
 * Crypsy — Note Composer & Edit-Modal Draft Controller
 * Owns composer & edit-modal DOM refs, surface bindings, draft rendering,
 * dirty-diff application, and global paste/Escape handling for note drafts.
 */

import { renderImageOrPrivacyPlaceholderHtml } from './card-render';
import { type NoteDraftSurfaceHandle, bindNoteDraftSurface } from './note-draft-surface';
import type { ActiveFilter, ComposerState, EditingDraft, Note, NoteColor, NoteImage } from '../types';
import {
  autoResizeTextarea,
  byId,
  createId,
  escapeHtml,
  formatTimestamp,
  normalizeTag,
} from '../utils';

export function updateColorDots(pickerEl: HTMLElement, activeColor: NoteColor): void {
  pickerEl.querySelectorAll('.color-dot').forEach((dot) => {
    dot.classList.toggle('active', dot.getAttribute('data-color') === activeColor);
  });
}

export function renderTagPopoverOptions(
  optionsContainer: HTMLElement,
  searchValue: string,
  selectedTags: string[],
  allTags: string[],
  onToggleTag: (tag: string) => void
): void {
  const q = normalizeTag(searchValue);
  const matchingTags = allTags.filter((t) => t.toLowerCase().includes(q));

  let html = matchingTags
    .map((tag) => {
      const checked = selectedTags.includes(tag) ? 'checked' : '';
      return `
        <label class="popover-option">
          <input type="checkbox" value="${escapeHtml(tag)}" ${checked} />
          <span>#${escapeHtml(tag)}</span>
        </label>
      `;
    })
    .join('');

  if (q && !allTags.some((t) => t.toLowerCase() === q)) {
    html += `
      <div class="popover-option" data-create-tag="${escapeHtml(q)}" style="color:var(--accent);font-weight:600">
        + Create "#${escapeHtml(q)}"
      </div>
    `;
  }

  optionsContainer.innerHTML =
    html || '<div style="font-size:0.8rem;color:var(--text-muted);padding:4px;">No tags yet</div>';

  optionsContainer.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((cb) => {
    cb.addEventListener('change', () => {
      onToggleTag(cb.value);
    });
  });

  const createEl = optionsContainer.querySelector('[data-create-tag]');
  if (createEl) {
    createEl.addEventListener('click', (e) => {
      e.stopPropagation();
      const newTag = createEl.getAttribute('data-create-tag');
      if (!newTag) return;
      if (!allTags.includes(newTag)) {
        allTags.push(newTag);
      }
      onToggleTag(newTag);
    });
  }
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function areNoteImageArraysEqual(a: readonly NoteImage[], b: readonly NoteImage[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const imgA = a[i]!;
    const imgB = b[i]!;
    if (
      imgA.id !== imgB.id ||
      imgA.src !== imgB.src ||
      imgA.alt !== imgB.alt ||
      imgA.sourceType !== imgB.sourceType ||
      imgA.createdAt !== imgB.createdAt
    ) {
      return false;
    }
  }
  return true;
}

export interface NoteDraftHost {
  getNotes: () => Note[];
  getTags: () => string[];
  getActiveFilter: () => ActiveFilter;
  getComposer: () => ComposerState;
  setComposer: (next: ComposerState) => void;
  getEditingNoteId: () => string | null;
  setEditingNoteId: (id: string | null) => void;
  getEditingDraft: () => EditingDraft | null;
  setEditingDraft: (draft: EditingDraft | null) => void;
  isExternalImageAllowed: (src: string) => boolean;
  onRenderAll: () => void;
  onRenderSidebar: () => void;
  onCommitMutation: (mutate: () => boolean | void) => Promise<void>;
  onPersistVault: () => Promise<void>;
  onFlushExternalUpdate: () => Promise<void>;
  onDeleteNote: (noteId: string) => Promise<boolean>;
  onOpenLightbox: (src: string) => void;
}

export class NoteDraftController {
  private readonly host: NoteDraftHost;
  private readonly composerSurface: NoteDraftSurfaceHandle;
  private readonly editModalSurface: NoteDraftSurfaceHandle;

  private readonly els = {
    noteComposer: byId('noteComposer'),
    composerImagesRow: byId('composerImagesRow'),
    composerHeader: byId('composerHeader'),
    composerTitle: byId<HTMLInputElement>('composerTitle'),
    composerDescription: byId<HTMLTextAreaElement>('composerDescription'),
    composerPinBtn: byId<HTMLButtonElement>('composerPinBtn'),
    composerTagsRow: byId('composerTagsRow'),
    composerFooter: byId('composerFooter'),
    composerTagBtn: byId<HTMLButtonElement>('composerTagBtn'),
    composerTagPopover: byId('composerTagPopover'),
    composerTagSearch: byId<HTMLInputElement>('composerTagSearch'),
    composerTagOptions: byId('composerTagOptions'),
    composerImageBtn: byId<HTMLButtonElement>('composerImageBtn'),
    composerImagePopover: byId('composerImagePopover'),
    composerUploadImageBtn: byId<HTMLButtonElement>('composerUploadImageBtn'),
    composerImageFileInput: byId<HTMLInputElement>('composerImageFileInput'),
    composerImageUrlInput: byId<HTMLInputElement>('composerImageUrlInput'),
    composerAddImageUrlBtn: byId<HTMLButtonElement>('composerAddImageUrlBtn'),
    composerImageStatus: byId('composerImageStatus'),
    composerColorPicker: byId('composerColorPicker'),
    composerCancelBtn: byId<HTMLButtonElement>('composerCancelBtn'),
    composerSaveBtn: byId<HTMLButtonElement>('composerSaveBtn'),

    editModalBackdrop: byId('editModalBackdrop'),
    editModalCard: byId('editModalCard'),
    editModalImagesRow: byId('editModalImagesRow'),
    editModalTitle: byId<HTMLInputElement>('editModalTitle'),
    editModalDescription: byId<HTMLTextAreaElement>('editModalDescription'),
    editModalPinBtn: byId<HTMLButtonElement>('editModalPinBtn'),
    editModalTagsRow: byId('editModalTagsRow'),
    editModalTimestamp: byId('editModalTimestamp'),
    editModalTagBtn: byId<HTMLButtonElement>('editModalTagBtn'),
    editModalTagPopover: byId('editModalTagPopover'),
    editModalTagSearch: byId<HTMLInputElement>('editModalTagSearch'),
    editModalTagOptions: byId('editModalTagOptions'),
    editModalImageBtn: byId<HTMLButtonElement>('editModalImageBtn'),
    editModalImagePopover: byId('editModalImagePopover'),
    editModalUploadImageBtn: byId<HTMLButtonElement>('editModalUploadImageBtn'),
    editModalImageFileInput: byId<HTMLInputElement>('editModalImageFileInput'),
    editModalImageUrlInput: byId<HTMLInputElement>('editModalImageUrlInput'),
    editModalAddImageUrlBtn: byId<HTMLButtonElement>('editModalAddImageUrlBtn'),
    editModalImageStatus: byId('editModalImageStatus'),
    editModalColorPicker: byId('editModalColorPicker'),
    editModalDeleteBtn: byId<HTMLButtonElement>('editModalDeleteBtn'),
    editModalSaveBtn: byId<HTMLButtonElement>('editModalSaveBtn'),
  };

  constructor(host: NoteDraftHost) {
    this.host = host;

    this.els.composerDescription.addEventListener('focus', () => {
      this.expandComposer();
    });

    const renderPopover = (
      container: HTMLElement,
      searchValue: string,
      selectedTags: string[],
      onToggleTag: (tag: string) => void
    ) => renderTagPopoverOptions(container, searchValue, selectedTags, this.host.getTags(), onToggleTag);

    this.composerSurface = bindNoteDraftSurface({
      surfaceEl: this.els.noteComposer,
      descriptionEl: this.els.composerDescription,
      pinBtn: this.els.composerPinBtn,
      colorPickerEl: this.els.composerColorPicker,
      tagBtn: this.els.composerTagBtn,
      tagPopover: this.els.composerTagPopover,
      tagSearch: this.els.composerTagSearch,
      tagOptions: this.els.composerTagOptions,
      tagsRow: this.els.composerTagsRow,
      removeTagAttr: 'data-remove-composer-tag',
      imageBtn: this.els.composerImageBtn,
      imagePopover: this.els.composerImagePopover,
      imageStatus: this.els.composerImageStatus,
      uploadImageBtn: this.els.composerUploadImageBtn,
      imageFileInput: this.els.composerImageFileInput,
      imageUrlInput: this.els.composerImageUrlInput,
      addImageUrlBtn: this.els.composerAddImageUrlBtn,
      imagesRow: this.els.composerImagesRow,
      removeImageAttr: 'data-remove-composer-image',
      getDraft: () => this.host.getComposer(),
      onBeforeAttachImage: () => this.expandComposer(),
      onRenderTags: () => this.renderComposerTags(),
      onRenderImages: () => this.renderComposerImages(),
      onTagsChanged: () => this.host.onRenderSidebar(),
      onUpdateColorDots: updateColorDots,
      onRenderTagPopoverOptions: renderPopover,
      onOpenLightbox: (src) => this.host.onOpenLightbox(src),
    });

    this.editModalSurface = bindNoteDraftSurface({
      surfaceEl: this.els.editModalCard,
      descriptionEl: this.els.editModalDescription,
      pinBtn: this.els.editModalPinBtn,
      colorPickerEl: this.els.editModalColorPicker,
      tagBtn: this.els.editModalTagBtn,
      tagPopover: this.els.editModalTagPopover,
      tagSearch: this.els.editModalTagSearch,
      tagOptions: this.els.editModalTagOptions,
      tagsRow: this.els.editModalTagsRow,
      removeTagAttr: 'data-remove-modal-tag',
      imageBtn: this.els.editModalImageBtn,
      imagePopover: this.els.editModalImagePopover,
      imageStatus: this.els.editModalImageStatus,
      uploadImageBtn: this.els.editModalUploadImageBtn,
      imageFileInput: this.els.editModalImageFileInput,
      imageUrlInput: this.els.editModalImageUrlInput,
      addImageUrlBtn: this.els.editModalAddImageUrlBtn,
      imagesRow: this.els.editModalImagesRow,
      removeImageAttr: 'data-remove-modal-image',
      getDraft: () => this.host.getEditingDraft(),
      onRenderTags: () => this.renderEditModalTags(),
      onRenderImages: () => this.renderEditModalImages(),
      onTagsChanged: () => this.host.onRenderSidebar(),
      onUpdateColorDots: updateColorDots,
      onRenderTagPopoverOptions: renderPopover,
      onOpenLightbox: (src) => this.host.onOpenLightbox(src),
    });

    this.bindEvents();
  }

  public isEditModalOpen(): boolean {
    return !this.els.editModalBackdrop.classList.contains('hidden');
  }

  public isComposerExpanded(): boolean {
    return this.host.getComposer().expanded;
  }

  private renderDraftImages(rowEl: HTMLElement, images: NoteImage[], removeAttr: string): void {
    if (images.length === 0) {
      rowEl.classList.add('hidden');
      rowEl.innerHTML = '';
      return;
    }
    rowEl.classList.remove('hidden');
    rowEl.classList.toggle('single-image', images.length === 1);
    rowEl.innerHTML = images
      .map(
        (img) => `
        <div class="note-edit-image-item">
          ${renderImageOrPrivacyPlaceholderHtml(img.src, img.alt || 'Note image', (src) =>
            this.host.isExternalImageAllowed(src)
          )}
          <span class="note-image-badge">${img.sourceType === 'external' ? 'External URL' : 'Encrypted WebP'}</span>
          <button type="button" class="note-image-remove-btn" ${removeAttr}="${escapeHtml(img.id)}" title="Remove image" aria-label="Remove image">&times;</button>
        </div>
      `
      )
      .join('');
  }

  private renderDraftTags(
    rowEl: HTMLElement,
    tags: string[],
    removeAttr: string,
    hideWhenEmpty = false
  ): void {
    if (hideWhenEmpty && tags.length === 0) {
      rowEl.classList.add('hidden');
      rowEl.innerHTML = '';
      return;
    }
    if (hideWhenEmpty) {
      rowEl.classList.remove('hidden');
    }
    rowEl.innerHTML = tags
      .map(
        (t) => `
        <span class="tag-chip">
          #${escapeHtml(t)}
          <button type="button" class="tag-chip-remove" ${removeAttr}="${escapeHtml(t)}">&times;</button>
        </span>
      `
      )
      .join('');
  }

  public renderComposerImages(): void {
    this.renderDraftImages(
      this.els.composerImagesRow,
      this.host.getComposer().images,
      'data-remove-composer-image'
    );
  }

  public renderComposerTags(): void {
    this.renderDraftTags(
      this.els.composerTagsRow,
      this.host.getComposer().tags,
      'data-remove-composer-tag',
      true
    );
  }

  public renderEditModalImages(): void {
    const draft = this.host.getEditingDraft();
    if (!draft) return;
    this.renderDraftImages(this.els.editModalImagesRow, draft.images, 'data-remove-modal-image');
  }

  public renderEditModalTags(): void {
    const draft = this.host.getEditingDraft();
    if (!draft) return;
    this.renderDraftTags(this.els.editModalTagsRow, draft.tags, 'data-remove-modal-tag');
  }

  public refreshImages(): void {
    this.renderComposerImages();
    this.renderEditModalImages();
  }

  public expandComposer(): void {
    const composer = this.host.getComposer();
    if (composer.expanded) return;
    composer.expanded = true;
    this.els.composerHeader.classList.remove('hidden');
    this.els.composerFooter.classList.remove('hidden');
    const activeFilter = this.host.getActiveFilter();
    if (
      activeFilter.type === 'tag' &&
      activeFilter.tag &&
      !composer.tags.includes(activeFilter.tag)
    ) {
      composer.tags.push(activeFilter.tag);
    }
    this.renderComposerTags();
  }

  public resetComposer(): void {
    this.host.setComposer({
      expanded: false,
      pinned: false,
      color: 'default',
      tags: [],
      images: [],
    });
    this.els.composerTitle.value = '';
    this.els.composerDescription.value = '';
    this.els.composerDescription.style.height = 'auto';
    this.els.noteComposer.setAttribute('data-color', 'default');
    this.els.composerPinBtn.classList.remove('active');
    this.els.composerHeader.classList.add('hidden');
    this.els.composerFooter.classList.add('hidden');
    this.els.composerTagsRow.classList.add('hidden');
    this.els.composerTagsRow.innerHTML = '';
    this.els.composerTagPopover.classList.add('hidden');
    this.els.composerImagePopover.classList.add('hidden');
    this.els.composerImageUrlInput.value = '';
    this.els.composerImagesRow.classList.add('hidden');
    this.els.composerImagesRow.innerHTML = '';
    updateColorDots(this.els.composerColorPicker, 'default');
  }

  private applyEditModalDraftToState(): boolean {
    const editingNoteId = this.host.getEditingNoteId();
    const editingDraft = this.host.getEditingDraft();
    if (!editingNoteId || !editingDraft) {
      this.els.editModalBackdrop.classList.add('hidden');
      return false;
    }

    const notes = this.host.getNotes();
    const idx = notes.findIndex((n) => n.id === editingNoteId);
    const existing = idx !== -1 ? notes[idx] : undefined;
    let changed = false;

    if (existing) {
      const newTitle = this.els.editModalTitle.value.trim();
      const newDesc = this.els.editModalDescription.value.trim();
      changed =
        existing.title !== newTitle ||
        existing.description !== newDesc ||
        existing.pinned !== editingDraft.pinned ||
        existing.color !== editingDraft.color ||
        !areStringArraysEqual(existing.tags, editingDraft.tags) ||
        !areNoteImageArraysEqual(existing.images || [], editingDraft.images);
      if (changed) {
        notes[idx] = {
          ...existing,
          title: newTitle,
          description: newDesc,
          pinned: editingDraft.pinned,
          color: editingDraft.color,
          tags: [...editingDraft.tags],
          images: [...editingDraft.images],
          updatedAt: Date.now(),
        };
      }
    }

    this.host.setEditingNoteId(null);
    this.host.setEditingDraft(null);
    this.els.editModalBackdrop.classList.add('hidden');
    return changed;
  }

  private buildNoteFromComposer(): Note | null {
    const composer = this.host.getComposer();
    const title = this.els.composerTitle.value.trim();
    const description = this.els.composerDescription.value.trim();
    if (!title && !description && composer.images.length === 0) {
      return null;
    }
    const now = Date.now();
    return {
      id: createId('note'),
      title,
      description,
      images: [...composer.images],
      tags: [...composer.tags],
      pinned: composer.pinned,
      color: composer.color,
      createdAt: now,
      updatedAt: now,
    };
  }

  public commitOpenDraftsToState(): boolean {
    let dirty = false;
    if (this.host.getEditingNoteId() && this.host.getEditingDraft() && this.applyEditModalDraftToState()) {
      dirty = true;
    }
    if (this.isComposerExpanded()) {
      const newNote = this.buildNoteFromComposer();
      if (newNote) {
        this.host.getNotes().unshift(newNote);
        dirty = true;
      }
      this.resetComposer();
    }
    return dirty;
  }

  public openEditModal(noteId: string): void {
    const note = this.host.getNotes().find((n) => n.id === noteId);
    if (!note) return;

    const draft: EditingDraft = {
      title: note.title,
      description: note.description,
      pinned: note.pinned,
      color: note.color || 'default',
      tags: [...note.tags],
      images: [...(note.images || [])],
    };
    this.host.setEditingNoteId(noteId);
    this.host.setEditingDraft(draft);

    this.els.editModalTitle.value = draft.title;
    this.els.editModalDescription.value = draft.description;
    this.els.editModalCard.setAttribute('data-color', draft.color);
    this.els.editModalPinBtn.classList.toggle('active', draft.pinned);
    this.els.editModalTimestamp.textContent = `Edited ${formatTimestamp(note.updatedAt)}`;
    updateColorDots(this.els.editModalColorPicker, draft.color);
    this.renderEditModalImages();
    this.renderEditModalTags();

    this.els.editModalTagPopover.classList.add('hidden');
    this.els.editModalImagePopover.classList.add('hidden');
    this.els.editModalBackdrop.classList.remove('hidden');
    autoResizeTextarea(this.els.editModalDescription);
    this.els.editModalDescription.focus();
  }

  public async saveComposerNote(): Promise<void> {
    const newNote = this.buildNoteFromComposer();
    if (!newNote) {
      this.resetComposer();
      await this.host.onFlushExternalUpdate();
      return;
    }

    this.resetComposer();
    await this.host.onCommitMutation(() => {
      this.host.getNotes().unshift(newNote);
    });
    await this.host.onFlushExternalUpdate();
  }

  public async saveAndCloseEditModal(): Promise<void> {
    if (!this.host.getEditingNoteId() || !this.host.getEditingDraft()) {
      this.els.editModalBackdrop.classList.add('hidden');
      return;
    }

    const changed = this.applyEditModalDraftToState();
    this.host.onRenderAll();

    if (changed) {
      try {
        await this.host.onPersistVault();
      } catch (err) {
        console.warn('Failed to persist edited note:', err);
      }
    }

    await this.host.onFlushExternalUpdate();
  }

  public handleGlobalPaste(e: ClipboardEvent): boolean {
    const target = e.target as Node | null;
    if (target && (this.els.noteComposer.contains(target) || this.els.editModalCard.contains(target))) {
      return false;
    }
    const surface = this.isEditModalOpen() ? this.editModalSurface : this.composerSurface;
    void surface.handleClipboardPaste(e);
    return true;
  }

  public clearSensitiveDom(): void {
    this.resetComposer();
    this.els.editModalTitle.value = '';
    this.els.editModalDescription.value = '';
    this.els.editModalImagesRow.innerHTML = '';
    this.els.editModalTagsRow.innerHTML = '';
    this.els.editModalTimestamp.textContent = '';
    this.els.composerTagSearch.value = '';
    this.els.composerTagOptions.innerHTML = '';
    this.els.composerTagPopover.classList.add('hidden');
    this.els.composerImagePopover.classList.add('hidden');
    this.els.composerImageStatus.textContent = '';
    this.els.editModalTagSearch.value = '';
    this.els.editModalTagOptions.innerHTML = '';
    this.els.editModalTagPopover.classList.add('hidden');
    this.els.editModalImagePopover.classList.add('hidden');
    this.els.editModalImageStatus.textContent = '';
    this.els.composerImageUrlInput.value = '';
    this.els.editModalImageUrlInput.value = '';
    this.els.editModalBackdrop.classList.add('hidden');
  }

  private bindEvents(): void {
    this.els.composerSaveBtn.addEventListener('click', () => {
      void this.saveComposerNote();
    });

    this.els.composerCancelBtn.addEventListener('click', () => {
      this.resetComposer();
      void this.host.onFlushExternalUpdate();
    });

    document.addEventListener('click', (e) => {
      const target = e.target as Node | null;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      const insideComposer =
        path.includes(this.els.noteComposer) ||
        (target !== null && this.els.noteComposer.contains(target));
      if (this.isComposerExpanded() && target && !insideComposer) {
        void this.saveComposerNote();
      }
      this.composerSurface.closePopoversIfOutside(target);
      this.editModalSurface.closePopoversIfOutside(target);
    });

    this.els.editModalDeleteBtn.addEventListener('click', async () => {
      const editingId = this.host.getEditingNoteId();
      if (!editingId) return;
      const deleted = await this.host.onDeleteNote(editingId);
      if (deleted) {
        this.host.setEditingNoteId(null);
        this.host.setEditingDraft(null);
        this.els.editModalBackdrop.classList.add('hidden');
        await this.host.onFlushExternalUpdate();
      }
    });

    this.els.editModalSaveBtn.addEventListener('click', () => {
      void this.saveAndCloseEditModal();
    });

    this.els.editModalBackdrop.addEventListener('click', (e) => {
      if (e.target === this.els.editModalBackdrop) {
        void this.saveAndCloseEditModal();
      }
    });
  }
}
