/** Bounded DOM, complete authorized history. Paging never changes the source cache or the night queue. */
'use strict';
(function (root) {
  const THRESHOLD = 160, PAGE_SIZE = 80, readers = new WeakMap();
  const instant = (box, top) => {
    const behavior = box.style.scrollBehavior;
    try { box.style.scrollBehavior = 'auto'; box.scrollTop = top; }
    finally { box.style.scrollBehavior = behavior; }
  };
  function canShow(event, state) {
    if (event.visibleTo === 'god' && !state.godMode) return false;
    if (Array.isArray(event.visibleTo) && !state.godMode && (!event.visibleTo.includes(state.view?.me?.seat)
      || state.roleRevealed === false && !state.view?.finished)) return false;
    return !['vote_progress', 'ai_thinking', 'await_input', 'llm_error'].includes(event.type);
  }
  function create(box, options) {
    readers.get(box)?.dispose();
    let initialAnchor = root.WWPublicHistoryUI.timelineAnchor(box);
    const doc = box.ownerDocument, rows = doc.createElement('div'), nav = doc.createElement('nav');
    rows.className = 'timeline-segment'; nav.className = 'timeline-navigation';
    box.classList?.add('timeline-paged');
    const button = (symbol, key, action) => {
      const node = doc.createElement('button'); node.type = 'button'; node.className = 'btn ghost timeline-page-button';
      node.textContent = symbol; node.dataset.timelineAction = action;
      node._labelKey = key; nav.appendChild(node); return node;
    };
    const earlier = button('‹', 'game.earlierEvents', 'earlier'), range = doc.createElement('span');
    range.className = 'timeline-range'; range.setAttribute('aria-live', 'polite'); range.setAttribute('aria-atomic', 'true'); nav.appendChild(range);
    const later = button('›', 'game.laterEvents', 'later'), latest = button('↓', 'game.latestTitle', 'latest');
    box.prepend(nav); nav.after(rows);
    // Existing short histories are moved, not rendered for a second time when crossing the threshold.
    let nodes = new Map();
    for (const node of [...box.querySelectorAll('[data-event-seq]')]) { nodes.set(Number(node.dataset.eventSeq), node); rows.appendChild(node); }
    let items = [], start = 0, depth = 0, dirty = true, following = true, disposed = false, scheduled = false;
    const anchor = () => root.WWPublicHistoryUI.timelineAnchor(box);
    const tailStart = () => Math.floor(Math.max(0, items.length - 1) / PAGE_SIZE) * PAGE_SIZE;
    const locked = () => !!box.closest?.('[inert]');
    const labels = () => {
      nav.setAttribute('aria-label', options.I18N.t('game.historyNavigation'));
      for (const node of [earlier, later, latest]) {
        const text = options.I18N.t(node._labelKey); node.setAttribute('aria-label', text); node.title = text;
      }
      const text = options.I18N.t('game.eventRange', { from: items.length ? start + 1 : 0, to: Math.min(start + PAGE_SIZE, items.length), total: items.length });
      const description = options.I18N.t('game.eventRangeLabel', { from: items.length ? start + 1 : 0, to: Math.min(start + PAGE_SIZE, items.length), total: items.length });
      if (range.textContent !== text) range.textContent = text;
      range.title = description; range.setAttribute('aria-label', description);
      earlier.disabled = start === 0; later.disabled = start >= tailStart(); latest.disabled = following && start >= tailStart();
    };
    const collect = () => {
      if (!dirty) return;
      items = [...options.getEvents().values()].filter(e => options.canShow(e)).sort((a, b) => a.seq - b.seq);
      dirty = false;
    };
    function paint(saved, repaint = false) {
      const wasDirty = dirty;
      collect();
      if (following && !locked()) start = tailStart();
      start = Math.min(start, tailStart());
      if (!wasDirty && !repaint) { labels(); return; }
      const next = new Map();
      for (const event of items.slice(start, start + PAGE_SIZE)) {
        const node = !repaint && nodes.get(event.seq) || options.render(event);
        if (node) next.set(event.seq, node);
      }
      // Unchanged frames do not detach focused rows or run layout over the full source history.
      const changed = repaint || nodes.size !== next.size || [...next].some(([seq, node]) => nodes.get(seq) !== node);
      if (changed) {
        const fragment = doc.createDocumentFragment();
        for (const node of next.values()) fragment.appendChild(node);
        rows.replaceChildren(fragment);
      }
      nodes = next; labels();
      if (following && !locked()) instant(box, box.scrollHeight);
      else if (saved) root.WWPublicHistoryUI.restoreTimelineAnchor(box, saved);
    }
    function navigate(next, seq) {
      collect(); start = Math.max(0, Math.min(next, tailStart())); following = false;
      dirty = true;
      paint(null); const target = seq ? nodes.get(Number(seq)) : rows.firstElementChild;
      if (target) instant(box, box.scrollTop + target.getBoundingClientRect().top - box.getBoundingClientRect().top - nav.offsetHeight);
      else instant(box, 0);
      options.onNavigate?.(false);
    }
    earlier.addEventListener('click', () => navigate(start - PAGE_SIZE));
    later.addEventListener('click', () => navigate(start + PAGE_SIZE));
    latest.addEventListener('click', () => api.latest());
    const api = {
      begin(follow) { if (depth++ === 0) { api.saved = initialAnchor || anchor(); initialAnchor = null; following = !!follow; } },
      changed() {
        dirty = true;
        if (!depth && !scheduled) {
          scheduled = true;
          root.requestAnimationFrame(() => { scheduled = false; if (!disposed && !depth) paint(anchor()); });
        }
      },
      end() { if (depth > 0 && --depth === 0) { paint(api.saved); api.saved = null; } },
      atLatest: () => start >= tailStart(),
      inBatch: () => depth > 0,
      setFollowing(value) { following = !!value; labels(); },
      latest() { following = true; dirty = true; paint(null); options.onNavigate?.(true); },
      reveal(seq) {
        collect(); const index = items.findIndex(e => e.seq === Number(seq));
        if (index < 0 || index >= start && index < start + PAGE_SIZE) return false;
        navigate(Math.floor(index / PAGE_SIZE) * PAGE_SIZE, seq); return true;
      },
      repaint() { dirty = true; paint(anchor(), true); },
      canShow: options.canShow,
      dispose() { disposed = true; readers.delete(box); box.classList?.remove('timeline-paged'); nav.remove(); rows.remove(); nodes.clear(); items = []; api.saved = null; initialAnchor = null; },
      // Diagnostics expose counts, never tokens, source text or an alternate source cache.
      snapshot: () => ({ total: items.length, start, mounted: nodes.size, pageSize: PAGE_SIZE, following }),
    };
    readers.set(box, api); return api;
  }
  /** Keep the last stable reading anchor before width/keyboard layout changes, not after them. */
  function watchViewport(box, options) {
    let saved = null, width = 0, height = 0, disposed = false;
    const remember = () => {
      if (!box.clientWidth || !box.clientHeight) return;
      width = box.clientWidth; height = box.clientHeight;
      saved = root.WWPublicHistoryUI.timelineAnchor(box);
      saved.pinned = !!options.isFollowing();
    };
    const scroll = () => { if (width === box.clientWidth && height === box.clientHeight) remember(); };
    const resize = () => {
      if (disposed || !box.clientWidth || !box.clientHeight || width === box.clientWidth && height === box.clientHeight) return;
      if (saved) root.WWPublicHistoryUI.restoreTimelineAnchor(box, saved);
      options.onRestore?.(!!saved?.pinned); remember();
    };
    const observer = root.ResizeObserver ? new root.ResizeObserver(resize) : null;
    observer?.observe(box); box.addEventListener('scroll', scroll, { passive: true }); root.addEventListener?.('resize', resize);
    remember();
    return { remember, isResizing: () => width !== box.clientWidth || height !== box.clientHeight,
      dispose() { disposed = true; observer?.disconnect(); box.removeEventListener('scroll', scroll); root.removeEventListener?.('resize', resize); saved = null; } };
  }
  const api = { THRESHOLD, PAGE_SIZE, canShow, create, watchViewport, get: box => readers.get(box) };
  root.WWTimelineReader = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
