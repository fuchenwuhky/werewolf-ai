/* Mobile setup: one roster, one guest editor. No network or match state lives here. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WWSetupRosterUI = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  function create(env) {
    const { I18N, el, ln, lb, Cast, document } = env;
    function context() {
      const wizard = env.wizard(), roster = env.roster(), ticket = env.guard().begin(wizard.profileId);
      return { wizard, roster, current: () => env.profileId() === wizard.profileId && env.wizard() === wizard
        && env.roster() === roster && env.guard().isCurrent(ticket) && !env.locked() };
    }
    function watchLocale(paint) {
      document.addEventListener('ww:languagechange', paint);
      return () => document.removeEventListener('ww:languagechange', paint);
    }
    function nameOf(roster, seat) {
      return roster.display(seat, 'name', I18N.getLocale()).value || I18N.t('setup.seatOption', { n: seat });
    }
    function list(ctx = context(), returnSeat) {
      if (!ctx.current()) return;
      ctx.roster.ensure(env.seats()); env.persist();
      const body = el('div', 'setup-roster'), rows = el('div', 'setup-roster-list'), foot = el('div', 'btnrow');
      body.append(ln('p', 'hint', 'roster.help'), rows);
      const random = lb('btn ghost', 'players.randNames'), done = lb('btn primary', 'common.close');
      random.id = 'm-roster-random'; done.id = 'm-roster-done';
      const paint = () => {
        if (!ctx.current()) { random.disabled = true; return; }
        const previousScroll = env.scrollTop?.() || 0;
        rows.replaceChildren();
        for (const seat of env.seats()) {
          const row = el('div', 'setup-roster-row'); row.dataset.seat = seat;
          const number = el('span', 'setup-roster-seat', String(seat)), copy = el('div', 'setup-roster-copy');
          const name = el('strong', null, nameOf(ctx.roster, seat)); name.title = name.textContent;
          const personality = ctx.roster.display(seat, 'personality', I18N.getLocale());
          copy.append(name, el('span', null, personality.value || I18N.t(personality.originalKept ? 'roster.needsEnglish' : 'roster.inherit')));
          const edit = lb('btn ghost', 'roster.edit', null, { seat }); edit.dataset.editSeat = seat;
          edit.addEventListener('click', () => editor(ctx, seat));
          row.append(number, copy, edit); rows.appendChild(row);
        }
        env.restoreScroll?.(previousScroll);
      };
      random.addEventListener('click', () => {
        if (!ctx.current() || ctx.roster.hasCustomNames(env.seats()) && !env.confirm(I18N.t('players.randomizeAiConfirm'))) return;
        ctx.roster.randomize(env.seats()); env.persist(); paint(); env.flash(I18N.t('players.aiNamesRandomized'));
      });
      done.addEventListener('click', env.dismiss);
      foot.append(random, done); paint();
      env.openSheet(I18N.t('roster.title'), body, foot, { titleKey: 'roster.title', onTeardown: watchLocale(paint) });
      if (returnSeat) rows.querySelector?.(`[data-edit-seat="${returnSeat}"]`)?.focus({ preventScroll: true });
    }
    function editor(ctx, seat) {
      if (!ctx.current() || !env.seats().includes(seat)) return;
      const working = Cast.createSetupRoster(env.meta(), ctx.roster.snapshot()), original = JSON.stringify(working.snapshot());
      const body = el('div', 'setup-roster-editor'), fields = el('div'), foot = el('div', 'btnrow');
      body.append(ln('p', 'hint', 'roster.styleOnly'), fields);
      const back = lb('btn ghost', 'roster.back'), save = lb('btn primary', 'roster.save');
      back.id = 'm-roster-back'; save.id = 'm-roster-save'; foot.append(back, save);
      let live = true, inputs = [], paintedLocale = I18N.getLocale(), customMode = false, focusId = '';
      function capture() {
        for (const { node, field } of inputs) {
          if (node.dataset.paintValue === node.value) continue;
          const next = [...node.value].slice(0, field === 'name' ? 20 : 200).join('');
          node.value = next; working.edit(seat, field, next, paintedLocale); node.dataset.paintValue = next;
        }
      }
      const dirty = () => { capture(); return JSON.stringify(working.snapshot()) !== original; };
      function leave() {
        if (!live) return true;
        if (!ctx.current()) return false;
        if (dirty() && !env.confirm(I18N.t('roster.discard'))) return true;
        list(ctx, seat); return true; // One back dismisses the editor, not the entire setup.
      }
      function paint() {
        if (!live) return;
        if (!ctx.current()) { save.disabled = true; back.disabled = true; return; }
        capture(); paintedLocale = I18N.getLocale(); fields.replaceChildren(); inputs = [];
        function originalNotice(field, copy, control) {
          if (!copy.originalKept) return;
          const wrap = el('div', 'setup-roster-original'), hint = ln('p', 'hint', 'players.aiOriginalKept');
          hint.id = `m-roster-kept-${field}`; control.setAttribute('aria-describedby', hint.id);
          const clear = lb('btn ghost setup-roster-clear', field === 'name' ? 'roster.clearName' : 'roster.clearPersona');
          clear.dataset.clearField = field;
          clear.addEventListener('click', () => { if (ctx.current()) { capture(); working.clear(seat, field); customMode = false; paint(); } });
          wrap.append(hint, clear); fields.appendChild(wrap);
        }
        const language = el('select'); language.id = 'm-roster-language';
        for (const [locale, key] of [['zh-CN', 'roster.languageZh'], ['en-US', 'roster.languageEn']]) {
          const option = ln('option', null, key); option.value = locale; language.appendChild(option);
        }
        language.value = paintedLocale;
        const languageLabel = ln('label', null, 'roster.language'); languageLabel.htmlFor = language.id; languageLabel.appendChild(language); fields.appendChild(languageLabel);
        language.addEventListener('change', () => { if (ctx.current()) { capture(); focusId = language.id; I18N.setLang(language.value); } });
        const name = working.display(seat, 'name', paintedLocale);
        const nameLabel = ln('label', null, 'players.aiNameLabel', { seat }), input = el('input');
        input.id = 'm-roster-name'; input.value = name.value; input.dataset.paintValue = name.value; input.maxLength = 40;
        nameLabel.htmlFor = input.id; nameLabel.appendChild(input); fields.appendChild(nameLabel);
        I18N.bind(input, name.originalKept && !name.hasEnglish ? 'players.keptNamePlaceholder' : 'players.aiNamePlaceholder', { seat }, 'placeholder');
        inputs.push({ node: input, field: 'name' }); input.addEventListener('input', capture);
        originalNotice('name', name, input);
        const personaCopy = working.display(seat, 'personality', paintedLocale);
        const personaLabel = ln('label', null, 'roster.persona'), preset = el('select'); preset.id = 'm-roster-persona';
        const inherited = ln('option', null, 'roster.inherit'); inherited.value = ''; preset.appendChild(inherited);
        for (const persona of env.meta().personas || []) {
          const option = el('option', null, Cast.persona(persona, paintedLocale).name); option.value = persona.id; preset.appendChild(option);
        }
        const custom = ln('option', null, 'roster.custom'); custom.value = '__custom__'; preset.appendChild(custom);
        const raw = working.snapshot().find(row => row.seat === seat).personality;
        preset.value = (env.meta().personas || []).some(p => p.id === raw) ? raw : raw || customMode ? '__custom__' : '';
        personaLabel.htmlFor = preset.id; personaLabel.appendChild(preset); fields.appendChild(personaLabel);
        const customLabel = ln('label', null, 'players.aiPersonaLabel', { seat }), text = el('textarea'); text.id = 'm-roster-style';
        text.value = personaCopy.value; text.dataset.paintValue = personaCopy.value; text.maxLength = 400; text.rows = 4;
        customLabel.htmlFor = text.id; customLabel.appendChild(text); customLabel.hidden = preset.value !== '__custom__'; fields.appendChild(customLabel);
        I18N.bind(text, personaCopy.originalKept && !personaCopy.hasEnglish ? 'players.keptPersonaPlaceholder' : 'players.aiPersonaPlaceholder', { seat }, 'placeholder');
        inputs.push({ node: text, field: 'personality' }); text.addEventListener('input', capture);
        preset.addEventListener('change', () => {
          if (!ctx.current()) return;
          capture();
          customMode = preset.value === '__custom__';
          if (!customMode) { working.clear(seat, 'personality'); working.edit(seat, 'personality', preset.value, paintedLocale); focusId = preset.id; paint(); }
          else { customLabel.hidden = false; text.focus(); }
        });
        originalNotice('personality', personaCopy, text);
        fields.appendChild(ln('p', 'hint', 'roster.nameHint'));
        if (focusId) { fields.querySelector?.('#' + focusId)?.focus({ preventScroll: true }); focusId = ''; }
      }
      back.addEventListener('click', leave);
      save.addEventListener('click', () => {
        if (!live || !ctx.current()) return;
        capture(); working.ensure(env.seats()); env.replace(working); env.persist(); env.flash(I18N.t('roster.saved', { seat }));
        list(context(), seat);
      });
      paint();
      env.openSheet(I18N.t('roster.guest', { seat }), body, foot, { titleKey: 'roster.guest', titleVars: { seat }, vetoClose: leave,
        onTeardown: () => { live = false; unwatch(); env.registerDirty(null, dirty); } });
      const unwatch = watchLocale(paint); env.registerDirty(dirty);
    }
    return Object.freeze({ open: () => list() });
  }
  return Object.freeze({ create });
});
