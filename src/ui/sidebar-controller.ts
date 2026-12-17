/**
 * Crypsy — Sidebar Navigation, Sections, Inline Rename & Filter Banner Controller
 * Owns sidebar/filter DOM refs, sidebar rendering, inline rename UX,
 * and sidebar event delegation.
 */

import { buildTagContextMenuEntries } from './app-context-menus';
import { type ContextMenuController, shouldBypassCustomContextMenu } from './context-menu';
import type { ActiveFilter, Board, Note } from '../types';
import { byId, escapeHtml, normalizeTag } from '../utils';

export function startInlineSidebarRename(
  rowEl: HTMLElement,
  initialValue: string,
  onCommit: (nextValue: string) => void | Promise<void>,
  onCancel: () => void
): void {
  const labelSpan = rowEl.querySelector<HTMLElement>('.nav-label');
  if (!labelSpan) return;

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'sidebar-inline-rename-input';
  input.value = initialValue;
  labelSpan.replaceWith(input);
  input.focus();
  input.select();

  let done = false;
  const finish = (save: boolean): void => {
    if (done) return;
    done = true;
    const val = input.value;
    if (save) {
      void onCommit(val);
    } else {
      onCancel();
    }
  };

  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

export interface SidebarSectionPrefs {
  boardsSectionExpanded: boolean;
  tagsSectionExpanded: boolean;
  guideSectionExpanded: boolean;
}

export interface SidebarHost {
  getNotes: () => Note[];
  getBoards: () => Board[];
  getTags: () => string[];
  getActiveFilter: () => ActiveFilter;
  setActiveFilter: (filter: ActiveFilter) => void;
  getSearchQuery: () => string;
  clearSearchQuery: () => void;
  getActiveBoardId: () => string | null;
  getSectionPrefs: () => SidebarSectionPrefs;
  setSectionPrefs: (patch: Partial<SidebarSectionPrefs>) => void;
  savePreferences: () => void;
  isBoardEditorOpen: () => boolean;
  closeBoardEditor: () => void;
  openBoardEditor: (boardId: string) => void;
  createBoard: (rawTitle?: string) => Promise<void>;
  deleteBoard: (boardId: string) => Promise<void>;
  openBoardContextMenu: (
    clientX: number,
    clientY: number,
    board: Board,
    sidebarRowEl?: HTMLElement
  ) => void;
  addTag: (tag: string) => Promise<void>;
  renameTag: (oldTag: string, nextTag: string) => Promise<void>;
  deleteTag: (tag: string) => Promise<void>;
  renderAll: () => void;
  fitBoardMinimaps: () => void;
  contextMenu: ContextMenuController;
  getLockOverlayEl: () => HTMLElement;
}

export class SidebarController {
  private readonly host: SidebarHost;
  private readonly els = {
    sidebar: byId('sidebar'),
    sidebarToggleBtn: byId<HTMLButtonElement>('sidebarToggleBtn'),
    toggleBoardsSectionBtn: byId<HTMLButtonElement>('toggleBoardsSectionBtn'),
    sidebarBoardsContent: byId('sidebarBoardsContent'),
    sidebarBoardsList: byId('sidebarBoardsList'),
    newBoardForm: byId<HTMLFormElement>('newBoardForm'),
    newBoardInput: byId<HTMLInputElement>('newBoardInput'),
    toggleTagsSectionBtn: byId<HTMLButtonElement>('toggleTagsSectionBtn'),
    sidebarTagsContent: byId('sidebarTagsContent'),
    sidebarTagsList: byId('sidebarTagsList'),
    newTagForm: byId<HTMLFormElement>('newTagForm'),
    newTagInput: byId<HTMLInputElement>('newTagInput'),
    toggleGuideSectionBtn: byId<HTMLButtonElement>('toggleGuideSectionBtn'),
    sidebarGuideContent: byId('sidebarGuideContent'),
    countAll: byId('countAll'),
    countPinned: byId('countPinned'),
    countBoards: byId('countBoards'),
    boardsActionBar: byId('boardsActionBar'),
    createBoardHeroBtn: byId<HTMLButtonElement>('createBoardHeroBtn'),
    composerWrapper: byId('composerWrapper'),
    activeFilterBanner: byId('activeFilterBanner'),
    activeFilterText: byId('activeFilterText'),
    resetFilterBtn: byId<HTMLButtonElement>('resetFilterBtn'),
  };

  constructor(host: SidebarHost) {
    this.host = host;
    this.bindEvents();
  }

  public closeIfMobile(): void {
    if (typeof window !== 'undefined' && window.innerWidth <= 768) {
      this.els.sidebar.classList.add('collapsed');
    }
  }

  public applySectionsUI(): void {
    const prefs = this.host.getSectionPrefs();
    this.els.toggleBoardsSectionBtn.setAttribute('aria-expanded', String(prefs.boardsSectionExpanded));
    this.els.toggleBoardsSectionBtn.title = prefs.boardsSectionExpanded
      ? 'Collapse Boards'
      : 'Expand Boards';
    this.els.sidebarBoardsContent.classList.toggle('hidden', !prefs.boardsSectionExpanded);

    this.els.toggleTagsSectionBtn.setAttribute('aria-expanded', String(prefs.tagsSectionExpanded));
    this.els.toggleTagsSectionBtn.title = prefs.tagsSectionExpanded ? 'Collapse Tags' : 'Expand Tags';
    this.els.sidebarTagsContent.classList.toggle('hidden', !prefs.tagsSectionExpanded);

    this.els.toggleGuideSectionBtn.setAttribute('aria-expanded', String(prefs.guideSectionExpanded));
    this.els.toggleGuideSectionBtn.title = prefs.guideSectionExpanded
      ? 'Collapse Quick Guide'
      : 'Expand Quick Guide';
    this.els.sidebarGuideContent.classList.toggle('hidden', !prefs.guideSectionExpanded);
  }

  public renderSidebar(): void {
    const notes = this.host.getNotes();
    const boards = this.host.getBoards();
    const tags = this.host.getTags();
    const activeFilter = this.host.getActiveFilter();
    const activeBoardId = this.host.getActiveBoardId();

    this.els.countAll.textContent = String(notes.length);
    const pinnedCount =
      notes.filter((n) => n.pinned).length + boards.filter((b) => b.pinned).length;
    this.els.countPinned.textContent = String(pinnedCount);
    this.els.countBoards.textContent = String(boards.length);

    document.querySelectorAll('.sidebar-nav .nav-item[data-filter-type]').forEach((btn) => {
      const filterType = btn.getAttribute('data-filter-type');
      const isActive =
        activeFilter.type === filterType &&
        !activeFilter.tag &&
        !(filterType === 'boards' && activeBoardId);
      btn.classList.toggle('active', isActive);
    });

    const sortedBoards = [...boards].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
    this.els.sidebarBoardsList.innerHTML = sortedBoards
      .map((board) => {
        const isActive = activeBoardId === board.id;
        const itemCount = Number(board.items.length) || 0;
        return `
          <div class="nav-item sidebar-board-item ${isActive ? 'active' : ''}" data-open-board="${escapeHtml(board.id)}">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
              <rect x="3" y="3" width="8" height="8" rx="1.5"></rect>
              <rect x="13" y="3" width="8" height="5" rx="1.5"></rect>
              <rect x="13" y="10" width="8" height="11" rx="1.5"></rect>
              <rect x="3" y="13" width="8" height="8" rx="1.5"></rect>
            </svg>
            <span class="nav-label">${escapeHtml(board.title || 'Untitled Board')}</span>
            <span class="nav-count">${itemCount}</span>
            <button type="button" class="tag-delete-btn" data-delete-board="${escapeHtml(board.id)}" title="Delete board">&times;</button>
          </div>
        `;
      })
      .join('');

    this.els.sidebarTagsList.innerHTML = tags
      .map((tag) => {
        const count =
          notes.filter((n) => n.tags.includes(tag)).length +
          boards.filter((b) => b.tags.includes(tag)).length;
        const isActive = activeFilter.type === 'tag' && activeFilter.tag === tag;
        return `
          <div class="nav-item ${isActive ? 'active' : ''}" data-tag="${escapeHtml(tag)}">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
              <path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path>
              <line x1="7" y1="7" x2="7.01" y2="7"></line>
            </svg>
            <span class="nav-label">#${escapeHtml(tag)}</span>
            <span class="nav-count">${count}</span>
            <button type="button" class="tag-delete-btn" data-delete-tag="${escapeHtml(tag)}" title="Delete tag">&times;</button>
          </div>
        `;
      })
      .join('');
  }

  public renderFilterBanner(): void {
    const activeFilter = this.host.getActiveFilter();
    const searchQuery = this.host.getSearchQuery();
    const isBoardsView = activeFilter.type === 'boards';
    this.els.boardsActionBar.classList.toggle('hidden', !isBoardsView);
    this.els.composerWrapper.classList.toggle('hidden', isBoardsView);

    const parts: string[] = [];
    if (activeFilter.type === 'pinned') {
      parts.push('Filtered by: <strong>Pinned</strong>');
    } else if (isBoardsView && searchQuery.trim()) {
      parts.push('Scope: <strong>Boards</strong>');
    } else if (activeFilter.type === 'tag' && activeFilter.tag) {
      parts.push(`Filtered by tag: <strong>#${escapeHtml(activeFilter.tag)}</strong>`);
    }
    if (searchQuery.trim()) {
      parts.push(`Search: <strong>"${escapeHtml(searchQuery.trim())}"</strong>`);
    }

    if (parts.length > 0) {
      this.els.activeFilterText.innerHTML = parts.join(' &bull; ');
      this.els.activeFilterBanner.classList.remove('hidden');
    } else {
      this.els.activeFilterBanner.classList.add('hidden');
    }
  }

  public clearSensitiveDom(): void {
    this.els.newBoardInput.value = '';
    this.els.newTagInput.value = '';
    this.els.activeFilterText.innerHTML = '';
    this.els.activeFilterBanner.classList.add('hidden');
    this.els.sidebarBoardsList.innerHTML = '';
    this.els.sidebarTagsList.innerHTML = '';
    this.els.countAll.textContent = '0';
    this.els.countPinned.textContent = '0';
    this.els.countBoards.textContent = '0';
  }

  private bindEvents(): void {
    this.els.sidebarToggleBtn.addEventListener('click', () => {
      this.els.sidebar.classList.toggle('collapsed');
      this.host.fitBoardMinimaps();
      window.setTimeout(() => this.host.fitBoardMinimaps(), 220);
    });

    document.querySelectorAll('.sidebar-nav .nav-item[data-filter-type]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const type = btn.getAttribute('data-filter-type');
        if (type === 'all' || type === 'pinned' || type === 'boards') {
          this.host.setActiveFilter({ type, tag: null });
          this.closeIfMobile();
          if (this.host.isBoardEditorOpen()) {
            this.host.closeBoardEditor();
            return;
          }
          this.host.renderAll();
        }
      });
    });

    document.querySelector('.main-content')?.addEventListener('click', () => {
      this.closeIfMobile();
    });

    this.els.toggleBoardsSectionBtn.addEventListener('click', () => {
      const prefs = this.host.getSectionPrefs();
      this.host.setSectionPrefs({ boardsSectionExpanded: !prefs.boardsSectionExpanded });
      this.applySectionsUI();
      this.host.savePreferences();
    });

    this.els.newBoardForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw = this.els.newBoardInput.value;
      this.els.newBoardInput.value = '';
      await this.host.createBoard(raw);
    });

    this.els.createBoardHeroBtn.addEventListener('click', () => {
      void this.host.createBoard();
    });

    this.els.sidebarBoardsList.addEventListener('click', async (e) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const deleteBtn = target.closest('[data-delete-board]');
      if (deleteBtn) {
        e.stopPropagation();
        const boardId = deleteBtn.getAttribute('data-delete-board');
        if (boardId) {
          await this.host.deleteBoard(boardId);
        }
        return;
      }

      const boardItem = target.closest('[data-open-board]');
      if (boardItem) {
        const boardId = boardItem.getAttribute('data-open-board');
        if (boardId) {
          this.host.setActiveFilter({ type: 'boards', tag: null });
          this.closeIfMobile();
          this.host.openBoardEditor(boardId);
        }
      }
    });

    this.els.sidebarTagsList.addEventListener('click', async (e) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const deleteBtn = target.closest('[data-delete-tag]');
      if (deleteBtn) {
        e.stopPropagation();
        const tagToDelete = deleteBtn.getAttribute('data-delete-tag');
        if (tagToDelete) {
          await this.host.deleteTag(tagToDelete);
        }
        return;
      }

      const tagItem = target.closest('[data-tag]');
      if (tagItem) {
        const tag = tagItem.getAttribute('data-tag');
        if (!tag) return;
        this.host.setActiveFilter({ type: 'tag', tag });
        this.closeIfMobile();
        if (this.host.isBoardEditorOpen()) {
          this.host.closeBoardEditor();
          return;
        }
        this.host.renderAll();
      }
    });

    this.els.sidebarBoardsList.addEventListener('contextmenu', (e) => {
      if (shouldBypassCustomContextMenu(e, this.host.getLockOverlayEl())) return;
      const target = e.target as HTMLElement | null;
      const row = target?.closest<HTMLElement>('[data-open-board]');
      if (!row) return;
      const boardId = row.getAttribute('data-open-board');
      const board = this.host.getBoards().find((b) => b.id === boardId);
      if (!board) return;
      e.preventDefault();
      this.host.openBoardContextMenu(e.clientX, e.clientY, board, row);
    });

    this.els.sidebarTagsList.addEventListener('contextmenu', (e) => {
      if (shouldBypassCustomContextMenu(e, this.host.getLockOverlayEl())) return;
      const target = e.target as HTMLElement | null;
      const row = target?.closest<HTMLElement>('[data-tag]');
      if (!row) return;
      const tag = row.getAttribute('data-tag');
      if (!tag) return;
      e.preventDefault();
      this.host.contextMenu.open(
        e.clientX,
        e.clientY,
        buildTagContextMenuEntries(tag, {
          onFilter: () => {
            this.host.setActiveFilter({ type: 'tag', tag });
            if (this.host.isBoardEditorOpen()) {
              this.host.closeBoardEditor();
              return;
            }
            this.host.renderAll();
          },
          onRename: () =>
            startInlineSidebarRename(
              row,
              tag,
              (next) => this.host.renameTag(tag, next),
              () => this.renderSidebar()
            ),
          onDelete: () => this.host.deleteTag(tag),
        })
      );
    });

    this.els.newTagForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw = normalizeTag(this.els.newTagInput.value);
      if (!raw) return;
      this.els.newTagInput.value = '';
      this.host.setActiveFilter({ type: 'tag', tag: raw });
      await this.host.addTag(raw);
    });

    this.els.toggleTagsSectionBtn.addEventListener('click', () => {
      const prefs = this.host.getSectionPrefs();
      this.host.setSectionPrefs({ tagsSectionExpanded: !prefs.tagsSectionExpanded });
      this.applySectionsUI();
      this.host.savePreferences();
    });

    this.els.toggleGuideSectionBtn.addEventListener('click', () => {
      const prefs = this.host.getSectionPrefs();
      this.host.setSectionPrefs({ guideSectionExpanded: !prefs.guideSectionExpanded });
      this.applySectionsUI();
      this.host.savePreferences();
    });

    this.els.resetFilterBtn.addEventListener('click', () => {
      this.host.setActiveFilter({ type: 'all', tag: null });
      this.host.clearSearchQuery();
      this.host.renderAll();
    });
  }
}
