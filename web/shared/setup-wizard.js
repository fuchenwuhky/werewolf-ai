/**
 * setup-wizard.js —— **四步开局的纯逻辑**（双端复用；模式、板子、参与、确认）
 *
 * 为什么单独一层：开局的行为要求里有六条是**状态机语义**（确认前零建局、后退保留内容、
 * 单次提交锁、丢响应先查后建、冻结档案与参数、两轴不许混用），它们与具体是桌面还是手机无关。
 * 放进共享模块 ⇒ 一处实现、两处接线、Node 里可直接跑断言（`test/m3-wizard.test.js`）。
 *
 * ── 它复用而不是重写的东西（B12）────────────────────────────────────────────
 *   · `WWDraftStore`（`draft-store.js`）：草稿的**按档案**存储、`sanitizeDraft` 去密钥、
 *     `resolveMode`（新草稿默认试玩）、`modeDrift`（不静默切换模式）、`submitGate`（第 4 步之前
 *     不许建局；缺 Key/绑定失效/板子非法给原因与修复入口，**不静默降级**）、`createSubmitLock`。
 *
 * ── 三条容易写错的地方（本模块专门把它们变成结构性防线）──────────────────────
 *   ① **两轴不许混用**：`mode`（'mock' 试玩 / 'real' 真实）与 `participation`（'play' 我当玩家 /
 *      'watch' 纯观战）是两个维度。历史上真发生过把 'play' 送进 `resolveMode()`、被静默回落成
 *      'mock'、于是开局变试玩且身份翻牌遮罩永不出现、全程无异常的缺陷。
 *      本模块的做法：收到越界值**抛 TypeError**（响亮），绝不静默回落；只有"缺省"才回落。
 *   ② **冻结在前，await 在后**：最终提交用的载荷在**进入 await 之前**就从冻结快照拼好，
 *      之后再有人切档/改昵称都影响不到这一局 —— 结构上就不可能"await 创建结果后再去读当前档案"。
 *   ③ **丢响应不自动重建**：先把 UUID 与不含令牌的冻结输入落盘；失败后精确查询原请求，
 *      明确重试仍使用同一 UUID 和参数。旧版无 UUID 草稿只能人工核对，不能按数量解除锁。
 */
