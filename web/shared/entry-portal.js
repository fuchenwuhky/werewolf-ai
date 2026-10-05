/** Local-player entry screen. This is a chooser, not an online authentication promise. */
'use strict';
(function (root) {
  function open({ profiles, currentId, renderAvatar, onSelect, onManage }) {
    const usable = (profiles || []).filter((profile) => !profile.archivedAt);
    const previousFocus = document.activeElement;
    const app = document.getElementById('app') || document.getElementById('m-app');
    const previousInert = app.inert;
    const localized = (element, key) => {
      element.setAttribute('data-i18n', key);
      element.textContent = root.I18N.t(key);
    };
    const layer = document.createElement('div');
    layer.className = 'ng-entry';
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    layer.setAttribute('aria-labelledby', 'ng-entry-title');
    const left = document.createElement('div');
    left.className = 'ng-entry-brand';
    const mark = document.createElement('img');
    mark.src = (location.pathname.startsWith('/m/') ? '../' : '') + 'assets/brand/wolf-emblem.svg';
    mark.alt = '';
    mark.width = 108;
    mark.height = 108;
    left.appendChild(mark);
    const appName = document.createElement('h1');
    localized(appName, 'home.brand');
    left.appendChild(appName);
    const eyebrow = document.createElement('p');
    eyebrow.className = 'ng-inscription';
    localized(eyebrow, 'entry.eyebrow');
    left.appendChild(eyebrow);
    const line = document.createElement('span');
    line.className = 'ng-entry-divider';
    left.appendChild(line);
    const verse = document.createElement('h2');
    localized(verse, 'entry.verse');
    left.appendChild(verse);
    const description = document.createElement('p');
    description.className = 'ng-entry-description';
    localized(description, 'entry.description');
    left.appendChild(description);
    const panel = document.createElement('section');
    panel.className = 'ng-entry-panel';
    const title = document.createElement('h2');
    title.id = 'ng-entry-title';
    localized(title, 'entry.title');
    const heading = document.createElement('div');
    heading.className = 'ng-entry-heading';
    heading.appendChild(title);
    panel.appendChild(heading);
    const subtitle = document.createElement('p');
    localized(subtitle, 'entry.subtitle');
    panel.appendChild(subtitle);
    const list = document.createElement('div');
    list.className = 'ng-entry-list';
    list.setAttribute('role', 'radiogroup');
    list.setAttribute('data-i18n-aria', 'entry.playersAria');
    list.setAttribute('aria-label', root.I18N.t('entry.playersAria'));
    let selected = usable.some((profile) => profile.id === currentId) ? currentId : (usable[0] && usable[0].id);
    const selectVisual = () => {
      for (const row of list.querySelectorAll('.ng-entry-row')) {
        const active = row.dataset.profileId === selected;
        row.setAttribute('aria-checked', String(active));
        row.classList.toggle('selected', active);
      }
      enter.textContent = selected ? root.I18N.t('entry.enterAs', { name: root.I18N.profileName(usable.find(profile => profile.id === selected)) }) : root.I18N.t('entry.selectFirst');
      enter.disabled = !selected;
    };
    for (const profile of usable) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'ng-entry-row';
      row.dataset.profileId = profile.id;
      row.setAttribute('role', 'radio');
      const avatar = document.createElement('span');
      avatar.className = 'ng-entry-avatar';
      renderAvatar(avatar, profile);
      row.appendChild(avatar);
      const detail = document.createElement('span');
      const nick = document.createElement('b');
      nick.textContent = root.I18N.profileName(profile);
      detail.appendChild(nick);
      const label = document.createElement('small');
      localized(label, profile.id === currentId ? 'entry.current' : 'entry.local');
      detail.appendChild(label);
      row.appendChild(detail);
      row.addEventListener('click', () => { selected = profile.id; selectVisual(); });
      row.addEventListener('dblclick', () => { selected = profile.id; enter.click(); });
      list.appendChild(row);
    }
    panel.appendChild(list);
    const enter = document.createElement('button');
    enter.type = 'button';
    enter.className = 'btn primary ng-entry-enter';
    enter.addEventListener('click', () => { if (selected) { onSelect(selected); close(); } });
    panel.appendChild(enter);
    const create = document.createElement('button');
    create.type = 'button';
    create.className = 'btn ghost ng-entry-create';
    localized(create, 'entry.manage');
    create.addEventListener('click', () => { close(); onManage(); });
    panel.appendChild(create);
    const note = document.createElement('p');
    note.className = 'ng-entry-note';
    localized(note, 'entry.note');
    panel.appendChild(note);
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'ng-entry-close';
    localized(dismiss, 'common.close');
    dismiss.setAttribute('data-i18n-aria', 'entry.closeAria');
    dismiss.setAttribute('aria-label', root.I18N.t('entry.closeAria'));
    heading.appendChild(dismiss);
    layer.append(left, panel);
    document.body.appendChild(layer);
    app.inert = true;
    const languageChanged = () => {
      for (const row of list.querySelectorAll('.ng-entry-row')) {
        const profile = usable.find(p => p.id === row.dataset.profileId);
        row.querySelector('b').textContent = root.I18N.profileName(profile);
        renderAvatar(row.querySelector('.ng-entry-avatar'), profile);
      }
      selectVisual();
    };
    document.addEventListener('ww:languagechange', languageChanged);
    const close = () => {
      document.removeEventListener('ww:languagechange', languageChanged);
      app.inert = previousInert;
      layer.remove();
      if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
    };
    dismiss.addEventListener('click', close);
    layer.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); close(); }
      if (event.key !== 'Tab') return;
      const controls = [...layer.querySelectorAll('button:not(:disabled)')];
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    });
    selectVisual();
    (list.querySelector('.selected') || create).focus();
  }
  root.WWEntryPortal = { open };
})(typeof window !== 'undefined' ? window : globalThis);