'use strict';
/* global require */
(function (global) {
  const D = (typeof module !== 'undefined' && module.exports && typeof require === 'function')
    ? require('./draft-store')
    : global.WWDraftStore;
  const L = (typeof module !== 'undefined' && module.exports && typeof require === 'function')
    ? require('./locale-state') : global.WWLocaleState;

  const SCHEMA_VERSION = 3;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function newRequestId() {
    if (global.crypto?.randomUUID) return global.crypto.randomUUID();
    if (global.crypto?.getRandomValues) {
      const bytes = global.crypto.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
      const h = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    }
    if (typeof require === 'function') return require('node:crypto').randomUUID();
    throw new Error('Secure creation identifiers are unavailable');
  }
  function toRequest(payload) {
    const body = { profileId: payload.profileId, requestId: payload.requestId,
      boardId: payload.boardId !== 'custom' ? payload.boardId : null,
      ...(payload.boardId === 'custom' ? { board: payload.board.roles } : {}),
      rules: payload.rules, players: payload.players, mock: payload.mode === 'mock', contentLocale: payload.contentLocale };
    if (payload.participation === 'play' && payload.mySeat === 'random') { body.mySeat = 'random'; body.myName = payload.nickname; }
    if (payload.mode === 'real') body.expectedModelConfigRevision = payload.expectedModelConfigRevision;
    return body;
  }
  function queryAttempt(api, snapshot) {
    if (!snapshot.profileId) return Promise.reject(new Error('Profile required'));
    if (!snapshot.requestId) return api('GET', `/api/profiles/${encodeURIComponent(snapshot.profileId)}/games`);
    return api('GET', `/api/game-creations/${encodeURIComponent(snapshot.requestId)}?profileId=${encodeURIComponent(snapshot.profileId)}`);
  }
  function validAttempt(value, profileId) {
    const object = v => v && typeof v === 'object' && !Array.isArray(v);
    return object(value) && UUID.test(value.requestId || '') && value.profileId === profileId
      && D.MODES.includes(value.mode) && PARTICIPATIONS.includes(value.participation)
      && ['en-US', 'zh-CN'].includes(value.contentLocale)
      && typeof value.boardId === 'string' && (value.boardId !== 'custom' || object(value.board?.roles))
      && object(value.rules) && Array.isArray(value.players) && value.players.length >= 4 && value.players.length <= 20
      && value.players.every(p => object(p) && typeof p.name === 'string' && typeof p.isHuman === 'boolean'
        && (p.personality === undefined || typeof p.personality === 'string'))
      && (value.mode === 'mock' || Number.isInteger(value.expectedModelConfigRevision) && value.expectedModelConfigRevision > 0);
  }
  /** The UI and state machine use the same four steps. */
  const STEPS = [
    { id: 'mode', label: '模式准备', hint: '选择试玩或真实对局；配置模型后返回这里' },
    { id: 'board', label: '板子与规则', hint: '模板、人数、身份组成、板规；高级选项默认折叠' },
    { id: 'participation', label: '参与与座位', hint: '玩家/观战、昵称、固定/随机座位、AI 来客说明' },
    { id: 'confirm', label: '确认开局', hint: '档案、板子、人数、座位策略、试玩/真实、模型配置状态' },
  ];
  /** 参与维度（与 mode 维度无关，见文件头 ①） */
  const PARTICIPATIONS = ['play', 'watch'];

  function clone(value) {
    if (value === null || typeof value !== 'object') return value;
    try { return JSON.parse(JSON.stringify(value)); } catch (_) { return null; }
  }

  function deepFreeze(value) {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(deepFreeze);
      Object.freeze(value);
    }
    return value;
  }

  function resultText(code, locale) {
    const en = String(locale || '').startsWith('en');
    const texts = {
      STEP_REQUIRED: ['请完成四步准备，并在确认页提交。', 'Complete all four steps before creating a match.'],
      BOARD_INVALID: ['板子人数或身份组成不合法，请返回检查。', 'Check the player count and role composition.'],
      MODEL_KEY_REQUIRED: ['真实对局需要已保存的 API Key；不会自动改成试玩。', 'Real play requires a saved API key. Practice will not be selected automatically.'],
      MODEL_BINDING_INVALID: ['模型绑定已失效，请返回模型设置修复。', 'The model binding is invalid. Repair it in model settings.'],
      CREATE_BUSY: ['正在提交或已经建局，请勿重复提交。', 'This match is being created or has already been created.'],
      CREATE_UNKNOWN: ['建局结果不明，已停止重复提交。请先检查本档案的对局，再明确确认是否重试。', 'The creation result is unknown. Check this profile’s matches before explicitly confirming a retry.'],
      CREATE_REJECTED: ['服务端拒绝了建局请求，请检查输入后重试。', 'The server rejected this request. Check your input before retrying.'],
      CREATE_DRAFT_STORAGE: ['无法保存本次开局请求，已停止提交。请释放设备存储或恢复浏览器存储权限后再确认。', 'Could not save this creation request. Nothing was submitted. Check device storage and browser storage access before confirming.'],
      CREATE_DRAFT_CORRUPT: ['本次开局记录不完整，不能自动重建。请从已有对局找回原局。', 'This creation draft is incomplete. Recover the original match from your saved matches; no replacement will be created.'],
      MODEL_CONFIG_CHANGED: ['模型配置已变化，请重新核对确认页；没有自动创建另一局。', 'Model settings changed. Review the confirmation page again; no replacement was created.'],
    };
    return (texts[code] || texts.CREATE_REJECTED)[en ? 1 : 0];
  }

  /**
   * 两轴的合法性检查（不抛错的版本，便于界面先问一句再决定）。
   * @returns {{ok:boolean, problems:string[], text:string}}
   */
  function assertAxes(input) {
    const i = input || {};
    const problems = [];
    if (i.mode !== undefined && i.mode !== null && !D.MODES.includes(i.mode)) {
      problems.push(`mode 只接受 ${D.MODES.join(' / ')}（收到「${i.mode}」）`
        + ' —— play/watch 属于**参与**维度，两个维度的取值域不能互相顶替');
    }
    if (i.participation !== undefined && i.participation !== null && !PARTICIPATIONS.includes(i.participation)) {
      problems.push(`participation 只接受 ${PARTICIPATIONS.join(' / ')}（收到「${i.participation}」）`
        + ' —— mock/real 属于**模式**维度，两个维度的取值域不能互相顶替');
    }
    return { ok: problems.length === 0, problems, text: problems.join('；') };
  }

  /** 越界即抛（响亮失败；静默回落正是历史缺陷的成因） */
  function assertAxesOrThrow(which, value) {
    if (value === undefined || value === null) return;
    const r = assertAxes({ [which]: value });
    if (!r.ok) throw new TypeError(r.text);
  }

  /** 参与维度：缺省「我当玩家」；给了非法值只回落到默认，**不会**被当成 mode 的取值 */
  function resolveParticipation(input) {
    const p = input && input.participation;
    return PARTICIPATIONS.includes(p) ? p : 'play';
  }

  function draftKey(profileId) {
    return D.setupDraftKey(profileId);
  }

  /** Rehydrate only known roles and typed rule fields from untrusted browser storage. */
  function restoreBoardRules(draft, meta) {
    const d = draft || {}; const m = meta || {};
    const boards = m.boards || {}; const roles = m.roles || {};
    const fallback = boards.adv12 ? 'adv12' : Object.keys(boards)[0];
    const boardId = d.boardId === 'custom' || Object.hasOwn(boards, d.boardId) ? d.boardId : fallback;
    const board = boards[boardId] || boards[fallback] || {};
    const rawCounts = d.board?.roles || d.boardCounts;
    const validCounts = rawCounts && typeof rawCounts === 'object' && !Array.isArray(rawCounts)
      && Object.keys(rawCounts).length > 0
      && Object.entries(rawCounts).every(([key, value]) => Object.hasOwn(roles, key) && Number.isInteger(value) && value >= 0 && value <= 20)
      && Object.values(rawCounts).reduce((a, b) => a + b, 0) <= 20;
    let repaired = rawCounts !== undefined && !validCounts;
    const boardCounts = clone(validCounts ? rawCounts : board.roles || {});
    const defaults = Object.assign({}, clone(m.defaultRules || {}), clone(board.rules || {}));
    function typedFields(input, base) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) { if (input !== undefined) repaired = true; return clone(base); }
      const out = clone(base);
      for (const [key, value] of Object.entries(input)) {
        if (!Object.hasOwn(base, key)) { repaired = true; continue; }
        const original = base[key];
        if (Array.isArray(original)) {
          if (Array.isArray(value) && value.every(v => original.includes(v)) && new Set(value).size === value.length) {
            out[key] = [...value, ...original.filter(v => !value.includes(v))];
          } else repaired = true;
        } else if (original && typeof original === 'object') {
          out[key] = typedFields(value, original);
        } else if (typeof value === typeof original && (typeof value !== 'number' || Number.isFinite(value))) {
          out[key] = value;
        } else repaired = true;
      }
      return out;
    }
    const rules = typedFields(d.rules, defaults);
    for (const rule of m.ruleMeta || []) {
      if (rule.type !== 'enum' || !rule.options) continue;
      if (!rule.options.some(option => String(option.value) === String(rules[rule.key]))) {
        rules[rule.key] = clone(defaults[rule.key]); repaired = true;
      }
    }
    if (d.boardId !== undefined && d.boardId !== boardId) repaired = true;
    return { boardId, boardCounts, rules, repaired };
  }

  /**
   * 建一个向导实例。
   * @param {object} opts
   *   storage          存储适配器（双端使用 localStorage；缺省则不落盘）
   *   profileId        当前档案（草稿按它隔离；切档换实例即可，绝不继承）
   *   ownerNickname    当前档案的展示昵称（提交时进冻结快照）
   *   board            已选板子（对象；含 boardId/playerCount/roles…）
   *   existingMode     既有草稿/正在恢复的对局的模式（决定 B1/B2；不给则读草稿，再不给 ⇒ 试玩）
   *   mode             显式指定模式（必须是 mock/real）
   *   participation    显式指定参与维度（必须是 play/watch）
   *   now              取时间戳（测试可注入）
   */
  function createWizard(opts) {
    const o = opts || {};
    const storage = o.storage || null;
    const profileId = o.profileId || null;
    const ownerNickname = o.ownerNickname || null;
    const now = typeof o.now === 'function' ? o.now : () => Date.now();

    assertAxesOrThrow('mode', o.mode);
    assertAxesOrThrow('participation', o.participation);

    // 读一次本档案自己的草稿（**只读这个档案的键** ⇒ 结构上不可能继承别的档案）
    const saved = storage ? D.readSetupDraft(storage, profileId) : null;
    const compatible = saved && typeof saved === 'object' && !Array.isArray(saved)
      && (saved.schemaVersion === undefined || [2, SCHEMA_VERSION].includes(saved.schemaVersion))
      && (saved.profileId === undefined || saved.profileId === profileId);
    const seed = compatible ? D.sanitizeDraft(saved) : {};
    const seededMode = seed.mode;
    const seededParticipation = seed.participation;
    delete seed.mode;
    delete seed.participation;

    const existingMode = o.existingMode !== undefined ? o.existingMode : seededMode;
    let mode = o.mode !== undefined
      ? o.mode
      : D.resolveMode({ existingMode });
    let participation = o.participation !== undefined
      ? o.participation
      : resolveParticipation({ participation: seededParticipation });
    /** 恢复场景（有既有模式）之后模式不许被静默改掉 */
    let modeOrigin = D.MODES.includes(existingMode) ? existingMode : null;

    let data = Object.assign({}, seed, seed.board === undefined && o.board !== undefined ? { board: clone(o.board) } : {});
    data.contentLocale = L.normalizeLocale(seed.contentLocale, L.normalizeLocale(o.locale, 'zh-CN'));
    delete data.schemaVersion;
    delete data.profileId;
    delete data.submission;
    delete data.attempt;
    delete data.legacyUnknown;
    const savedStep = compatible && Number.isInteger(saved.step) ? saved.step : 1;
    let step = compatible ? Math.max(1, Math.min(STEPS.length, savedStep + (saved.schemaVersion === undefined ? 1 : 0))) : 1;
    let phase = compatible && ['submitting', 'unknown', 'created'].includes(saved.submission) ? 'unknown' : 'editing';
    let persisted = null;
    let frozen = phase === 'unknown' && saved.schemaVersion === SCHEMA_VERSION
      && validAttempt(saved.attempt, profileId) ? deepFreeze(clone(D.sanitizeDraft(saved.attempt))) : null;
    const legacyUnknown = phase === 'unknown' && (saved.schemaVersion !== SCHEMA_VERSION || saved.legacyUnknown === true);
    if (frozen) { mode = frozen.mode; participation = frozen.participation; data.contentLocale = frozen.contentLocale; }
    let lastResult = null;
    const lock = D.createSubmitLock();
    if (phase === 'unknown') {
      lock.tryLock();
      lastResult = { allowed: false, unknown: true, errorCode: !frozen && !legacyUnknown ? 'CREATE_DRAFT_CORRUPT' : 'CREATE_UNKNOWN', existing: null, queryError: 'lookup_required' };
    }

    function persist() {
      if (!storage) return false;
      persisted = D.writeSetupDraft(storage, profileId, Object.assign({}, data, {
        schemaVersion: SCHEMA_VERSION, profileId, mode, participation, step, submission: phase, updatedAt: now(),
        ...(frozen && phase !== 'editing' ? { attempt: frozen } : {}),
        ...(legacyUnknown ? { legacyUnknown: true } : {}),
      }));
      return persisted;
    }

    function snapshot() {
      return Object.assign({}, clone(data), {
        profileId, ownerNickname, mode, participation, step, steps: STEPS.length, stepId: STEPS[step - 1].id, submission: phase,
        contentLocale: L.normalizeLocale(data.contentLocale, L.normalizeLocale(o.locale, 'zh-CN')),
        ...(frozen?.requestId ? { requestId: frozen.requestId } : {}),
      });
    }

    /** 第 1/2 步写输入：只落盘 + 记数据，**不触发任何网络请求**（B6） */
    function set(patch) {
      if (phase !== 'editing') return api;
      const p = patch || {};
      if (p.contentLocale !== undefined && !L.normalizeLocale(p.contentLocale)) throw new TypeError('Invalid content locale');
      assertAxesOrThrow('mode', p.mode);
      assertAxesOrThrow('participation', p.participation);
      // 两条轴的值由闭包持有（不是只塞进 data）：冻结快照与提交载荷都读闭包，
      // 否则"第 2 步把参与改成观战"不会反映到最终提交上（这是本模块自己踩过的坑）。
      if (p.mode !== undefined) {
        const drift = modeOrigin ? D.modeDrift(modeOrigin, p.mode) : null;
        if (drift) throw new Error(drift);   // 恢复中的模式不许被 set 静默改掉（B2）
        mode = p.mode;
      }
      if (p.participation !== undefined) participation = p.participation;
      data = Object.assign({}, data, clone(p));
      if (p.contentLocale !== undefined) data.contentLocale = L.normalizeLocale(p.contentLocale);
      frozen = null;
      persist();
      return api;
    }

    /** 改模式：只有显式 `{explicit:true}` 才允许覆盖既有模式（B2 不静默切换）。
     *  准许后必须同时更新闭包和草稿，否则 UI 已切换而最终提交仍沿用旧模式。 */
    function setMode(next, flags) {
      if (phase !== 'editing') return { ok: false, reason: resultText('CREATE_BUSY'), mode };
      assertAxesOrThrow('mode', next);
      const drift = modeOrigin ? D.modeDrift(modeOrigin, next) : null;
      if (drift && !(flags && flags.explicit)) {
        return { ok: false, reason: drift, mode };
      }
      mode = next;
      if (flags && flags.explicit) modeOrigin = next;
      frozen = null;
      persist();
      return { ok: true, reason: '', mode: next };
    }

    function goTo(target) {
      if (phase !== 'editing') return { step, stepId: STEPS[step - 1].id };
      const t = Math.max(1, Math.min(STEPS.length, Math.trunc(Number(target)) || 1));
      step = t;
      persist();                       // 进退都落盘 ⇒ 后退/刷新都不丢内容（B5）
      return { step, stepId: STEPS[step - 1].id };
    }
    // `next()` / `back()` 返回实例本身（可链式：`w.set(…).next().set(…).next()`），
    // 当前步数随时用 `w.step` 读；进退都落盘 ⇒ 后退/刷新都不丢内容（B5）。
    function next() { goTo(step + 1); return api; }
    function back() { goTo(step - 1); return api; }

    /** 冻结：档案 + 全部参数 + owner 展示快照。冻结之后外部怎么变都影响不到这一局 */
    function freeze(extra) {
      const x = extra || {};
      if (phase !== 'editing' && frozen) return frozen;
      frozen = deepFreeze({
        profileId,
        // 与服务端存档里的字段同名（`game.ownerProfileId`）：交给建局请求时用这个名字，
        // 语义就是"这一局归属哪个档案"，和"现在浏览器选中哪个档案"是两件事。
        ownerProfileId: profileId,
        ownerNicknameSnapshot: x.ownerNickname !== undefined ? x.ownerNickname : ownerNickname,
        board: clone(data.board) || null,
        boardId: data.boardId !== undefined ? data.boardId : (data.board ? data.board.boardId : null),
        playerCount: data.playerCount !== undefined
          ? data.playerCount
          : (data.board && data.board.playerCount !== undefined ? data.board.playerCount : null),
        rules: clone(data.rules) || null,
        players: clone(data.players) || null,
        participation,
        mode,
        contentLocale: L.normalizeLocale(data.contentLocale, L.normalizeLocale(o.locale, 'zh-CN')),
        seatStrategy: data.seatStrategy || null,
        mySeat: data.mySeat === undefined ? null : data.mySeat,
        nickname: data.nickname || null,
        modelConfigStatus: x.modelConfigStatus || null,
        expectedModelConfigRevision: x.expectedModelConfigRevision,
        frozenAt: now(),
      });
      return frozen;
    }

    /**
     * 最终提交（第 4 步）。
     * @param deps.create         (payload) => Promise<{gameId}>  真正的建局请求
     * @param deps.queryExisting  (snapshot) => Promise<object>  查询同一档案与请求 UUID（B8）
     * @param deps.boardValid / boardReason / hasApiKey / bindingValid  交给 submitGate
     */
    async function commit(deps) {
      const d = deps || {};
      if (phase === 'unknown') return Object.assign({}, lastResult, { reason: resultText('CREATE_UNKNOWN', d.locale) });
      const gate = D.submitGate({
        step,
        steps: STEPS.length,
        mode,
        boardValid: d.boardValid === undefined ? true : d.boardValid,
        boardReason: d.boardReason,
        hasApiKey: d.hasApiKey,
        bindingValid: d.bindingValid,
      });
      if (!gate.allowed) {
        const errorCode = gate.fix === 'step' ? 'STEP_REQUIRED' : gate.fix === 'board' ? 'BOARD_INVALID'
          : d.hasApiKey === false ? 'MODEL_KEY_REQUIRED' : 'MODEL_BINDING_INVALID';
        lastResult = { allowed: false, reason: String(d.locale || '').startsWith('en') ? resultText(errorCode, d.locale) : gate.reason,
          errorCode, fix: gate.fix, mode: gate.mode, unknown: false };
        return lastResult;
      }
      if (!lock.tryLock()) {
        // 连点：第二次及以后立即失败，**不产生**第二个建局请求（B7）
        return { allowed: false, reason: resultText('CREATE_BUSY', d.locale), errorCode: 'CREATE_BUSY', fix: null, mode, unknown: false };
      }
      const payload = frozen || freeze({ modelConfigStatus: d.modelConfigStatus, expectedModelConfigRevision: d.expectedModelConfigRevision });
      try {
        const requestId = (o.requestIdFactory || newRequestId)();
        if (!UUID.test(requestId)) throw new Error('Invalid creation identifier');
        frozen = deepFreeze({ ...payload, requestId });
      } catch (_) {
        lock.release(); frozen = null;
        return { allowed: false, unknown: false, errorCode: 'CREATE_DRAFT_STORAGE', reason: resultText('CREATE_DRAFT_STORAGE', d.locale) };
      }
      phase = 'submitting';
      if (storage && !persist()) {
        phase = 'editing'; frozen = null; lock.release();
        return { allowed: false, unknown: false, errorCode: 'CREATE_DRAFT_STORAGE', reason: resultText('CREATE_DRAFT_STORAGE', d.locale) };
      }
      return executeCreate(d, false);
    }

    function checkedExisting(existing) {
      if (!frozen?.requestId) {
        if (legacyUnknown && Array.isArray(existing?.rows)) return existing;
        throw new Error('Creation draft requires recovery');
      }
      if (existing?.requestId !== frozen.requestId || existing.ownerProfileId !== profileId
        || !['absent', 'pending', 'created'].includes(existing.state)) throw new Error('Creation lookup does not match the confirmed request');
      if (existing.state === 'created' && (existing.receipt?.ownerProfileId !== profileId
        || !existing.receipt.gameId || typeof existing.receipt.gameId !== 'string' || !existing.receipt.godToken || typeof existing.receipt.godToken !== 'string'
        || existing.receipt.mock !== (frozen.mode === 'mock') || existing.receipt.contentLocale !== frozen.contentLocale)) throw new Error('Creation receipt does not match the confirmed request');
      return existing;
    }
    async function executeCreate(d, retry) {
      try {
        const created = await d.create(frozen);
        const gameId = created && (created.gameId || created.id);
        if (typeof gameId !== 'string' || !gameId.trim() || !created.godToken || typeof created.godToken !== 'string'
          || created.ownerProfileId !== profileId || created.mock !== (frozen.mode === 'mock')
          || created.contentLocale !== frozen.contentLocale) throw new Error('Invalid create response');
        phase = 'created';
        persist(); // Keep a token-free checkpoint until the normal game handle has been saved.
        lastResult = {
          allowed: true, unknown: false, mode, fix: null, reason: '',
          gameId, created,
        };
        return lastResult;
      } catch (e) {
        // Explicit validation/authorization rejection is different from a lost response.
        const code = e?.response?.errorCode || e?.errorCode;
        if (!retry && ([400, 401, 403, 404, 422].includes(e && e.status) || code === 'MODEL_CONFIG_CHANGED')) {
          phase = 'editing'; frozen = null; lock.release(); persist();
          lastResult = { allowed: false, unknown: false, mode, errorCode: code || 'CREATE_REJECTED',
            reason: resultText(code === 'MODEL_CONFIG_CHANGED' ? code : 'CREATE_REJECTED', d.locale), error: e,
            fix: ['MODEL_CONFIG_CHANGED', 'MODEL_CONFIG_REVISION_INVALID', 'MODEL_KEY_REQUIRED', 'MODEL_BINDING_INVALID'].includes(code) ? 'settings' : null };
          return lastResult;
        }
        // 结果不明：先查已有对局，**绝不**自动重发（B8）
        let existing = null;
        let queryError = null;
        let lookupCode = null;
        let lookupParams = null;
        try { if (!d.queryExisting) throw new Error('lookup_required'); existing = checkedExisting(await d.queryExisting(frozen)); }
        catch (err) {
          queryError = String((err && err.message) || err); lookupCode = err?.response?.errorCode || err?.errorCode || null;
          lookupParams = err?.response?.params || err?.params || null;
        }
        phase = 'unknown';
        persist();
        lastResult = {
          allowed: false, unknown: true, mode, fix: null, existing, queryError, errorCode: 'CREATE_UNKNOWN',
          causeCode: code || null,
          causeParams: e?.response?.params || e?.params || null,
          lookupCode, lookupParams,
          reason: resultText('CREATE_UNKNOWN', d.locale),
        };
        return lastResult;
      }
    }

    async function checkUnknown(queryExisting) {
      if (phase !== 'unknown') return lastResult;
      const attempt = lastResult;
      try {
        const existing = checkedExisting(await queryExisting(frozen || snapshot()));
        if (phase === 'unknown' && lastResult === attempt) lastResult = Object.assign({}, attempt, { existing, queryError: null, lookupCode: null, lookupParams: null });
      } catch (e) {
        if (phase === 'unknown' && lastResult === attempt) lastResult = Object.assign({}, attempt, {
          queryError: String(e?.message || e), lookupCode: e?.response?.errorCode || e?.errorCode || null, lookupParams: e?.response?.params || e?.params || null });
      }
      return lastResult;
    }

    function acknowledgeUnknown() {
      // Unknown requests never become editable. Retry is a separate explicit transaction.
      return false;
    }
    async function retryUnknown(deps, flags) {
      if (phase !== 'unknown' || !flags?.explicit || !frozen?.requestId || lastResult?.queryError
        || !['absent', 'pending'].includes(lastResult?.existing?.state)) return lastResult;
      phase = 'submitting';
      if (storage && !persist()) {
        phase = 'unknown';
        lastResult = { ...lastResult, errorCode: 'CREATE_DRAFT_STORAGE', reason: resultText('CREATE_DRAFT_STORAGE', deps?.locale) };
        return lastResult;
      }
      return executeCreate(deps || {}, true);
    }
    function finalizeCreated() {
      if (phase !== 'created') return false;
      if (!storage) return true;
      const saved = D.readSetupDraft(storage, profileId);
      if (!saved) return true;
      if (frozen?.requestId && saved.attempt?.requestId !== frozen.requestId) return false;
      return D.clearSetupDraft(storage, profileId);
    }
    function deferCreated() {
      if (phase !== 'created') return false;
      phase = 'unknown';
      lastResult = { allowed: false, unknown: true, errorCode: 'CREATE_UNKNOWN', existing: null, queryError: 'lookup_required' };
      persist(); return true;
    }

    function acknowledgeRecovered(flags) {
      const f = flags || {};
      const exact = lastResult?.existing?.state === 'created' && lastResult.existing.receipt.gameId === f.gameId;
      const legacy = legacyUnknown && lastResult?.existing?.rows?.some(row => (row.id || row.gameId) === f.gameId && row.ownerProfileId === profileId);
      if (phase !== 'unknown' || !f.explicit || f.ownerProfileId !== profileId || (!exact && !legacy)) return false;
      phase = 'created';
      lastResult = { allowed: true, unknown: false, mode, gameId: f.gameId, recovered: true };
      persist();
      return true;
    }

    const api = {
      STEPS, PARTICIPATIONS,
      get step() { return step; },
      get stepId() { return STEPS[step - 1].id; },
      get steps() { return STEPS.length; },
      get mode() { return () => mode; },
      get participation() { return () => participation; },
      get data() { return clone(data); },
      get submitLock() { return lock; },
      get frozen() { return frozen; },
      get lastResult() { return lastResult; },
      get submissionPhase() { return phase; },
      get legacyUnknown() { return legacyUnknown; },
      get draftPersisted() { return persisted; },
      restored: !!compatible,
      profileId, ownerNickname,
      modeOf: () => mode,
      participationOf: () => participation,
      set, setMode, next, back, goTo, freeze, commit, snapshot, checkUnknown, acknowledgeUnknown, acknowledgeRecovered, retryUnknown, finalizeCreated, deferCreated,
      reset() {
        if (phase !== 'editing') return api;
        data = {}; step = 1; frozen = null; lastResult = null;
        if (storage) D.clearSetupDraft(storage, profileId);
        return api;
      },
      persistDraft: persist,
    };
    // `w.mode()` / `w.participation()` 两种写法都要能用（getter 返回函数）
    return api;
  }

  /**
   * 第四步的汇总行：档案、板子、人数、座位策略、试玩/真实、模型配置状态。
   * 文案里要把"试玩 = 流程脚本、不调用模型"说清楚，不能让人以为已经体验过真实 AI 推理。
   */
  function summarize(snap, deps) {
    const s = snap || {};
    const d = deps || {};
    if (String(d.locale || '').startsWith('en')) {
      const display = (value, fallback) => value && !/\p{Script=Han}/u.test(String(value)) ? String(value) : fallback;
      const status = s.mode !== 'real' ? 'not_required' : d.hasApiKey === false ? 'missing'
        : d.bindingValid === false ? 'invalid' : d.connectionStatus?.status === 'verified' ? 'verified'
          : d.connectionStatus?.status === 'failed' ? 'failed' : 'saved';
      return [
        { key: 'profile', label: 'Profile', text: display(d.profileName || s.ownerNickname, `Player ${String(s.profileId || '').slice(0, 8)}`) },
        { key: 'board', label: 'Board', text: display(d.boardName || s.board?.boardName, s.boardId === 'custom' ? 'Custom' : s.boardId || 'Not selected') },
        { key: 'players', label: 'Players', text: `${s.playerCount || s.board?.playerCount || '?'} players` },
        { key: 'seats', label: 'Participation', text: s.participation === 'watch' ? 'Observe · all roles visible, no player seat'
          : s.seatStrategy === 'random' || s.mySeat === 'random' ? 'Play · random seat' : `Play · seat ${s.mySeat || '?'}` },
        { key: 'mode', label: 'Mode', text: s.mode === 'real' ? 'Real play · model calls may incur charges' : 'Practice · scripted, no model calls or charges' },
        { key: 'language', label: 'AI speech language', text: s.contentLocale === 'en-US' ? 'English · fixed for this match' : 'Chinese · fixed for this match' },
        { key: 'model', label: 'Model', status, text: status === 'not_required' ? 'Not required in practice' : status === 'missing' ? 'API key missing · repair in settings'
          : status === 'invalid' ? 'Invalid binding · repair in settings' : `${status === 'verified' ? 'Last connection test passed' : status === 'failed' ? 'Last connection test failed · repair in settings' : 'Saved · connection not tested'}${d.model ? ` · ${display(d.model, 'Model ID contains non-English text')}` : ''}` },
      ];
    }
    const modeText = s.mode === 'real'
      ? '真实对局 · 调用模型并按用量计费'
      : '试玩 · 使用流程脚本、不调用模型（不是真实 AI 推理）';
    let modelText;
    if (s.mode !== 'real') modelText = '不需要（试玩不调用模型）';
    else if (d.hasApiKey === false) modelText = '未配置 API Key：请到「设置 · 模型与密钥」补一把（不会自动降级成试玩）';
    else if (d.bindingValid === false) modelText = '模型绑定已失效：请到设置里重新测试并保存绑定（不会自动降级成试玩）';
    else modelText = `${d.connectionStatus?.status === 'verified' ? '上次连接测试通过' : d.connectionStatus?.status === 'failed' ? '上次连接测试失败，请到设置修复' : '已保存（连接尚未验证）'}${d.model ? `：${d.model}` : ''}`;
    const modelStatus = s.mode !== 'real' ? 'not_required' : d.hasApiKey === false ? 'missing'
      : d.bindingValid === false ? 'invalid' : d.connectionStatus?.status === 'verified' ? 'verified'
        : d.connectionStatus?.status === 'failed' ? 'failed' : 'saved';
    const boardName = (s.board && (s.board.boardName || s.board.boardId)) || s.boardId || '（未选）';
    const n = s.playerCount || (s.board && s.board.playerCount) || null;
    const seats = s.participation === 'watch'
      ? '纯观战（上帝视角，不占座位）'
      : (s.seatStrategy === 'random' || s.mySeat === 'random'
        ? '随机座位（开局时抽，每局不同）'
        : (s.mySeat ? `固定 ${s.mySeat} 号座位` : '固定座位（未指定）'));
    return [
      { key: 'profile', label: '档案', text: `${s.ownerNickname || '（未命名）'}${s.profileId ? ` · ${String(s.profileId).slice(0, 8)}…` : ''}` },
      { key: 'board', label: '板子', text: String(boardName) },
      { key: 'players', label: '人数', text: n ? `${n} 人局` : '（按板子）' },
      { key: 'seats', label: '座位策略', text: seats },
      { key: 'mode', label: '模式', text: modeText },
      { key: 'language', label: 'AI 发言语言', text: s.contentLocale === 'en-US' ? '英文 · 本局固定' : '中文 · 本局固定' },
      { key: 'model', label: '模型配置', text: modelText, status: modelStatus },
    ];
  }

  const api = {
    STEPS, PARTICIPATIONS, SCHEMA_VERSION, resultText, toRequest, queryAttempt,
    assertAxes, resolveParticipation, draftKey, restoreBoardRules, createWizard, summarize,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.WWSetupWizard = api;
})(typeof window !== 'undefined' ? window : globalThis);
