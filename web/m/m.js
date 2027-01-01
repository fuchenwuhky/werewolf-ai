/**
 * m.js — AI 狼人杀 APP 端（手机专属页面）
 * 完整对局玩法；无上帝模式/日志/上下文调试/观战等调试功能。
 * 通过相对路径调用同一套 REST API，可直接被 WebView/Capacitor 打包为安卓应用。
 */
'use strict';

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, html) => { const d = document.createElement(tag); if (cls) d.className = cls; if (html != null) d.innerHTML = html; return d; };

/**
 * 核心导航/操作图标的接线（计划书 §3 第 78 行前半句），与桌面 app.js 完全同一套：
 * 图标只有一份定义（web/shared/icons.js 的 39 个 `<symbol>`，每个使用点一行 `<use>`），
 * `icoLabel` 只去掉**标签开头那个图标位**，文案内部的 emoji（角色/状态语义字形）一律不动。
 */
function ico(id) { return window.WWIcons.iconMarkup(id); }
function icoLabel(id, text) { return window.WWIcons.labelMarkup(id, text); }

const ln = (tag, cls, key, vars) => I18N.bind(elText(tag, cls, ''), key, vars);
function lb(cls, key, icon, vars) {
  const button = ln('button', cls, key, vars);
  if (icon) { button.setAttribute('data-ww-icon', icon); window.WWIcons.mount(button); }
  I18N.bind(button, key, vars, 'aria-label');
  return button;
}

const state = {
  meta: null, view: null,
  boardId: 'adv12', boardCounts: null,
  rules: null, mode: 'play',
  game: null, playerAfter: 0, pollTimer: null,
  // 计划书 §8.2：**新草稿默认试玩**（不调用 API、不花钱）。这里必须给显式初值 ——
  // 原来 state 字面量里没有 mock，初值是 undefined ⇒ syncMockBtn() 把「真实对局」卡置为选中，
  // 与静态 HTML 上「免费试玩」卡的 sel/aria-checked="true" 正好相反，等于运行期默认落在了会扣费的一侧。
  mock: true,
  // SSE 推送（P2-2）：连接 + 看门狗时间戳（断流即回退轮询）
  stream: null, streamWatchdog: null, lastStreamAt: 0,
  roleShown: false, roleRevealed: false, seatNames: {}, tags: {}, lastNightStep: null,
  speakingSeat: 0,
  // 玩家档案（PROF-01）：本机档案列表 + 当前选中 id（开局随 POST /api/games 上送）
  profiles: [], profileId: null,
  // 私人标注 V2（NOTE-04）：enterGame 时初始化；loaded=已拉取过，available=服务端可读写
  anno: null,
  // FIN-04 首页：可恢复局信息（tryResume 拉到的句柄+视图摘要）；FIN-06 局内页签当前页
  resume: null, gameTab: 'speech',
  // FIN-06 §10.10：切后台时的状态快照（回前台比对，变更则作废已选目标）
  hiddenSnap: null,
  // 防双击双提交（FIN-03：双击只产生一次业务提交）
  submitting: false,
  // ---- M2-d §5.2：切档守卫要读的两个"未保存"信号（判据留在各自的弹层里，这里只存引用）----
  noteDirty: null,        // 笔记弹层的 dirty()（弹层关闭即清空）
  profileFormOpen: false, // 资料编辑弹层是否还开着
  profileFormDirty: null, // 资料编辑弹层的 dirty()（同上）
};
/**
 * 阶段值 → 中文名：**唯一真值在 web/shared/phase-label.js**（与桌面端 app.js 引用的是同一个文件、
 * 同一个对象，不是两份拷贝）。两端原来各写一张逐字相同的表，单边改一个文案不会有任何测试发现；
 * 现在改成引用，键集合与文案由 test/phase-label.test.js 的冻结台账逐字钉住。
 * 这里只保留这个名字，是为了不动下面 3 处使用点（`PHASE_LABEL[phase] || phase` 的兜底语义不变）。
 */
const PHASE_LABEL = window.WWPhaseLabel.PHASE_LABEL;

/**
 * M2-d（计划书 §5.2/§5.3）共享纯逻辑模块的**薄接线**（与桌面端 app.js 引用同一批文件）。
 * 这里只做"谁触发、画哪块 DOM"：判断与状态机全在 web/shared/ 里，Node 单测直接覆盖。
 */
let requestGuard = null;
let prefsQueue = null;
const launchLocale = I18N.getLocale();
let profileLocaleController = null;
let audioUI = null;
function getAudioUI() {
  if (!audioUI) audioUI = window.WWAudioUI.create({
    I18N,
    profile: () => state.profiles.find(p => p.id === state.profileId),
    context: () => !$('#m-game').classList.contains('hidden') && state.game?.gameId
      ? { gameId: state.game.gameId, viewer: `player:${state.view?.me?.seat || 0}` } : { gameId: 'preview', viewer: 'preview' },
    save: async patch => {
      const pid = state.profileId, guard = getRequestGuard(), ticket = guard.begin(pid);
      if (!pid) return { status: 'error' };
      const out = await getPrefsQueue().submit(pid, patch);
      const p = state.profiles.find(item => item.id === pid);
      if (p && out.profile && out.profile.revision >= p.revision) {
        p.preferences = out.profile.preferences; p.revision = out.profile.revision;
      }
      if (out.status === 'saved' && out.profile) document.dispatchEvent(new CustomEvent('ww:profilepreferencesaved', { detail: { profile: out.profile } }));
      return { ...out, current: guard.isCurrent(ticket) };
    },
  });
  return audioUI;
}

function getProfileLocaleController() {
  if (!profileLocaleController) profileLocaleController = window.WWLocaleState.createProfileLocaleController({
    legacyLocale: launchLocale,
    getProfile: () => state.profiles.find(p => p.id === state.profileId),
    setLocale: (locale, source) => {
      I18N.setLang(locale, undefined, { source });
      window.WWIcons.mount(document);
    },
    save: async (pid, patch) => {
      const out = await getPrefsQueue().submit(pid, patch);
      const p = state.profiles.find(item => item.id === pid);
      if (p && out.profile && out.profile.revision >= p.revision) {
        p.preferences = out.profile.preferences; p.revision = out.profile.revision;
      }
      if (out.status === 'saved' && out.profile) document.dispatchEvent(new CustomEvent('ww:profilepreferencesaved', { detail: { profile: out.profile } }));
      return out;
    },
    onFailure: out => flash(I18N.t(out?.status === 'conflict' ? 'preferences.conflict' : 'preferences.failed')),
  });
  return profileLocaleController;
}

/** §5.2 请求代际：每次档案**真的变化**时换代，迟到的响应据此丢弃 */
function getRequestGuard() {
  if (!requestGuard) requestGuard = window.WWRequestGuard.createRequestGuard({ profileId: state.profileId });
  return requestGuard;
}

/** §5.3 偏好写入串行队列（同一档案串行、合并连续修改、409 重读后重试一次） */
function getPrefsQueue() {
  if (!prefsQueue) {
    prefsQueue = window.WWPrefsQueue.createPrefsQueue({
      revisionOf: (pid) => { const p = (state.profiles || []).find((x) => x.id === pid); return p ? p.revision : undefined; },
      baseOf: (pid) => { const p = (state.profiles || []).find((x) => x.id === pid); return (p && p.preferences) || {}; },
      patch: (pid, preferences, ctx) => api('PATCH', `/api/profiles/${pid}`, { expectedRevision: ctx.expectedRevision, preferences }),
      reload: async (pid) => {
        const r = await api('GET', '/api/profiles');
        const cur = (r.profiles || []).find((x) => x.id === pid);
        if (!cur) { const e = new Error('档案已不存在（可能已被删除或归档）'); e.status = 404; throw e; }
        return cur;
      },
    });
  }
  return prefsQueue;
}

/** §5.2 本窗口是否有未保存的资料或笔记（切档先确认；别的窗口切档只提示、不销毁） */
function hasUnsavedDraft() {
  try {
    if (typeof state.noteDirty === 'function' && state.noteDirty()) return true;
    if (state.profileFormOpen && typeof state.profileFormDirty === 'function' && state.profileFormDirty()) return true;
    if (typeof state.setupAiDirty === 'function' && state.setupAiDirty()) return true;
    if (typeof state.reviewDisplayDirty === 'function' && state.reviewDisplayDirty()) return true;
  } catch (_) { /* 守卫自身不许把切档弄卡 */ }
  return false;
}

// ---------------- 系统返回栈（FIN-06 §10.5/§10.6） ----------------
// 返回优先级：关闭最上层面板 → 当前功能页返回（页签/规则页）→ 离局确认。
// 原生返回（popstate）与页面返回按钮走同一条栈：每开一层（弹窗/弹层/检视/图鉴/规则页/对局）
// push 一条 history state（{mww: 深度}），返回时按深度逐层关，**一次返回只关一层**，
// 不出现"既关编辑又退局"。game 是栈底哨兵：返回到它时先回到发言页签、再弹离局确认，
// 确认前把 state 推回去（不真正离局）。
const backStack = []; // [{kind:'game'|'modal'|'sheet'|'inspect'|'flip'|'screen-codex'|'screen-games'|'screen-player'|'screen-rules', closeDom, veto}]
let overlayReplaceNext = false; // 置位后下一次 track() 顶层换内容不加深（弹窗换弹窗/弹窗换弹层）

function overlayAlive(kind) {
  if (kind === 'modal') return !!document.querySelector('#m-modal .modal-mask');
  if (kind === 'sheet') return !!$('#m-sheet').firstChild;
  if (kind === 'inspect') return !!document.querySelector('.inspect-stage');
  if (kind === 'flip') return !$('#m-flip').classList.contains('hidden');
  if (kind === 'screen-codex') return !$('#m-codex').classList.contains('hidden');
  if (kind === 'screen-cast') return !$('#m-cast').classList.contains('hidden');
  if (kind === 'screen-games') return !$('#m-games').classList.contains('hidden');
  if (kind === 'screen-rules') return !$('#m-rules').classList.contains('hidden');
  return true;
}

/** History position is not overlay depth: dismissing a layer replaces depth, not its entry. */
function writeMobileHistory(depth, replace = false) {
  const stored = Number.isSafeInteger(history.state?.mwwPosition) ? history.state.mwwPosition : 0;
  const current = Number.isSafeInteger(state.historyPosition) ? state.historyPosition : stored;
  const position = replace ? current : Math.max(current, state.historySerial || 0) + 1;
  try {
    history[replace ? 'replaceState' : 'pushState']({ mww: depth, mwwPosition: position }, '');
    state.historyPosition = position; state.historySerial = Math.max(position, state.historySerial || 0);
  } catch (_) { /* The in-memory return stack still works when history is unavailable. */ }
}

/** 登记一层。三种走向：① 显式 replace / swapIfOpen（换页不加深）② 顶层同类且还活着（换内容）③ 正常压栈 */
function trackOverlay(kind, closeDom, opts) {
  const o = opts || {};
  const top = backStack[backStack.length - 1];
  const replace = overlayReplaceNext || o.swapIfOpen;
  overlayReplaceNext = false;
  if (replace && top && top.kind !== 'game') { top.kind = kind; top.closeDom = closeDom; top.veto = o.veto || null; syncLayerScrollLock(); return; }
  if (top && top.kind === kind && kind !== 'game' && (o.swapIfOpen || overlayAlive(kind))) {
    top.closeDom = closeDom;
    top.veto = o.veto || null;
    syncLayerScrollLock();
    return;
  }
  backStack.push({ kind, closeDom, veto: o.veto || null });
  writeMobileHistory(backStack.length);
  syncLayerScrollLock(); // 开层后立刻锁上背景（与首帧一致，不依赖观察者的下一个微任务）
}


/** UI 关闭最上层（X/取消/遮罩/页面返回按钮）：弹栈 + 把当前 history state 对账到新深度。
 *  不调 history.back() —— back 是异步遍历，随后再开新层会互相踩（实测会把新弹层关掉）。 */
function dropTopOverlay() {
  const top = backStack.pop();
  if (!top) return null;
  writeMobileHistory(backStack.length, true);
  return top;
}

/** 关闭最上层并执行 DOM 清理（页面返回按钮的统一入口） */
function dismissTop() {
  // 栈顶已死的层（被自己的 ✕ 直接清了 DOM、没走弹栈）不消耗本次返回：先逐个弹出，
  // 否则一次返回"空按"——图鉴细节层关闭后再按返回，会被死条目吃掉一按（ui:check 实测）
  while (backStack.length && !overlayAlive(backStack[backStack.length - 1].kind)) backStack.pop();
  const pending = backStack[backStack.length - 1];
  if (pending?.veto && pending.veto()) return null;
  const top = dropTopOverlay();
  if (top) { try { top.closeDom(); } catch (_) {} }
  syncLayerScrollLock();
  return top;
}

// Browser Back and Android Back consume the same single live layer, including equal-depth entries.
function handleMobilePopState(e) {
  const previous = state.historyPosition || 0;
  const position = Number.isSafeInteger(e.state?.mwwPosition) ? e.state.mwwPosition : 0;
  state.historyPosition = position; state.historySerial = Math.max(previous, position, state.historySerial || 0);
  // Forward must not resurrect a dismissed editor, stale pending task or ended match.
  if (position > previous) return;
  while (backStack.length && !overlayAlive(backStack[backStack.length - 1].kind)) backStack.pop();
  if (!backStack.length) { syncLayerScrollLock(); return; }
  const depth = backStack.length, kind = backStack[depth - 1].kind;
  window.__mwwBack();
  // A veto or a game-tab-only return kept this layer. Preserve a history guard, not a dead step.
  if (!state.returningToLobby && backStack.length === depth && kind === backStack[depth - 1]?.kind) writeMobileHistory(backStack.length);
  syncLayerScrollLock();
}
window.addEventListener('popstate', handleMobilePopState);

/**
 * 从对局列表的一行恢复对局：取令牌 → 写本机句柄 → 进对局。
 * 「我的对局」弹层与玩家中心②组**共用这一份** —— 两处各写一遍必然漂移
 * （其中一处迟早会漏掉句柄落盘或 mock 标记）。
 */
async function resumeFromRow(r, btn) {
  if (btn) btn.disabled = true;
  try {
    const wizard = mobileSetupWizard;
    const recovered = wizard?.submissionPhase === 'unknown' && wizard.profileId === r.ownerProfileId
      && wizard.lastResult?.existing?.rows?.some(row => row.id === r.id) && confirm(I18N.t('setup.recoveredConfirm'));
    const t = await api('GET', `/api/games/${r.id}/tokens`);
    const handle = window.SessionModel.withView({ gameId: r.id, playerToken: t.player, godToken: t.god, mock: !!r.mock, savedAt: Date.now() }, r);
    state.resume = { handle, fromDisk: !r.inMemory, needsStart: window.SessionModel.canStart(r), recoveryWizard: recovered ? wizard : null };
    try { window.WWGameDraft.writeHandle(localStorage, 'mww_current', handle); } catch (_) { /* 隐私模式忽略 */ }
    $('#m-modal').innerHTML = '';
    await resumeGame();
    if (btn?.isConnected) btn.disabled = false;
  } catch (e) {
    if (btn) btn.disabled = false;
    flash(I18N.t('matches.resumeFailed', { error: localizedSessionError(e) }));
  }
}

/** AC-11：当前档案的对局行取数 —— 「我的对局」弹层与独立页（#m-games）**共用这一份**。
 *  返回 null = 没取到（已经 flash 过原因），调用方直接收工。 */
async function loadMyGamesRows() {
  if (!state.profileId) { flash(I18N.t('profiles.loadingFailed'), ''); return null; }
  const profileId = state.profileId;
  try {
    const r = await api('GET', `/api/profiles/${profileId}/games`);
    return state.profileId === profileId ? r.rows || [] : null;
  } catch (_) { if (state.profileId === profileId) flash(I18N.t('matches.loadFailed')); return null; }
}

/** AC-11：把对局行画进给定容器（可恢复局置顶可继续，已结束局只读展示）。
 *  弹层（showMyGamesSheet）与独立页（openMyGamesPage）**共用这一份** ——
 *  两处各写一遍必然漂移（其中一处迟早会漏掉句柄落盘或 mock 标记）。 */
function buildMyGamesRows(rows, body) {
  if (!rows.length) { body.appendChild(ln('p', 'hint', 'matches.empty')); return; }
  const unfinished = rows.filter((r) => window.SessionModel.canResume(r) || window.SessionModel.canStart(r));
  const finished = rows.filter((r) => r.finished).slice(0, 20);
  for (const r of unfinished) {
    const row = el('div', 'pm-row current');
    const main = el('div', 'pm-main');
    main.appendChild(elText('div', 'pm-name', `${r.mock ? '🧪' : '💳'} ${r.id}`));
    main.appendChild(ln('div', 'hint', 'profile.text', () => ({ text: r.started
      ? `${I18N.t('matches.day', { n: r.day || 0 })} · ${window.WWContentLocale.phase(r.phase, PHASE_LABEL, I18N.getLocale())} · ${I18N.t('matches.active')}`
      : I18N.t('setup.continueCreated') })));
    row.appendChild(main);
    const ops = el('div', 'pm-ops');
    const go = lb('btn small', r.started ? 'resume.continue' : 'setup.continueCreated');
    go.addEventListener('click', () => resumeFromRow(r, go));
    ops.appendChild(go);
    row.appendChild(ops);
    body.appendChild(row);
  }
  for (const r of finished) {
    const row = el('div', 'pm-row');
    const main = el('div', 'pm-main');
    main.appendChild(ln('div', 'pm-name', 'profile.text', () => ({ text: `${r.mock ? '🧪' : '💳'} ${winnerText(r)}` })));
    main.appendChild(ln('div', 'hint', 'profile.text', () => ({ text: `${I18N.t('matches.day', { n: r.day || 0 })} · ${window.WWContentLocale.date(r.savedAt || r.date, I18N.getLocale())}` })));
    row.appendChild(main);
    const ops = el('div', 'pm-ops');
    const history = lb('btn ghost small', 'profile.history');
    history.addEventListener('click', () => openPcHistory(r.id));
    ops.appendChild(history); row.appendChild(ops);
    body.appendChild(row);
  }
}

/** AC-11：我的对局（当前档案）——底部弹层版；行构建复用 buildMyGamesRows（与独立页同一份） */
async function showMyGamesSheet() {
  const rows = await loadMyGamesRows();
  if (!rows) return;
  const wrap = el('div');
  wrap.appendChild(ln('h3', 'mtitle', 'matches.title'));
  const body = el('div', 'mbody');
  buildMyGamesRows(rows, body);
  const close = lb('btn ghost', 'common.close');
  close.addEventListener('click', closeModalTop);
  body.appendChild(close);
  wrap.appendChild(body);
  openModal(wrap);
}

/** M3 第一批（C1b）：「对局」= **独立页面** #m-games（与 #m-boards/#m-codex/#m-player 同级），
 *  不再是"点一下弹底部弹层"。返回语义与 closePlayerCenterDom 同一套：从哪一屏进来就回哪一屏。 */
let myGamesRequestId = 0;
async function openMyGamesPage() {
  const requestId = ++myGamesRequestId; const profileId = state.profileId;
  if ($('#m-games').classList.contains('hidden')) state.gamesFrom = ['m-boards', 'm-player', 'm-codex', 'm-rules', 'm-game']
    .find((id) => !$('#' + id).classList.contains('hidden')) || 'm-boards';
  showScreen('m-games');
  trackOverlay('screen-games', closeMyGamesDom);
  const box = $('#m-games-list');
  if (!box) return;
  box.innerHTML = '';
  box.appendChild(ln('p', 'hint', 'common.loading'));
  const rows = await loadMyGamesRows();
  // 迟到的响应不得覆盖"已经离开的页面"（与玩家中心各组同一套取舍）
  if ($('#m-games').classList.contains('hidden') || requestId !== myGamesRequestId || profileId !== state.profileId) return;
  box.innerHTML = '';
  if (!rows) { box.appendChild(ln('p', 'hint', 'matches.loadFailed')); return; }
  buildMyGamesRows(rows, box);
}

function closeMyGamesDom() { myGamesRequestId++; showScreen(state.gamesFrom || 'm-boards'); }

/** 关掉当前最上层的"非 game"层。返回是否真的关掉了一层。
 *  veto 未通过（有未保存草稿）时"不关"，但返回 true —— 因为 veto 自己会弹出确认框，
 *  对玩家来说已经是一次可读反馈，不该再让调用方去关下一层。
 *  返回键（popstate / __mwwBack）与 Esc（__wwEscClose）共用这一份，避免两条关闭路径行为漂移。 */
function closeTopOverlayLayer() {
  while (backStack.length && !overlayAlive(backStack[backStack.length - 1].kind)) backStack.pop();
  const top = backStack[backStack.length - 1];
  if (!top || top.kind === 'game') return false;
  if (top.veto && top.veto()) return true;
  const wasLeavePrompt = top.kind === 'modal' && state.leaveAskOpen;
  dropTopOverlay();
  try { top.closeDom(); } catch (_) {}
  if (wasLeavePrompt) {
    // 关掉的是"离局确认"= 取消离局：复位标志，之后仍可再次询问（与 popstate 分支同语义）
    state.leaveAskOpen = false;
    writeMobileHistory(backStack.length, true);
  }
  syncLayerScrollLock(); // 关层后立刻按"还剩几层"重算滚动锁，绝不把页面锁死
  return true;
}

/** Android 硬件返回桥（Capacitor 无 @capacitor/app，由 MainActivity 拦截返回键后调用）：
 *  与 popstate 同一条返回栈——处理一层；返回 true=已消费（留在应用），false=栈空（交给系统最小化）。
 *  计划 §10-5：关闭最上层面板 → 功能页返回（发言页签）→ 离局确认；一次返回只关一层。 */
window.__mwwBack = function () {
  while (backStack.length && !overlayAlive(backStack[backStack.length - 1].kind)) backStack.pop();
  if (!backStack.length) return false;
  const top = backStack[backStack.length - 1];
  if (top.kind === 'game') {
    if (state.gameTab && state.gameTab !== 'speech') { setGameTab('speech'); return true; }
    askLeaveGame();
    if (state.leaveAskOpen) writeMobileHistory(backStack.length, true);
    return true;
  }
  return closeTopOverlayLayer();
};

/**
 * Esc 关浮层（FIX-08）：监听器由 web/pwa.js 统一分发（全页只有一个 Esc 监听器）。
 * 只关"可关闭的浮层"，**不触发离局确认** —— Esc 不该等价于"退出对局"：栈底 game 哨兵时
 * 返回 false，pwa.js 据此认为"没有可关的层"。关闭一律走返回栈的统一关闭（遮罩、软键盘监听、
 * 返回栈深度、滚动锁都在那里清理），不再有"直接改 hidden"的旁路。
 */
window.__wwEscClose = function () {
  return closeTopOverlayLayer();
};

// ---------------- 浮层滚动锁（FIX-08） ----------------
/** 只要还有浮层开着就把 body 锁住，全关掉立刻释放。
 *  这里刻意**不**依赖"每条关闭路径都记得调用"这种约定——那种约定必然漏（按钮/遮罩/Esc/
 *  返回键/程序化关闭一共五条路，漏一条就是"浮层关了但页面再也滚不动"）。
 *  改为 MutationObserver 盯住真正的浮层容器，DOM 一变就重算；观察范围收窄到这四个容器，
 *  不订阅整个 body 子树（手机端事件流刷新很频繁，避免每次插入都重算）。 */
function syncLayerScrollLock() {
  const open = overlayAlive('modal') || overlayAlive('sheet') || overlayAlive('inspect') || overlayAlive('flip');
  $('#m-app').inert = open;
  document.body.classList.toggle('ww-layer-open', open);
}
for (const sel of ['#m-modal', '#m-sheet', '#m-flip']) {
  const node = document.querySelector(sel);
  if (!node) continue;
  // #m-flip 是静态节点、靠 class 切换显隐；#m-modal/#m-sheet 靠增删子节点
  new MutationObserver(syncLayerScrollLock).observe(node, sel === '#m-flip' ? { attributes: true, attributeFilter: ['class'] } : { childList: true });
}
// .inspect-stage 是直接挂在 body 上的浮层（开/关 = body 增删一个子节点）
new MutationObserver(syncLayerScrollLock).observe(document.body, { childList: true });

/** 底部弹层关闭前的一次性清理（换页/关层都要跑）。目前只有裁切页用它释放 ImageBitmap：
 *  位图不进 DOM、不会被 innerHTML = '' 回收，必须在所有出口显式 close()。 */
let sheetTeardown = null;
function runSheetTeardown() {
  if (!sheetTeardown) return;
  const fn = sheetTeardown;
  sheetTeardown = null;
  try { fn(); } catch (_) { /* 清理失败不得阻断关层 */ }
}
// M2-d §5.2：任何一次清空弹层都意味着"上一层已被销毁"——它登记的 dirty() 引用必须一起失效，
// 否则切档守卫会拿着一个已经不在页面上的表单，一直弹"有未保存内容"。
// （笔记/资料编辑器在**打开弹层之后**才登记自己的 dirty，见 openTagModal / openProfileEdit 末尾。）
function forgetOverlayDirty() { state.noteDirty = null; state.profileFormOpen = false; state.profileFormDirty = null; }
let modalTeardown = null, modalReturnFocus = null;
function runModalTeardown() { const fn = modalTeardown; modalTeardown = null; if (fn) { try { fn(); } catch (_) {} } }
function closeModalDom() {
  runModalTeardown(); $('#m-modal').innerHTML = ''; if (!overlayAlive('sheet')) forgetOverlayDirty(); syncLayerScrollLock();
  const previous = modalReturnFocus; modalReturnFocus = null;
  if (previous?.isConnected && !previous.disabled && !previous.closest?.('[hidden], .hidden, [inert]')) previous.focus({ preventScroll: true });
}
function closeSheetDom() {
  if (sheetViewportCleanup) sheetViewportCleanup(); sheetViewportCleanup = null;
  runSheetTeardown(); $('#m-sheet').innerHTML = ''; forgetOverlayDirty(); syncLayerScrollLock();
  const previous = sheetReturnFocus; sheetReturnFocus = null;
  if (previous?.isConnected && !previous.closest?.('[hidden], .hidden')) previous.focus({ preventScroll: true });
}
/** UI 关闭中部弹窗（X / 取消 / 按钮） */
function closeModalTop(force = false) {
  const top = backStack[backStack.length - 1];
  if (force !== true && top?.kind === 'modal' && top.veto && top.veto()) return;
  if (top && top.kind === 'modal') dropTopOverlay();
  closeModalDom();
}
/** UI 关闭底部弹层：有未保存修改时先过 veto（确认放弃），通过才真正关 */
function sheetDismiss() {
  const top = backStack[backStack.length - 1];
  if (top && top.kind === 'sheet' && top.veto && top.veto()) return;
  if (top && top.kind === 'sheet') dropTopOverlay();
  closeSheetDom();
}
/** 关闭底部弹层（保存成功/放弃等既有调用点）：直接关，不再询问 */
function closeSheet() {
  const top = backStack[backStack.length - 1];
  if (top && top.kind === 'sheet') dropTopOverlay();
  closeSheetDom();
}

/** All explicit lobby exits share cleanup; a finished match is not a resumable session. */
function returnToLobbyM() {
  if (state.returningToLobby) return;
  if (!state.view?.finished) {
    const draft = captureDraft();
    if (draft.text) {
      try {
        window.WWPublicHistoryUI.preserveRecoveredInput(state, sessionStorage, draft.text);
        if (state.recoveredInput?.storageFailed || state.actionDraftStorageFailed) throw new Error('INPUT_BACKUP_NOT_PERSISTED');
      } catch (_) { flash(I18N.t('game.leaveDraftFailed')); return; }
    }
    const draftStorage = window.WWPublicHistoryUI?.getActionDraftStorage?.(localStorage, sessionStorage);
    if (draftStorage) window.WWPublicHistoryUI?.clearActiveActionDraft(state, draftStorage);
  }
  state.returningToLobby = true; state.leaveAskOpen = false;
  if (state.view?.finished) {
    try {
      const saved = window.WWGameDraft.readHandle(localStorage, 'mww_current');
      // Another window may have selected a different match after this page loaded.
      if (saved?.gameId === state.game?.gameId) window.WWGameDraft.clearHandle(localStorage, 'mww_current');
    } catch (_) { /* Navigation remains usable with unavailable or malformed storage. */ }
  } else persistGameHandle(true);
  stopPolling(); location.reload();
}

function syncLeaveGamePromptM() {
  const hint = $('#m-leave-hint');
  if (state.leaveAskOpen && hint) I18N.bind(hint, state.view?.finished ? 'game.endedLeaveHint' : 'game.leaveHint');
}

/** Only unfinished matches need a leave confirmation; staying does not resume a paused match. */
function askLeaveGame() {
  if (state.view?.finished) { returnToLobbyM(); return; }
  if (state.leaveAskOpen) return;
  state.leaveAskOpen = true;
  const { wrap, body, actions: row } = makeDecisionPromptM('game.leaveTitle', 'home');
  const hint = ln('p', null, 'game.leaveHint'); hint.id = 'm-leave-hint'; body.appendChild(hint);
  const leave = lb('btn', 'game.lobby');
  leave.addEventListener('click', () => { closeModalTop(); returnToLobbyM(); });
  const stay = lb('btn primary', 'game.stayInMatch');
  stay.addEventListener('click', () => { state.leaveAskOpen = false; closeModalTop(); });
  row.append(leave, stay);
  openModal(wrap, { onTeardown: () => { state.leaveAskOpen = false; } });
}

async function api(method, url, body, options = {}) {
  let answer;
  try { answer = await window.WWHttpRequest.request(method, url, body, options); }
  catch (error) {
    if (error.errorCode) error.message = I18N.errorMessage(error, 0);
    throw error;
  }
  const { response: res, data } = answer;
  if (!res.ok) {
    if (res.status === 401 && data.auth === 'pairing') showPairingGate(); // LAN 模式未配对（SEC-01）
    const err = new Error(I18N.errorMessage(data, res.status));
    err.status = res.status; // 档案/标注的 409 并发冲突靠它精确识别（服务端文案里未必含"409"字样）
    err.errorCode = data.errorCode; err.params = data.params || {}; err.response = data;
    throw err;
  }
  return data;
}

// ---------------- 局域网配对门（整改 SEC-01 的前端半边） ----------------
// LAN 模式下未配对的管理请求会拿到 401 {auth:'pairing'}：弹配对码输入层，
// 配对成功写会话 Cookie 后自动刷新。配对码显示在服务本机的设置页上。
let pairingGateShown = false;
function showPairingGate() {
  if (pairingGateShown) return;
  pairingGateShown = true;
  const wrap = document.createElement('div');
  wrap.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(2,4,10,.88);display:flex;align-items:center;justify-content:center';
  wrap.innerHTML = '<div style="background:#0d1322;border:1px solid #2a3552;border-radius:12px;padding:22px 26px;max-width:340px;text-align:center">' +
    '<h3 style="margin:0 0 8px;color:#e8c56a">🌐 局域网配对</h3>' +
    '<p style="margin:0 0 12px;color:#9fb0d0;font-size:13px">这台设备尚未与管理会话配对。请查看<b style="color:#e8c56a">服务本机</b>设置页顶部的 6 位配对码，在下方输入（5 分钟内有效）。</p>' +
    '<input id="pair-code" inputmode="numeric" maxlength="6" placeholder="6 位配对码" style="width:100%;box-sizing:border-box;text-align:center;font-size:22px;letter-spacing:8px;padding:8px;background:#0a0f1c;border:1px solid #2a3552;border-radius:8px;color:#fff">' +
    '<div style="display:flex;gap:8px;margin-top:12px"><button id="pair-go" style="flex:1;padding:8px;background:#c9a227;border:0;border-radius:8px;font-weight:700">配对</button><button id="pair-cancel" style="padding:8px 12px;background:#1a2338;border:1px solid #2a3552;border-radius:8px;color:#9fb0d0">取消</button></div>' +
    '<p id="pair-err" style="color:#ff8080;font-size:12px;min-height:16px;margin:8px 0 0"></p></div>';
  document.body.appendChild(wrap);
  const done = () => location.reload();
  wrap.querySelector('#pair-cancel').addEventListener('click', () => wrap.remove());
  const go = async () => {
    const code = wrap.querySelector('#pair-code').value.trim();
    try {
      const r = await fetch('/api/auth/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
      if (r.ok) return done();
      const j = await r.json().catch(() => ({}));
      wrap.querySelector('#pair-err').textContent = j.error || '配对失败';
    } catch (e) { wrap.querySelector('#pair-err').textContent = e.message; }
  };
  wrap.querySelector('#pair-go').addEventListener('click', go);
  wrap.querySelector('#pair-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  wrap.querySelector('#pair-code').focus();
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// 整改（审核 P1-3）：不可信内容专用 textContent 创建器 —— 结算弹层的复盘文本靠它
const elText = (tag, cls, text) => { const d = document.createElement(tag); if (cls) d.className = cls; if (text != null) d.textContent = String(text); return d; };
const roleInfo = (rid) => {
  const meta = state.meta.roles[rid];
  if (!meta || I18N.getLang() !== 'en') return meta;
  return { ...meta, name: window.WWContentLocale.roleName(rid, meta, I18N.getLocale()), short: window.WWGameLocale.short(rid, meta, I18N.getLocale()) };
};
// 安全（整改 SEC-02）：昵称是用户可控输入，seatLabel 的返回值只用于 innerHTML 模板，源头转义
const seatLabel = (seat) => { const raw = window.WWGameLocale.seatName(seat, state.seatNames[seat], I18N.getLocale(), state.view?.players?.find(p => p.seat === seat)?.englishName); return escapeHtml(raw); };
const isMine = (e) => state.view && state.view.me && e.actor === state.view.me.seat;

// ---------------- 屏1：首页（品牌 / 档案 / 继续上局 / 开始新局） ----------------
async function init() {
  state.meta = await api('GET', '/api/meta');
  state.rules = JSON.parse(JSON.stringify(state.meta.defaultRules));
  applyBoard('adv12');
  const boardOptions = $('#m-board-options-body');
  const rulesHeading = $('#m-rules-list').previousElementSibling;
  boardOptions.append($('#m-board-summary'), $('#m-custom-editor'), rulesHeading, $('#m-rules-list'));
  renderBoardGrid();
  prepareBoardRules();
  wireMobileSetup();
  window.WWPresentation.autosize(document);
  window.WWPresentation.mobileViewport();
  wireSettings();
  wirePlayerCenter(); // 屏2b 玩家中心：返回键 + ③ 外观与操作那三个控件（内容渲染在 renderPlayerCenter）
  $('#m-next').addEventListener('click', gotoRules);
  $('#m-back').addEventListener('click', () => { if (!dismissTop()) showScreen('m-boards'); });
  $('#m-start').addEventListener('click', startGame);
  // P2-b：试玩开关必须一眼可见。它原来只藏在「⚙ 设置」弹窗最底下，
  // 实测出现过"以为在试玩、其实在花额度"（设置弹窗里的勾选状态看不见）。
  if ($('#m-mock-btn')) {
    const setMode = (mockMode) => {
      if (state.mock === mockMode) return;
      const changed = mobileWizardOf().setMode(mockMode ? 'mock' : 'real', { explicit: true });
      if (!changed.ok) { flash(I18N.t('setup.unknownResult')); return; }
      state.mock = mockMode;
      saveMobileSetupDraft();
      syncMockBtn();
      void refreshMobileModelStatus();
      // Cost is already persistent in the radio card and live mode status; a duplicate toast covered settings actions.
    };
    $('#m-mock-btn').addEventListener('click', () => setMode(true));
    const realBtn = document.querySelector('#m-real-btn');
    if (realBtn) realBtn.addEventListener('click', () => setMode(false));
    syncMockBtn();
  }
  $('#m-gear').addEventListener('click', openGear);
  $('#m-codex-btn').addEventListener('click', openCodexCardsModule);
  $('#m-codex-back').addEventListener('click', () => { if (!dismissTop()) closeCodexDom(); });
  $('#m-rulebook-btn').addEventListener('click', openRulebook);
  $('#m-mycard').addEventListener('click', showMyCard);
  $('#m-to-bottom').addEventListener('click', () => { scrollFlow(true); });
  $('#m-flow').addEventListener('scroll', onFlowScroll);
  $('#m-my-seat').addEventListener('change', () => {
    window.WWGameDraft.writeSeat(localStorage, 'ww_seat', $('#m-my-seat').value);
    renderSeatSelect();
    saveMobileSetupDraft();
  });
  $('#m-roster-open').addEventListener('click', () => getMobileSetupRosterUI().open());
  // 翻牌/确认/检视由共享 roleReveal 绑定，未揭示时不能通过旧监听器绕过闸门。
  // 玩家档案（PROF-01）：选择 + 管理 + "我的昵称"手改标记。加载失败不阻塞开局（服务端会归默认档案）
  $('#m-profile-select').addEventListener('change', (e) => onSelectProfile(e.target.value));
  $('#m-profile-manage').addEventListener('click', openProfileManager);
  $('#m-my-name').addEventListener('input', () => {
    $('#m-my-name').dataset.touched = '1';
    // R06：与档案昵称同一把尺子（20 码点）
    const c = window.WWProfileState.clampProfileText($('#m-my-name').value, window.WWProfileState.NICKNAME_MAX);
    if (c !== $('#m-my-name').value) $('#m-my-name').value = c;
    mobileSetupNameDraft?.set('nickname', c);
    saveMobileSetupDraft();
  });
  // ---- FIN-04 首页 ----
  $('#m-play-new').addEventListener('click', beginMobileSetup);
  $('#m-profile-chip').addEventListener('click', openPlayerCenter);
  $('#m-switch-profile').addEventListener('click', openNocturneProfileEntry);
  $('#m-resume-go').addEventListener('click', resumeGame);
  $('#m-tab-start').addEventListener('click', () => showScreen('m-boards'));
  $('#m-tab-game').addEventListener('click', openMyGamesPage); // M3 C1b：「对局」= 独立页（原来只弹底部弹层）
  $('#m-tab-codex').addEventListener('click', () => openCodex());
  $('#m-games-back').addEventListener('click', () => { if (!dismissTop()) closeMyGamesDom(); });
  // 「我的」= 独立页面（计划书 §5），不再只打开档案管理弹层；弹层仍是子流程（列表/编辑/回收站）
  $('#m-tab-me').addEventListener('click', openPlayerCenter);
  for (const link of document.querySelectorAll('[data-mobile-cast]')) link.addEventListener('click', event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault(); openMobileCast(link);
  });
  $('#m-cast-back').addEventListener('click', () => { dismissTop(); });
  $('#m-cast-retry').addEventListener('click', () => {
    const previous = state.castReference?.trigger;
    if (previous) { closeMobileCastDom(); openMobileCast(previous); }
  });
  // ---- FIN-06 局内页签 ----
  $('#m-tabbtn-speech').addEventListener('click', () => setGameTab('speech'));
  $('#m-tabbtn-players').addEventListener('click', () => setGameTab('players'));
  $('#m-tabbtn-notes').addEventListener('click', () => setGameTab('notes'));
  // ---- FIN-06 §10.10：回前台从服务端重新确认状态（锁屏/切后台/切网） ----
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      const v = state.view;
      state.hiddenSnap = v ? { day: v.day, phase: v.phase, task: (v.pending && v.pending.task) || '' } : null;
      persistGameHandle(true); // 离开前台：立即落一次"保存时间"
    } else if (state.game && state.game.gameId) {
      if (!state.stream) startPolling(); // 后台被系统杀掉的定时器/SSE 在这里救活
      poll();
    }
  });
  window.addEventListener('online', () => { if (state.game && state.game.gameId) poll(); });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    void window.WWProfileState.refreshCurrentProfile({ api, state, guard: getRequestGuard(),
      beforeRead: () => getProfileLocaleController().whenSettled(),
      onUpdated: profile => {
        void getProfileLocaleController().activate(profile);
        applyProfilePrefs(profile.preferences);
        renderProfileStrip();
      },
    });
  });
  window.addEventListener('storage', async (e) => {
    if (!window.WWProfileState.isSelectionKey(e.key)) return;
    // §5.2：**另一个窗口**切换了当前档案。本窗口正有未保存的资料/笔记时决策是 `defer` ——
    // 不弹原生确认框（那是本窗口自己的切档才该问的），更不许把正在填的内容删掉；
    // 只如实提示"那边切到了哪个档案，草稿仍归原档案"。
    const decision = window.WWSwitchGuard.decideSwitch({ dirty: hasUnsavedDraft(), source: window.WWSwitchGuard.OTHER_WINDOW });
    if (decision.action === 'defer') {
      const other = (state.profiles || []).find((x) => x.id === e.newValue);
      flash(`${decision.reason}${other ? `（另一窗口切到了「${other.nickname}」）` : ''}`);
    }
    await loadProfiles();
    if (!state.game) await loadResumeCard();
  });
  await loadProfiles();
  await loadResumeCard();
  window.__wwReady = true; // 放开 index.html 顶部那段"加载中"守卫
  initMobileSplashAndPortal();
  if (new URLSearchParams(location.search).has('choose')) openNocturneProfileEntry();
}

function openNocturneProfileEntry() {
  if (window.WWEntryPortal && window.WWEntryPortal.open) window.WWEntryPortal.open({ profiles: state.profiles, currentId: state.profileId, renderAvatar: renderAvatarInto, onSelect: onSelectProfile, onManage: openProfileManager });
  else openProfileManager();
}

// ---------------- 齿轮菜单（设置 / 规则书 / 结束本局 / 退出） ----------------
/** 菜单项：对局中才有的项（结束本局）按状态显示 */
/** One in-match menu: no duplicate legacy actions or role-reveal bypass. */
function openGear() { openSettingsModal(); }

/** A short decision has one padded heading, one scrolling message and a persistent action row. */
function makeDecisionPromptM(titleKey, icon) {
  const wrap = el('div', 'm-decision-prompt'), head = el('div', 'm-decision-head');
  const title = ln('h3', 'mtitle', titleKey);
  title.setAttribute('data-ww-icon', icon); window.WWIcons.mount(title); head.appendChild(title);
  const body = el('div', 'm-decision-body'), actions = el('div', 'btnrow m-decision-actions');
  wrap.append(head, body, actions); return { wrap, body, actions };
}

function askTerminate() {
  const { wrap, body, actions: row } = makeDecisionPromptM('game.terminate', 'end');
  wrap.setAttribute('data-tone', 'danger'); body.appendChild(ln('p', null, 'game.endConfirm'));
  let settled = false;
  const yes = lb('btn danger', 'game.confirmEnd');
  yes.addEventListener('click', () => { if (settled) return; settled = true; yes.disabled = true; closeModalTop(); terminateGame(true); });
  const no = lb('btn', 'common.cancel');
  no.addEventListener('click', closeModalTop);
  row.append(no, yes);
  openModal(wrap, { onTeardown: () => { settled = true; } });
}

/**
 * 对局内设置弹窗。
 *
 * 旧版这里只有一句"配置在首页改" + 两个按钮，正文极空 —— 用户反馈"点开设置只有一条线"；
 * 而齿轮里的入口却写着「接口 / 模型 / 节奏」，名不副实。
 * 现在：① 列出本局信息；② 给真正能立刻用的快捷入口；③ 接口/模型/节奏说明清楚
 * **为什么**对局中改不了（开局时参数已发给各 AI），并给一条真路（回首页改，本局会保存）。
 */
function openSettingsModal() {
  const v = state.view;
  const inGame = !!(state.game && state.game.gameId);
  const wrap = el('div'), body = el('div', 'mbody');
  const title = ln('h3', 'mtitle', 'home.setupNav'); title.setAttribute('data-ww-icon', 'settings'); window.WWIcons.mount(title); wrap.appendChild(title);
  if (v && inGame) {
    const info = el('div', 'setinfo');
    const row = (key, value) => {
      const line = el('div', 'set-row');
      line.append(ln('span', null, key), ln('b', null, 'profile.text', () => ({ text: value() })));
      info.appendChild(line);
    };
    row('game.matchId', () => state.game.gameId);
    row('game.progress', () => `${I18N.t('game.day', { n: v.day })} · ${window.WWContentLocale.phase(v.phase, PHASE_LABEL, I18N.getLocale())}`);
    row('game.alive', () => I18N.t('game.aliveCount', { n: v.players.filter(p => p.alive).length }));
    if (v.me?.role && (state.roleRevealed || v.finished)) row('game.myRole', () => roleInfo(v.me.role).name);
    body.appendChild(info);
  }
  const list = el('div', 'gear-list');
  const add = (key, icon, fn) => { const button = lb('gear-item', key, icon); button.addEventListener('click', fn); list.appendChild(button); };
  if (inGame && v?.me?.role) add('game.myCardAction', 'card', () => { closeModalTop(); showMyCard(); });
  add('codex.entry', 'codex', () => { closeModalDom(); openCodex(true); });
  add('game.connectionAction', 'settings', () => { closeModalTop(); openMobileSettings({ category: 'model' }); });
  add('settings.appearance', 'settings', () => { closeModalTop(); openPlayerCenter('appearance'); });
  add('settings.deviceData', 'notes', () => { closeModalTop(); openPlayerCenter('data'); });
  add('common.languageSwitch', 'lang', () => { closeModalTop(); toggleLang(); });
  body.append(list, ln('p', 'hint', 'game.menuScope'));
  getAudioUI().mount(body, false);
  wrap.appendChild(body);
  const actions = el('div', 'btnrow m-menu-actions');
  const lobby = lb('btn', 'game.lobby', 'home'); lobby.addEventListener('click', () => { closeModalTop(); askLeaveGame(); });
  actions.appendChild(lobby);
  if (inGame && v && !v.finished) { const end = lb('btn danger', 'game.terminate', 'end'); end.addEventListener('click', () => { closeModalTop(); askTerminate(); }); actions.appendChild(end); }
  const close = lb('btn ghost m-menu-close', 'common.close'); close.addEventListener('click', closeModalTop); actions.appendChild(close);
  wrap.appendChild(actions); openModal(wrap);
}

/** 切换界面语言：不刷新页面（局中刷新会打断对局），I18N.setLang 会立刻重刷所有 data-i18n 节点 */
function toggleLang() {
  const next = I18N.getLang() === 'en' ? 'zh-CN' : 'en';
  I18N.setLang(next);
  // i18n 会整块重写 data-i18n 元素的 textContent（词典里的导航文案仍带前导图标字形），
  // 所以必须在这里按 data-ww-icon 重画一遍，否则切一次语言徽记就退回 emoji。
  window.WWIcons.mount(document);
  // 图鉴内容是 JS 拼的（分区标题、徽记、AI 打法），不跟着 data-i18n 自动重刷
  flash(next === 'en' ? 'Language: English' : '界面语言：中文');
}

/**
 * 本局总结（手机端）。
 *
 * 为什么要有：桌面端一直有复盘面板（评分/MVP/终局真相），手机端结算后只有一句
 * "本局已结算"——用户反馈"手机端好像缺功能，至少结束后总结没有"。
 *
 * 数据全部来自服务端视图，不猜：v.score 是 computeScores(game) 的结果（api.js 在对局
 * 结束后才放进视图），终局身份在 finished 之后对所有座位可见。
 * 「AI 越玩越强」也首次在这里露出来：经验池取自 /api/stats 的 experiences，
 * 它由对局结束后的逐座位反思写入（api.js 的 experience.add），
 * 下一局开局时按角色注入 system 提示词（src/ai/experience.js）。
 */
async function openSummarySheet() {
  const v = state.view;
  if (!v || !v.finished) return;
  const gameId = state.game?.gameId, me = v.me || {}, score = v.score;
  const token = state.godMode ? state.game?.godToken : state.game?.playerToken;
  const pid = state.profileId, guard = getRequestGuard(), ticket = guard.begin(pid);
  const mine = score?.rows.find(r => r.seat === me.seat);
  const wrap = el('div'), body = el('div', 'mbody m-summary-body');
  wrap.dataset.gamePanel = 'summary';
  wrap.appendChild(ln('h3', 'mtitle m-summary-title', 'game.summary'));
  const rows = el('div', 'setinfo');
  const row = (key, value) => {
    const line = el('div', 'set-row');
    line.append(ln('span', null, key), ln('b', null, 'profile.text', () => ({ text: value() })));
    rows.appendChild(line);
  };
  row('game.result', () => window.WWGameLocale.winner(v.winner, I18N.getLocale()));
  row('game.days', () => I18N.t('game.day', { n: v.day || 0 }));
  if (v.usageStats && v.usageStats.calls > 0) {
    row('review.usage', () => I18N.t('review.usageSummary', { calls: v.usageStats.calls, input: v.usageStats.promptTokens, cached: v.usageStats.cachedTokens, output: v.usageStats.completionTokens }));
  }
  if (mine) {
    row('game.myRole', () => `${window.WWGameLocale.seatName(me.seat, '', I18N.getLocale())} · ${roleInfo(mine.role).name} · ${I18N.t(mine.alive ? 'game.alive' : 'game.dead')}`);
    row('game.myScore', () => I18N.t('game.points', { n: mine.score }));
  }
  body.appendChild(rows);
  if (v.winReason) body.appendChild(ln('p', 'hint', 'profile.text', () => ({ text: window.WWGameLocale.reason(v, I18N.getLocale()) })));
  if (mine?.details.length) {
    body.appendChild(ln('h4', null, 'game.scoreDetails'));
    const list = el('div', 'gear-list');
    for (let i = 0; i < mine.details.length; i++) list.appendChild(ln('div', 'set-row', 'profile.text', () => ({
      text: mine.detailEntries?.[i] ? window.WWGameLocale.scoreDetail(mine.detailEntries[i], I18N.getLocale()) : window.WWGameLocale.sourceText(mine.details[i], I18N.getLocale()),
    })));
    body.appendChild(list);
  }
  if (score?.rows.length) {
    if (score.mvp) body.appendChild(ln('p', 'hint', 'game.mvp', () => ({
      seat: score.mvp.seat, name: I18N.getLang() === 'en' && /\p{Script=Han}/u.test(score.mvp.name) ? `Player ${score.mvp.seat}` : score.mvp.name,
      role: roleInfo(score.mvp.role).name, score: score.mvp.score,
    })));
    body.appendChild(ln('h4', null, 'game.rankings'));
    for (const r of score.rows) {
      const line = el('div', 'm-score-row');
      line.append(ln('span', null, 'profile.text', () => ({ text: `${window.WWGameLocale.seatName(r.seat, '', I18N.getLocale())} · ${roleInfo(r.role).name}${r.seat === me.seat ? ' · ' + I18N.t('game.me') : ''}` })),
        ln('b', null, 'game.points', { n: r.score }));
      body.appendChild(line);
    }
  }
  body.appendChild(ln('h4', null, 'game.truth'));
  body.appendChild(ln('p', 'hint', 'profile.text', () => ({ text: (v.players || []).map(p => `${window.WWGameLocale.seatName(p.seat, '', I18N.getLocale())} · ${p.role ? roleInfo(p.role).name : I18N.t('common.unavailable')}`).join(' · ') })));
  body.appendChild(ln('h4', null, 'review.summaryTitle'));
  const rev = ln('p', 'm-review-body', 'profile.text', () => ({ text: window.WWGameLocale.reviewText(v.review, I18N.getLocale()) }));
  rev.hidden = !v.review?.text;
  rev.id = 'm-review-box'; body.appendChild(rev);
  const source = ln('p', 'hint m-review-source', v.review?.mode === 'ai' ? 'review.aiTag' : 'review.ruleTag', () => ({ reason: window.WWGameLocale.reviewReason(v.review, I18N.getLocale()) }));
  source.hidden = !v.review?.text; body.appendChild(source);
  const status = ln('p', 'hint m-review-status', 'game.reviewLoading'); status.setAttribute('role', 'status'); body.appendChild(status);
  wrap.appendChild(body);
  const usage = ln('p', 'hint m-review-usage', v.mock ? 'review.mockReason' : 'review.paidHint');
  usage.hidden = !!v.review?.text; body.appendChild(usage);
  const actions = el('div', 'btnrow m-summary-actions'), coach = lb('btn primary', v.mock ? 'review.ruleAction' : 'game.coach', 'coach'), close = lb(v.review?.text ? 'btn primary' : 'btn', 'common.close');
  coach.dataset.reviewAction = 'generate'; coach.hidden = !!v.review?.text;
  coach.disabled = true;
  const check = lb('btn', 'review.checkStatus'); check.dataset.reviewAction = 'check'; check.hidden = true;
  const retrySave = lb('btn primary', 'review.retrySave'); retrySave.dataset.reviewAction = 'retry-save'; retrySave.hidden = true;
  close.dataset.reviewAction = 'close';
  coach.addEventListener('click', () => requestReview());
  close.addEventListener('click', closeModalTop);
  actions.append(coach, check, retrySave, close); wrap.appendChild(actions);
  const active = () => rev.isConnected && state.game?.gameId === gameId && state.profileId === pid && guard.isCurrent(ticket)
    && (state.godMode ? state.game?.godToken : state.game?.playerToken) === token;
  const issuePanel = window.WWReviewReader.mountIssue({ host: body }, { I18N, el, ln });
  const display = window.WWReviewReader.mountDisplay({ host: body, pid: v.ownerProfileId || state.game?.ownerProfileId || pid,
    gameId, isAlive: active, onSaved: () => reader.read() }, { api, I18N, el, ln, lb, state });
  const reader = window.WWReviewReader.create({ api,
    readUrl: `/api/games/${gameId}/review?token=${encodeURIComponent(token || '')}`,
    postUrl: `/api/games/${gameId}/review`, postBody: { token, seat: me.seat || 1 }, isAlive: active,
    saveUrl: `/api/games/${gameId}/review/save`, saveBody: { token },
    onState: (phase, review, issue) => {
      issuePanel.show(issue);
      display.update(issue ? null : review);
      if (review && !issue) state.view.review = review;
      const completed = !issue && review?.status === 'done' && !!review.text;
      if (issue) { rev.hidden = true; source.hidden = true; }
      const unknown = ['read-error', 'submit-error', 'timeout'].includes(phase);
      coach.disabled = !['empty', 'error'].includes(phase); coach.hidden = completed || unknown;
      check.hidden = !unknown;
      retrySave.hidden = !completed || !['failed', 'recovery'].includes(review.persistence) || unknown; retrySave.disabled = phase === 'submitting';
      usage.hidden = completed || !!issue;
      if (completed) {
        rev.hidden = false; source.hidden = false;
        if (review.persistence === 'failed') close.classList.remove('primary'); else close.classList.add('primary');
        I18N.bind(rev, 'profile.text', () => ({ text: window.WWGameLocale.reviewText(review, I18N.getLocale()) }));
        I18N.bind(source, review.mode === 'ai' ? 'review.aiTag' : 'review.ruleTag', () => ({ reason: window.WWGameLocale.reviewReason(review, I18N.getLocale()) }));
        I18N.bind(status, issue ? 'review.issueStatus' : review.persistence === 'failed' ? 'review.saveFailed' : review.persistence === 'pending' ? 'review.saving' : review.persistence === 'recovery' ? 'review.recoverySaved'
          : review.displayOrigin === 'saved-facts' ? 'review.rebuiltHint' : 'review.savedHint');
      } else I18N.bind(status, issue ? 'review.issueStatus' : phase === 'interrupted' ? review.mayHaveCharged === false ? 'review.interruptedMock' : 'review.interrupted' : ['checking', 'submitting', 'running'].includes(phase) ? 'game.reviewLoading'
        : phase === 'empty' ? 'review.noneCurrent' : phase === 'timeout' ? 'game.reviewTimeout' : 'review.readFailed');
    } });
  rev._reviewReader = reader;
  check.addEventListener('click', () => { void reader.read(); });
  retrySave.addEventListener('click', () => { void reader.retrySave(); });
  openModal(wrap, { vetoClose: () => display.isDirty() && !confirm(I18N.t('review.displayLeave')),
    onTeardown: () => { display.dispose(); reader.dispose(); } });
  void reader.read(); // GET only: closing/reopening must not start another paid task.
  const tail = ln('p', 'hint', 'game.expLoading'); body.appendChild(tail);
  try {
    const st = await api('GET', '/api/stats');
    if (!tail.isConnected || !active()) return;
    const entries = Object.entries(st?.experiences || {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
    const total = entries.reduce((n, [, count]) => n + count, 0);
    I18N.bind(tail, total ? 'game.expCount' : 'game.expEmpty', () => ({ n: total, roles: entries.slice(0, 6).map(([rid, n]) => `${roleInfo(rid)?.name || rid} ${n}`).join(' · ') }));
  } catch (_) { if (tail.isConnected && active()) I18N.bind(tail, 'game.expFailed'); }
}

/**
 * 请求/查看 AI 复盘（手机端）：与桌面端同一个接口（POST /api/games/:id/review）。
 * 会花一次模型调用，所以做成显式按钮而不是自动触发。
 */
async function requestReview() {
  return document.getElementById('m-review-box')?._reviewReader?.generate();
}

/** 点身份牌：只有亲手揭示过才直接亮正面，不能把“浮层已展示”当成“已揭示”。 */
function hideFlipDom() { roleRevealController?.cancel(); $('#m-flip').classList.add('hidden'); syncLayerScrollLock(); }
function dismissFlip() {
  const top = backStack[backStack.length - 1];
  if (top && top.kind === 'flip') dropTopOverlay(); // 返回键/完成键同一条路径：只关翻牌这一层
  hideFlipDom();
}
function showMyCard() {
  if (!state.view || !state.view.me || !state.view.me.role) return;
  maybeShowRole(state.view, true);
}

/** 底部坞左侧的身份牌（常驻；旧版要点顶部 🎴 才看得到） */
function renderMyCard(v) {
  const box = $('#m-mycard');
  const me = v && v.me;
  if (!me || !me.role) { box.innerHTML = ''; box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const visible = !!(state.roleRevealed || v.finished);
  const sig = `${visible ? me.role : 'hidden'}|${me.seat}|${me.alive}|${me.isSheriff}|${I18N.getLocale()}`;
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  box.innerHTML = roleArtHtml();
  if (visible) {
    mountRoleArt(box, me.role, window.CardFrame.SIZES.phone);
    box.title = I18N.t('game.cardTitle', { seat: me.seat, role: roleInfo(me.role).name });
  } else window.CardFrame.mount(box.querySelector('.role-frame-host'), { revealed: false, locale: I18N.getLocale(), width: window.CardFrame.SIZES.phone });
  if (!visible) box.title = I18N.t('game.myCard');
  box.setAttribute('aria-label', box.title);
}

function applyBoard(id) {
  state.boardId = id;
  const tpl = state.meta.boards[id];
  state.boardCounts = tpl ? { ...tpl.roles } : { ...state.boardCounts };
}

function renderBoardGrid() {
  const grid = $('#m-board-grid');
  grid.innerHTML = '';
  for (const b of Object.values(state.meta.boards)) {
    const total = Object.values(b.roles).reduce((a, c) => a + c, 0);
    const card = el('button', 'm-board-card' + (state.boardId === b.id ? ' sel' : ''));
    card.type = 'button'; card.setAttribute('aria-pressed', String(state.boardId === b.id));
    card.append(elText('span', 'm-seats', String(total)),
      ln('h3', null, 'profile.text', () => ({ text: window.WWContentLocale.board(b.id, b, I18N.getLocale()).name })),
      ln('p', null, 'profile.text', () => ({ text: window.WWContentLocale.composition(b.roles, state.meta.roles, I18N.getLocale()) })),
      ln('p', 'm-board-evidence', 'profile.text', () => ({ text: window.WWContentLocale.board(b.id, b, I18N.getLocale()).desc })));
    card.addEventListener('click', () => {
      state.boardId = b.id;
      state.boardCounts = { ...b.roles };
      // 板子内置板规（如狼美人局女巫不可自救）预填进规则页，仍可手动调整
      state.rules = { ...JSON.parse(JSON.stringify(state.meta.defaultRules)), ...JSON.parse(JSON.stringify(b.rules || {})) };
      grid.querySelectorAll('.m-board-card').forEach((x) => { x.classList.remove('sel'); x.setAttribute('aria-pressed', 'false'); });
      card.classList.add('sel');
      card.setAttribute('aria-pressed', 'true');
      prepareBoardRules();
      saveMobileSetupDraft();
      $('#m-next').disabled = false;
    });
    grid.appendChild(card);
  }
  const custom = el('button', 'm-board-card' + (state.boardId === 'custom' ? ' sel' : ''));
  custom.type = 'button'; custom.setAttribute('aria-pressed', String(state.boardId === 'custom'));
  custom.append(elText('span', 'm-seats', '✦'),
    ln('h3', null, 'profile.text', () => ({ text: window.WWContentLocale.board('custom', null, I18N.getLocale()).name })),
    ln('p', null, 'profile.text', () => ({ text: window.WWContentLocale.board('custom', null, I18N.getLocale()).desc })));
  custom.addEventListener('click', () => {
    state.boardId = 'custom';
    grid.querySelectorAll('.m-board-card').forEach((x) => { x.classList.remove('sel'); x.setAttribute('aria-pressed', 'false'); });
    custom.classList.add('sel');
    custom.setAttribute('aria-pressed', 'true');
    prepareBoardRules();
    saveMobileSetupDraft();
    $('#m-board-options').open = true;
    $('#m-board-options').scrollIntoView({ block: 'start' });
    $('#m-next').disabled = false;
  });
  grid.appendChild(custom);
  $('#m-next').disabled = false;
}

let settingsRequestId = 0;
let mobileModelSession = null;
let mobileSettingsVeto = null;
let mobileSettingsCategory = null;
let mobileSettingsReturn = null;
function closeMobileSettings() {
  // dismissTop owns the veto. Calling it here as well caused a double prompt and a cancelled return to the lobby.
  if (backStack.length) { dismissTop(); return; }
  if (mobileSettingsVeto?.()) return;
  resetMobileSettings(); mobileSettingsReturn = null; showScreen('m-boards');
}
function mobileSettingsReturnCurrent(context) {
  return context && context.profileId === state.profileId && getRequestGuard().isCurrent(context.ticket)
    && (!context.wizard || context.wizard === mobileSetupWizard)
    && (context.from !== 'm-game' || context.gameId === state.game?.gameId);
}
function focusSettingsHeading() {
  const title = $('#m-settings-title'); title.tabIndex = -1; title.focus({ preventScroll: true });
}
function wireSettings() {
  $('#m-settings-btn').addEventListener('click', openMobileSettings);
  $('#m-settings-lang').addEventListener('click', toggleLang);
  $('#m-settings-back').addEventListener('click', closeMobileSettings);
  document.querySelectorAll('[data-mobile-settings]').forEach((button) => button.addEventListener('click', () => {
    const category = button.dataset.mobileSettings;
    mobileSettingsCategory = category;
    settingsRequestId++;
    if (category === 'appearance' || category === 'data') {
      openPlayerCenter(category);
      return;
    }
    $('#m-settings-menu').hidden = true;
    $('#m-settings-detail').hidden = false;
    $('#m-settings .m-scroll').scrollTop = 0;
    trackOverlay('settings-category', resetMobileSettings, { veto: () => mobileSettingsVeto ? mobileSettingsVeto() : false });
    if (category === 'model') void openModelSettings();
    else {
      I18N.bind($('#m-settings-title'), 'settings.about');
      $('#m-settings-detail').replaceChildren(ln('h3', null, 'settings.aboutTitle'), ln('p', 'hint', 'settings.version', () => ({ version: state.meta.version || I18N.t('common.unavailable') })), ln('p', 'hint', 'settings.localDevice'));
      focusSettingsHeading();
    }
  }));
}

function resetMobileSettings() {
  settingsRequestId++;
  if (mobileModelSession) mobileModelSession.close();
  mobileModelSession = null;
  mobileSettingsVeto = null;
  $('#m-settings-menu').hidden = false;
  $('#m-settings-detail').hidden = true;
  $('#m-settings-detail').replaceChildren();
  I18N.bind($('#m-settings-title'), 'home.setupNav');
  const trigger = document.querySelector(`[data-mobile-settings="${mobileSettingsCategory}"]`);
  if (trigger && !$('#m-settings').classList.contains('hidden')) trigger.focus({ preventScroll: true });
}
function openMobileSettings(options) {
  const directModel = options?.category === 'model';
  const from = ['m-boards', 'm-setup', 'm-player', 'm-game', 'm-rules', 'm-games', 'm-codex'].find((id) => !$('#' + id).classList.contains('hidden')) || 'm-boards';
  const trigger = document.activeElement;
  const context = { from, trigger, profileId: state.profileId, ticket: getRequestGuard().begin(state.profileId),
    wizard: ['m-setup', 'm-rules'].includes(from) ? mobileSetupWizard : null, gameId: state.game?.gameId };
  resetMobileSettings();
  mobileSettingsReturn = context;
  showScreen('m-settings');
  focusSettingsHeading();
  trackOverlay('screen-settings', () => {
    resetMobileSettings(); mobileSettingsReturn = null;
    if (!mobileSettingsReturnCurrent(context)) { showScreen('m-boards'); flash(I18N.t('settings.returnExpired')); return; }
    showScreen(from);
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    if (from === 'm-setup') void refreshMobileModelStatus();
    if (from === 'm-rules') {
      I18N.clear($('#m-err')); $('#m-err').textContent = ''; $('#m-repair-settings').hidden = true;
    }
  }, { veto: () => mobileSettingsVeto ? mobileSettingsVeto() : false });
  if (directModel) {
    mobileSettingsCategory = 'model';
    $('#m-settings-menu').hidden = true;
    $('#m-settings-detail').hidden = false;
    void openModelSettings(); // One return layer, rather than settings menu + model page.
  }
}
async function openModelSettings() {
  const requestId = ++settingsRequestId;
  if (mobileModelSession) mobileModelSession.close();
  I18N.bind($('#m-settings-title'), 'settings.modelCategory');
  focusSettingsHeading();
  const wrap = el('form', 'ng-model-settings');
  wrap.addEventListener('submit', event => event.preventDefault());
  const body = el('div', 'ng-model-scroll');
  const status = ln('p', 'hint ng-model-status', 'settings.connectionLoading');
  status.id = 'ms-result'; status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  const retry = lb('btn ghost', 'settings.loadRetry'); retry.type = 'button'; retry.hidden = true;
  // Outside the disabled fieldset: cancellation remains reachable while diagnostic inputs are locked.
  const diagnosticControls = el('div', 'ng-diagnostic-controls'); diagnosticControls.hidden = true;
  const cancel = lb('btn ghost', 'settings.cancelDiagnostic'); cancel.type = 'button'; cancel.id = 'ms-cancel-diagnostic';
  diagnosticControls.append(ln('p', 'hint', 'settings.cancelHint'), cancel);
  body.append(ln('p', 'hint', 'settings.modelScope'), status, diagnosticControls, retry);
  wrap.appendChild(body);
  $('#m-settings-detail').replaceChildren(wrap);
  let controls = null, actionControls = null, baseline = '', savedConfig = null;
  const paces = (state.meta && state.meta.paces) || [];
  const paceKeys = { fast: 'settings.paceFast', standard: 'settings.paceStandard', deep: 'settings.paceDeep', custom: 'settings.paceCustom' };
  const paceDescriptions = { fast: 'settings.paceFastHint', standard: 'settings.paceStandardHint', deep: 'settings.paceDeepHint' };
  const field = selector => controls.querySelector(selector);
  const readDraft = () => {
    const body = { baseUrl: field('#ms-baseurl').value.trim(), model: field('#ms-model').value.trim(), modelFast: field('#ms-modelfast').value.trim(), maxTokens: Number(field('#ms-maxtokens').value), temperature: Number(field('#ms-temp').value), reasoningEffort: field('#ms-effort').value, fastEffort: field('#ms-fasteffort').value, contextBudget: Number(field('#ms-budget').value) };
    const pace = field('#ms-pace').value;
    if (pace && pace !== 'custom') body.pace = pace;
    const key = field('#ms-key').value.trim();
    if (key) body.apiKey = key;
    const extraKeys = field('#ms-keys').value.split(/[\s,;、]+/).filter(Boolean);
    if (extraKeys.length) body.apiKeys = extraKeys; // Blank fields never clear saved credentials.
    return body;
  };
  const paceHint = () => {
    const id = field('#ms-pace').value, pace = paces.find(x => x.id === id);
    I18N.bind(field('#ms-pace-hint'), pace && paceDescriptions[id] ? 'settings.paceLimits' : 'settings.paceCustomHint', () => ({
      description: I18N.t(paceDescriptions[id] || 'settings.paceCustomHint'), events: pace?.values.digestMinEvents ?? '?', notes: pace?.values.digestKeep ?? '?',
    }));
  };
  const updateConfig = cfg => {
    savedConfig = cfg;
    field('#ms-pace').value = paces.some(p => p.id === cfg.pace) ? cfg.pace : 'custom';
    paceHint();
    I18N.bind(field('#ms-key'), cfg.hasKey ? 'settings.keySaved' : 'settings.keyPlaceholder', { mask: cfg.apiKeyMasked || '…' }, 'placeholder');
    I18N.bind(field('#ms-keys'), cfg.extraKeys ? 'settings.extraKeysSaved' : 'settings.extraKeysEmpty', { n: cfg.extraKeys || 0 }, 'placeholder');
    I18N.bind(field('#ms-pool'), 'profile.text', () => ({ text: localizedPoolHint(savedConfig) }));
  };
  const session = window.WWModelConfigSession.create({ request: api,
    onSaved(saved) {
      field('#ms-key').value = ''; field('#ms-keys').value = '';
      I18N.bind(field('#ms-key'), saved.hasKey ? 'settings.keySaved' : 'settings.keyPlaceholder', { mask: saved.apiKeyMasked }, 'placeholder');
      baseline = JSON.stringify(readDraft());
    },
    onChange(view) {
      if (requestId !== settingsRequestId) return;
      const locked = view.busy || ['saveUnknown', 'readbackError'].includes(view.status);
      for (const group of [controls, actionControls]) if (group) { group.disabled = locked; group.setAttribute('aria-busy', String(view.busy)); }
      const wasDiagnosticHidden = diagnosticControls.hidden;
      diagnosticControls.hidden = !view.cancellable && view.status !== 'cancelling'; cancel.disabled = !view.cancellable;
      if (view.cancellable && wasDiagnosticHidden) { cancel.focus({ preventScroll: true }); diagnosticControls.scrollIntoView?.({ block: 'nearest' }); }
      if (diagnosticControls.hidden && document.activeElement === cancel) { status.tabIndex = -1; status.focus({ preventScroll: true }); }
      retry.hidden = !['loadError', 'saveUnknown', 'readbackError', 'cancelled'].includes(view.status);
      const keys = { loading: 'settings.connectionLoading', ready: 'settings.connectionUnchecked', edited: 'settings.edited', saving: 'settings.saving', saved: 'settings.saved', testing: 'settings.testing', tested: 'settings.tested', probing: 'settings.probing', probed: 'settings.probeDone', cancelling: 'settings.cancelling', cancelled: 'settings.cancelled', saveUnknown: 'settings.saveUnknown', readbackError: 'settings.readbackError' };
      if (view.config?.connectionStatus?.status === 'verified') {
        keys.ready = 'settings.connectionVerified'; keys.saved = 'settings.savedVerified';
      } else if (view.config?.connectionStatus?.status === 'failed') keys.ready = 'settings.connectionFailed';
      const problem = () => I18N.errorMessage(view.error?.response || { errorCode: view.error?.errorCode, error: view.error?.message }, view.error?.status);
      const key = keys[view.status] || (view.status === 'loadError' ? 'settings.connectionLoadFailed' : 'settings.failed');
      I18N.bind(status, key, () => ({ error: problem(), ms: view.result?.latencyMs ?? view.config?.connectionStatus?.latencyMs ?? '?',
        limits: (view.result?.results || []).map(x => I18N.t('settings.probeLimit', { index: x.index + 1, limit: x.limit })).join('; '), n: view.result?.pool?.channels ?? '?',
      }));
      status.dataset.status = view.status;
      if (controls && view.config && (view.config !== savedConfig || ['saved', 'tested', 'probed'].includes(view.status))) { updateConfig(view.config); baseline = JSON.stringify(readDraft()); }
    },
  });
  mobileModelSession = session;
  cancel.addEventListener('click', () => session.cancel());
  mobileSettingsVeto = (reloading = false) => {
    const view = session.snapshot();
    if (view.busy) return !confirm(I18N.t('settings.leaveBusy'));
    return !!(controls && JSON.stringify(readDraft()) !== baseline && !confirm(I18N.t(reloading ? 'settings.reloadDraft' : 'settings.leaveDirty')));
  };
  retry.addEventListener('click', () => { if (!mobileSettingsVeto(true)) void openModelSettings(); });
  if (!await session.load() || requestId !== settingsRequestId || $('#m-settings-detail').hidden || $('#m-settings').classList.contains('hidden')) return;
  const cfg = session.snapshot().config;
  controls = el('fieldset', 'ng-model-form');
  const input = (id, key, value, type = 'text', hint) => {
    const label = el('label', 'ng-model-field'), control = el(type === 'textarea' ? 'textarea' : 'input');
    control.id = id; control.value = value ?? '';
    if (type !== 'textarea') control.type = type;
    control.autocomplete = 'off'; control.spellcheck = false;
    label.append(ln('span', null, key), control);
    if (hint) {
      const description = ln('small', 'hint', hint); description.id = `${id}-hint`;
      control.setAttribute('aria-describedby', description.id); label.appendChild(description);
    }
    controls.appendChild(label); return control;
  };
  const select = (id, key, values, value) => {
    const label = el('label', 'ng-model-field'), control = el('select'); control.id = id;
    for (const [v, text] of values) { const option = ln('option', null, text); option.value = v; control.appendChild(option); }
    control.value = value; label.append(ln('span', null, key), control); controls.appendChild(label); return control;
  };
  input('ms-baseurl', 'api.addressShort', cfg.baseUrl, 'url');
  input('ms-model', 'api.modelShort', cfg.model);
  input('ms-key', 'api.keyShort', '', 'password');
  const fast = input('ms-modelfast', 'settings.fastModel', cfg.modelFast);
  I18N.bind(fast, 'settings.fastModelPlaceholder', null, 'placeholder');
  input('ms-keys', 'settings.extraKeys', '', 'textarea', 'settings.extraKeysHint');
  const pool = el('p', 'hint'); pool.id = 'ms-pool'; controls.appendChild(pool);
  const probe = lb('btn ghost', 'settings.probe'); probe.id = 'ms-probe'; probe.type = 'button'; controls.appendChild(probe);
  select('ms-pace', 'settings.pace', [...paces.filter(p => paceKeys[p.id]).map(p => [p.id, paceKeys[p.id]]), ['custom', paceKeys.custom]], cfg.pace);
  const paceLine = el('p', 'hint'); paceLine.id = 'ms-pace-hint'; controls.appendChild(paceLine);
  input('ms-maxtokens', 'settings.maxTokens', cfg.maxTokens ?? 8000, 'number', 'settings.maxTokensHint');
  const effortOptions = [['low', 'settings.effortLow'], ['medium', 'settings.effortMedium'], ['high', 'settings.effortHigh']];
  select('ms-effort', 'settings.speechEffort', effortOptions, cfg.reasoningEffort || 'low');
  select('ms-fasteffort', 'settings.fastEffort', effortOptions, cfg.fastEffort || 'low');
  const temperature = input('ms-temp', 'settings.temperature', cfg.temperature ?? 0.8, 'number'); temperature.step = '0.1';
  input('ms-budget', 'settings.contextBudget', cfg.contextBudget ?? 12000, 'number', 'settings.contextBudgetHint');
  const actions = el('div', 'btnrow');
  const save = lb('btn primary', 'common.save'), test = lb('btn ghost', 'settings.testButton');
  save.type = 'button'; test.type = 'button';
  save.id = 'ms-save'; test.id = 'ms-test'; actions.append(save, test); controls.appendChild(actions);
  if (['m-setup', 'm-rules', 'm-game'].includes(mobileSettingsReturn?.from)) {
    const context = mobileSettingsReturn, saveReturn = lb('btn ghost', 'settings.saveReturn');
    saveReturn.type = 'button'; saveReturn.id = 'ms-save-return'; actions.appendChild(saveReturn);
    saveReturn.addEventListener('click', async () => {
      if (await session.save(readDraft()) && requestId === settingsRequestId && mobileSettingsReturn === context) closeMobileSettings();
    });
  }
  const usageSection = el('div', 'ng-usage-section');
  usageSection.style.cssText = 'margin-top:16px;padding-top:12px;border-top:1px solid var(--ng-card-border,#333)';
  const usageBtn = lb('btn ghost small', 'usage.refresh');
  usageBtn.type = 'button';
  const usageSummary = el('p', 'hint');
  const usageDetails = el('div', 'hint');
  usageDetails.style.cssText = 'display:none;margin-top:8px;font-size:12px;line-height:1.5;';
  usageSection.append(usageBtn, usageSummary, usageDetails);
  controls.appendChild(usageSection);

  usageBtn.addEventListener('click', async () => {
    usageSummary.textContent = I18N.t('common.loading');
    try {
      const res = await api('GET', '/api/device/usage');
      const costStr = res.cost?.known ? res.cost.displayCost : I18N.t('usage.unknownCost');
      usageSummary.textContent = I18N.t('usage.summary', {
        requests: res.totalRequests || 0,
        succeeded: res.succeeded || 0,
        failed: res.failed || 0,
        cost: costStr,
      });
      const lines = [];
      if (res.cost?.known) {
        lines.push(I18N.t('usage.priceInfo', {
          model: res.cost.model,
          currency: res.cost.currency,
          source: res.cost.source,
          date: res.cost.effectiveDate,
        }));
      } else if (res.cost?.reason) {
        lines.push(I18N.getLang() === 'zh' ? (res.cost.reasonZh || res.cost.reason) : (res.cost.reasonEn || res.cost.reason));
      }
      if (res.cost?.hasUnknownUsage) {
        lines.push(I18N.t('usage.unknownWarning', { count: res.cost.unknownUsageRequests }));
      }
      lines.push(I18N.t('usage.tokens', {
        prompt: res.reported?.promptTokens || 0,
        completion: res.reported?.completionTokens || 0,
        cached: res.reported?.cachedTokens || 0,
      }));
      usageDetails.style.display = '';
      usageDetails.innerHTML = lines.map(l => escapeHtml(l)).join('<br>');
    } catch (err) {
      usageSummary.textContent = String(err.message || err);
    }
  });

  const arrangedActions = window.WWPresentation.modelForm(controls, 'ms');
  // The footer owns real layout space: fields never scroll underneath its buttons.
  // Separate disabled fieldsets keep cancellation outside the diagnostic lock.
  actionControls = el('fieldset', 'ng-model-actions');
  actionControls.appendChild(arrangedActions);
  body.insertBefore(controls, retry);
  wrap.appendChild(actionControls);
  updateConfig(cfg); baseline = JSON.stringify(readDraft());
  controls.addEventListener('input', () => session.edit());
  controls.addEventListener('change', () => session.edit());
  for (const suffix of ['effort', 'fasteffort', 'budget']) field(`#ms-${suffix}`).addEventListener('change', () => {
    field('#ms-pace').value = 'custom'; paceHint(); session.edit();
  });
  field('#ms-pace').addEventListener('change', e => {
    const pace = paces.find(x => x.id === e.target.value);
    if (pace) {
      field('#ms-effort').value = pace.values.reasoningEffort;
      field('#ms-fasteffort').value = pace.values.fastEffort;
      field('#ms-budget').value = pace.values.contextBudget;
    }
    paceHint();
  });
  save.addEventListener('click', () => session.save(readDraft()));
  test.addEventListener('click', () => session.test(readDraft()));
  probe.addEventListener('click', () => { if (confirm(I18N.t('settings.probeConfirm'))) return session.probe(readDraft()); });
}

function localizedPoolHint(cfg) {
  const pool = cfg?.pool, live = pool?.channels || cfg?.channels || 1;
  const limits = pool?.slots?.length > 1 ? I18N.t('settings.poolLimits', { limits: pool.slots.map(s => s.limit).join('/') }) : '';
  const adaptive = pool?.adaptive === false ? I18N.t('settings.poolOff') : pool?.ramps > 0 ? I18N.t('settings.poolRamps', { n: pool.ramps }) : I18N.t('settings.poolAdaptive');
  return I18N.t('settings.pool', { n: live, limits, adaptive });
}

// ---------------- 屏2：角色图鉴 ----------------
/** 挂载共享图鉴（web/codex.js）。手机端用 sheet 模式：点牌不挤右侧栏，而是弹层看细节。 */
function openCodex(replace) {
  state.codexFrom = ['m-boards', 'm-setup', 'm-settings', 'm-rules', 'm-game', 'm-games', 'm-player'].find((id) => !$('#' + id).classList.contains('hidden')) || 'm-boards';
  showScreen('m-codex');
  // 进入返回栈：从齿轮/设置弹窗里进来时替换那一层（replace），返回键不空关一层
  if (replace) overlayReplaceNext = true;
  trackOverlay('screen-codex', closeCodexDom);
  if (typeof enterCodexHubState === 'function') { enterCodexHubState(); return; }
  window.Codex.mount({
    meta: state.meta,
    mode: 'pages', // 手机端按阵营分页：每页一屏、满页续下一页，点牌弹层看细节
    artBase: '../assets/roles/', // 手机端在 /m/ 下，立绘要上一层（写死相对路径会 404 成一排碎图）
    // 本局在场：选中的板子里有几张（开局前也能看到，进对局后 view.board 更准）
    counts: () => (state.view && state.view.board && state.view.board.roles) || state.boardCounts || {},
    onPick: showCodexDetail,
    onInspect: (rid) => { if (rid) openInspect(rid); },
    onRulebook: openRulebook,
  });
}

function closeCodexDom() { if (typeof handleCodexBackNavigation === 'function' && handleCodexBackNavigation()) return; showScreen(state.codexFrom || 'm-boards'); }

// ---------------- 屏2b：玩家中心（计划书 §5） ----------------
/**
 * 手机「我的」= **独立页面**（与 #m-boards / #m-codex / #m-rules / #m-game 同级的 `section.m-screen`），
 * 不再是"点一下就弹底部弹层"。四组的**顺序与组名**写死在 index.html 的 DOM 里
 * （`data-ww-group="profile|games|appearance|data"`，标题逐字取自计划书 §5），
 * 本文件只按顺序把各组内容填进去 —— 这里不做任何排序或搬移，**顺序是结构事实**
 * （守卫见 test/player-center.test.js：组的次序被打乱即判红）。
 * 原有底部弹层仍保留给子流程：档案列表 / 编辑资料 / 裁切头像 / 回收站。
 */
function openPlayerCenter(section) {
  const category = ['appearance', 'data'].includes(section) ? section : null;
  delete $('#m-player').dataset.section;
  if (category) $('#m-player').dataset.section = category;
  I18N.bind($('#m-player .m-head h2'), category === 'appearance' ? 'settings.appearance' : category === 'data' ? 'settings.deviceData' : 'm.playerCenter');
  // 从哪一屏进来，返回就回哪一屏（与 #m-codex 的 codexFrom 同一套做法）
  state.playerFrom = ['m-boards', 'm-setup', 'm-settings', 'm-rules', 'm-game', 'm-codex', 'm-games'].find((id) => !$('#' + id).classList.contains('hidden')) || 'm-boards';
  showScreen('m-player');
  trackOverlay('screen-player', closePlayerCenterDom);
  renderPlayerCenter();
  if (category) { const title = $('#m-player .m-head h2'); title.tabIndex = -1; title.focus({ preventScroll: true }); $('#m-player .m-scroll').scrollTop = 0; }
}

function closePlayerCenterDom() {
  showScreen(state.playerFrom || 'm-boards');
  const section = $('#m-player').dataset.section;
  if (state.playerFrom === 'm-settings' && section) document.querySelector(`[data-mobile-settings="${section}"]`)?.focus({ preventScroll: true });
}

/** 一次性接线（返回键 + ③ 外观与操作那三个控件）；内容渲染见 renderPlayerCenter() */
function wirePlayerCenter() {
  getAudioUI().mount($('#m-pc-audio'));
  $('#m-player-back').addEventListener('click', () => { if (!dismissTop()) showScreen('m-boards'); });
  for (const id of ['#m-pc-pref-font', '#m-pc-pref-layout', '#m-pc-pref-motion']) {
    const n = $(id);
    if (n) n.addEventListener('change', onPcPrefControlChange);
  }
}

/** 四组一起重画：切档或子流程回来后调它，避免"只刷新了一组" */
function renderPlayerCenter() {
  const section = $('#m-player').dataset.section;
  if (section === 'appearance') { applyProfilePrefs(currentProfilePrefs()); return; }
  if (section === 'data') { renderPcData(); return; }
  renderPcProfile();
  renderPcData();
  applyProfilePrefs(currentProfilePrefs()); // ③ 外观与操作：控件是静态 HTML，回显与设置弹窗同源
  renderPcGames(); // ② 异步：自管加载态与切档竞态
}

function refreshVisiblePlayerCenter() {
  const page = $('#m-player');
  if (page && !page.classList.contains('hidden')) renderPlayerCenter();
}

/** 组内小标题（统计概览 / 进行中 / 最近完成） */

/** ① 个人资料：头像、昵称、简介、当前档案（数据全部来自 state.profiles，不造假数据） */
function renderPcProfile() {
  const box = $('#m-pc-profile');
  if (!box) return;
  box.innerHTML = '';
  const usable = state.profiles.filter((x) => !x.archivedAt);
  const p = usable.find((x) => x.id === state.profileId);
  const idRow = el('div', 'pc-id');
  const av = el('span', 'pc-av');
  idRow.appendChild(av);
  renderAvatarInto(av, p); // 与首页档案行/列表同一条渲染路径：自定义图或内置徽记，永不空白
  const who = el('div', 'pc-who');
  who.appendChild(ln('b', 'pc-nick', 'profile.name', () => ({ name: p ? I18N.profileName(p) : I18N.t('profiles.default') })));
  I18N.bind(who, 'profile.name', () => ({ name: p ? I18N.profileName(p) : '' }), 'title');
  who.appendChild(ln('div', 'hint', 'profile.text', () => ({ text: I18N.profileBio(p) })));
  if (p && p.createdAt) who.appendChild(ln('div', 'hint', 'profile.created', { date: String(p.createdAt).slice(0, 10) }));
  idRow.appendChild(who);
  box.appendChild(idRow);
  box.appendChild(renderPcLevelExpCard(p));

  const field = el('label', 'pc-field');
  field.appendChild(ln('span', null, 'profile.currentLabel'));
  const sel = el('select');
  sel.id = 'm-pc-profile-select';
  for (const q of usable) {
    const o = ln('option', null, 'profile.name', () => ({ name: profileLabel(q) }));
    o.value = q.id;
    sel.appendChild(o);
  }
  if (state.profileId) sel.value = state.profileId;
  sel.disabled = !usable.length;
  // 切档走与规则页选择器**同一个** onSelectProfile（写选中键 + 预填昵称 + 偏好跟着档案走），
  // 然后整页重画 —— 旧档案的头像/战绩不被留在页面上（§5.2）。
  sel.addEventListener('change', (e) => onSelectProfile(e.target.value));
  field.appendChild(sel);
  const switcher = el('details', 'ng-profile-manage');
  switcher.append(ln('summary', null, 'profile.switch'), field);
  box.appendChild(switcher);

  const ops = el('div', 'btnrow');
  const edit = lb('btn', p ? 'profile.edit' : 'profile.createTitle', p ? 'edit' : 'create');
  edit.id = 'm-pc-edit';
  edit.addEventListener('click', () => openProfileEdit(p || null));
  ops.appendChild(edit);
  const manage = lb('btn ghost', 'profile.manage', 'players');
  manage.id = 'm-pc-manage';
  manage.addEventListener('click', openProfileManager); // 子流程仍在弹层里（选用/归档/删除/导出）
  ops.appendChild(manage);
  box.appendChild(ops);
}

/** 已结束局的一句话结论（列表与玩家中心共用，避免两处文案各写一套） */
function winnerText(w) {
  return I18N.t(window.WWStatsBucket.resultKey(w));
}

/** 统计概览的一行文案：**唯一真值在 web/shared/stats-bucket.js**（桌面端引用同一份）——
 *  §5.3 的两条硬口径（胜率分母=有效胜负局、分母为零显示「暂无」）不会在两端写歪成两个样子。 */
function pcStatsText(s) {
  return window.WWStatsBucket.formatAggregate(s);
}

/** ② 对局与战绩：统计概览 + 进行中 + 最近完成（全部走真实接口；三段各自加载，互不牵连） */
async function renderPcGames() {
  const box = $('#m-pc-games');
  if (!box) return;
  const pid = state.profileId;
  box.innerHTML = '';
  if (!pid) { box.appendChild(ln('p', 'hint', 'profile.noneSelected')); return; }

  // 三段各自独立加载（与桌面端 fillPcGames 同一套取舍）：/stats 挂了不该把"进行中"也变成空白。
  // 落笔前一律比对发起时的档案 id —— §5.2：切档后迟到的响应不得覆盖新档案的页面。
  // M2-d：再叠一层**代次票据**（request-guard）—— 只比 id 挡不住 A→B→A 绕一圈回来时
  // "旧 A 的响应冒充当前 A"这一类；两条件是"与"，比原来更严，不是放宽。
  const ticket = getRequestGuard().begin(pid);
  const fresh = () => state.profileId === pid && getRequestGuard().isCurrent(ticket);
  const seg = (title) => {
    const wrap = el('div');
    wrap.appendChild(ln('h4', 'pc-sub', title));
    const body = el('div');
    body.appendChild(ln('p', 'hint', 'common.loading'));
    wrap.appendChild(body);
    box.appendChild(wrap);
    return body;
  };
  const fail = (body, label) => (e) => {
    if (!fresh()) return;
    body.innerHTML = '';
    body.appendChild(ln('p', 'hint', 'profile.readFailed', () => ({ label: I18N.t(label), error: I18N.displayText(e.message, 'common.unknownError') })));
  };

  const stats = seg('profile.stats');
  const unBox = seg('profile.unfinished');
  const finBox = seg('profile.finished');

  api('GET', `/api/profiles/${pid}/stats`).then((st) => {
    if (!fresh()) return;
    stats.innerHTML = '';
    I18N.bind(stats, 'profile.text', () => ({ text: pcStatsText(st) }), 'title');
    stats.appendChild(window.WWPresentation.stats(st));
  }).catch(fail(stats, 'profile.stats'));

  api('GET', `/api/profiles/${pid}/games?status=unfinished&limit=5`).then((un) => {
    if (!fresh()) return;
    unBox.innerHTML = '';
    if (!un.rows.length) { unBox.appendChild(ln('p', 'hint', 'profile.noUnfinished')); return; }
    for (const r of un.rows) unBox.appendChild(pcGameRow(r, true));
  }).catch(fail(unBox, 'profile.unfinished'));

  api('GET', `/api/profiles/${pid}/games?status=finished&limit=5`).then((fin) => {
    if (!fresh()) return;
    finBox.innerHTML = '';
    if (!fin.rows.length) { finBox.appendChild(ln('p', 'hint', 'profile.noFinished')); return; }
    for (const r of fin.rows) finBox.appendChild(pcGameRow(r, false));
    if (fin.total > fin.rows.length) {
      finBox.appendChild(ln('p', 'hint', 'profile.recentCount', { total: fin.total, shown: fin.rows.length }));
    }
    const more = lb('btn ghost small', 'profile.allGames', 'list');
    more.id = 'm-pc-all-games';
    more.addEventListener('click', showMyGamesSheet); // 看全的分页列表仍在弹层里（同一份接口）
    finBox.appendChild(more);
  }).catch(fail(finBox, 'profile.finished'));
}

/** ②组的一行对局：进行中给「继续」，已结束给「历史」（day / phase / savedAt 都可能缺，逐项拼） */
function pcGameRow(r, resumable) {
  const row = el('div', 'pc-row' + (resumable ? ' current' : ''));
  const main = el('div', 'pc-main');
  main.appendChild(ln('div', 'pc-name', 'profile.text', () => ({ text: `${r.mock ? '🧪' : '💳'} ${resumable ? r.id : winnerText(r)}` })));
  main.appendChild(ln('div', 'hint', 'profile.text', () => {
    const parts = [I18N.t('profile.day', { day: r.day || 0 })];
    if (r.phase) parts.push(I18N.lookup('phase.' + r.phase, I18N.getLocale()) || I18N.displayText(r.phase));
    if (resumable) parts.push(I18N.t('profile.unfinished'));
    else if (r.savedAt || r.date) parts.push(new Date(r.savedAt || r.date).toLocaleString(I18N.getLocale()));
    return { text: parts.join(' · ') };
  }));
  row.appendChild(main);
  const btn = lb(resumable ? 'btn small' : 'btn ghost small', resumable ? 'profile.continue' : 'profile.history');
  btn.id = `m-pc-${resumable ? 'resume' : 'history'}-${r.id}`;
  btn.addEventListener('click', () => { if (resumable) resumeFromRow(r, btn); else openPcHistory(r.id); });
  row.appendChild(btn);
  return row;
}

/**
 * 已结束对局的只读历史（子流程弹层）：GET /api/profiles/:id/games/:gameId/history（M2-b 落地）。
 * 正文一律 textContent —— 事件文案是引擎/模型产出，绝不进 innerHTML。
 */
async function openPcHistory(gameId) {
  const pid = state.profileId;
  if (!pid) { flash(I18N.t('profile.pickFirst'), ''); return; }
  let active = true, historyReader;
  const body = el('div');
  window.WWPublicHistoryUI.mountMatchId({ host: body, gameId, isAlive: () => active }, { el, ln, lb, I18N });
  body.appendChild(ln('p', 'hint', 'history.readOnly'));
  const usageLine = el('p', 'hint pc-history-usage');
  usageLine.hidden = true;
  body.appendChild(usageLine);
  const showUsage = (u) => {
    if (!active || !u || !u.calls) return;
    usageLine.textContent = I18N.t('review.usageSummary', { calls: u.calls, input: u.promptTokens, cached: u.cachedTokens, output: u.completionTokens });
    usageLine.hidden = false;
  };
  const controlsBox = el('div'); body.appendChild(controlsBox);
  const listBox = el('div', 'pc-hist');
  listBox.id = 'm-pc-history-list'; // R04：验收定位点
  I18N.bind(listBox, 'common.loading');
  // R04：分页按钮放在列表**之下、独立一个盒子**里 —— 失败时列表内容不动（已读内容保留）
  const moreBox = el('div');
  moreBox.id = 'm-pc-history-more-box';
  body.append(listBox, moreBox);
  const foot = el('div', 'btnrow');
  const close = lb('btn ghost', 'common.close');
  close.addEventListener('click', () => {
    if (state.reviewDisplayDirty?.() && !confirm(I18N.t('review.displayLeave'))) return;
    closeSheet();
  });
  foot.appendChild(close);
  openSheet(I18N.t('history.heading'), body, foot, { icon: 'timeline', titleKey: 'history.heading',
    vetoClose: () => !!state.reviewDisplayDirty?.() && !confirm(I18N.t('review.displayLeave')),
    onTeardown: () => { active = false; historyReader?.dispose(); } });
  const env = { state, getRequestGuard, I18N, el, ln, lb, api, confirm, onUsage: showUsage };
  historyReader = await window.WWPublicHistoryUI.reader({ pid, gameId, controlsBox, listBox, moreBox, moreId: 'm-pc-history-more',
    isAlive: () => active && listBox.isConnected, openEditor: options => openHistoryTranslationM(options) },
  { ...env, pager: options => historyPager(options, env) });
  if (!active) historyReader.dispose();
}

/** ④ 数据管理：导出、导入、归档、回收站和待清理恢复记录（全部接现有接口与现有弹层） */
function renderPcData() {
  const box = $('#m-pc-data');
  if (!box) return;
  box.innerHTML = '';
  const usable = state.profiles.filter((x) => !x.archivedAt);
  const p = usable.find((x) => x.id === state.profileId);

  const ops = el('div', 'btnrow');
  const exp = lb('btn ghost', 'profile.exportCurrent');
  exp.id = 'm-pc-export';
  exp.disabled = !p;
  I18N.bind(exp, p ? 'profile.exportHint' : 'profile.pickFirst', () => ({ name: I18N.profileName(p) }), 'title');
  exp.addEventListener('click', () => { if (p) exportProfile(`/api/profiles/${p.id}/export`); });
  ops.appendChild(exp);
  const imp = lb('btn ghost', 'profile.importPackage', 'import');
  imp.id = 'm-pc-import';
  imp.addEventListener('click', openProfileImport);
  ops.appendChild(imp);
  box.appendChild(ops);

  const ops2 = el('div', 'btnrow');
  const arch = lb('btn ghost', 'profile.archiveCurrent');
  arch.id = 'm-pc-archive';
  arch.disabled = !p;
  arch.addEventListener('click', () => {
    if (p) return getProfileDataUIM().mutate(p, 'archive', arch, () => {
      renderPlayerCenter(); flash(I18N.t('profile.archiveDone'));
    });
  });
  ops2.appendChild(arch);
  const trash = lb('btn ghost', 'trash.title', 'trash');
  trash.id = 'm-pc-trash';
  trash.addEventListener('click', openProfileTrash);
  ops2.appendChild(trash);
  box.appendChild(ops2);

  box.appendChild(ln('p', 'hint', 'profile.dataHint'));
  box.appendChild(ln('p', 'hint', 'profile.recoveryHint'));
  box.appendChild(recoveryBlock()); // 与「设置」弹窗共用同一份实现，两处不漂移
}

/**
 * 「待清理恢复记录」块（AC-08）：计数 + 重试清理。
 * 手机端**两处**要它（设置弹窗、玩家中心④数据管理），所以收成一份实现 ——
 * 各写一遍必然漂移（一边显示条数、另一边永远停在"检查中…"）。
 * 失败不静默：文案直接写清原因（不可用时把重试键收起来）。
 */
function recoveryBlock() { return getProfileDataUIM().recoveryBlock(); }

/** 细节弹层：内容与桌面版右侧栏同源（Codex.detailHtml），只是换个容器。
 *  两个坑：① openModal 只把**无类名容器**的孩子提升到 .modal 下，给它一个 .modal 类会变成
 *  ".modal 套 .modal"，内层是 position:fixed，外层高度塌成 0（实测只剩一条 4px 的线）；
 *  ② 正文必须包一层 .mbody，否则 82vh 的 flex 约束传不进去，长内容滚不动。 */
function showCodexDetail(rid) {
  const body = el('div', 'mbody cdx-sheet');
  body.style.overflowAnchor = 'none';
  const head = el('div', 'mhead'); const title = el('h2'); head.appendChild(title);
  const wrap = el('div'); wrap.append(head, body);
  const close = lb('btn ghost', 'common.close');
  close.addEventListener('click', closeModalTop);
  wrap.appendChild(close);
  function paint() {
    const top = body.getBoundingClientRect().top;
    const anchor = [...body.querySelectorAll('[data-reference]')].find(node => node.getBoundingClientRect().bottom > top);
    const key = anchor?.dataset.reference, offset = anchor ? anchor.getBoundingClientRect().top - top : 0;
    const scroll = body.scrollTop, focus = document.activeElement?.closest('.cdx-card-inspect-trigger') ? '.cdx-card-inspect-trigger' : '.cdx-act-inspect';
    const heldFocus = body.contains(document.activeElement);
    title.textContent = window.WWContentLocale.roleName(rid, state.meta.roles[rid], I18N.getLocale());
    body.innerHTML = window.Codex.detailHtml(rid);
    window.Codex.mountDetail(body, rid);
    body.scrollTop = scroll;
    const next = key && body.querySelector(`[data-reference="${key}"]`);
    if (next && scroll > 0) body.scrollTop += next.getBoundingClientRect().top - body.getBoundingClientRect().top - offset;
    if (heldFocus) body.querySelector(focus)?.focus({ preventScroll: true });
  }
  body.addEventListener('click', event => {
    if (event.target.closest('.cdx-act-inspect') || event.target.closest('.cdx-card-inspect-trigger') || event.target.closest('.cdx-big')) openInspect(rid);
    if (event.target.closest('.cdx-act-rule')) openRulebook({ returnRole: rid, onReturn: paint });
  });
  const languageChanged = () => { if (body.isConnected) paint(); };
  paint();
  openModal(wrap, { onTeardown: () => document.removeEventListener('ww:languagechange', languageChanged) });
  document.addEventListener('ww:languagechange', languageChanged);
}

// ---------------- 屏3：规则确认 ----------------
/**
 * 底部主入口（#m-tabbar）的「屏 → 页签」对应表：**只有这四个主入口页显示底栏**。
 * m-rules（向导第 2 步，专注模式）与 m-game（局内有自己的顶栏 + 局内页签）不在表里 ⇒ 底栏隐藏，
 * 两套导航条不同屏叠加（FIN-04 §8.1 / FIN-06）。
 * ⚠ 底栏现在是**所有屏的兄弟节点**（#m-app 的直接子元素，见 index.html），不在任何一个屏内部 ——
 * 它的显隐必须由 syncTabbar() 显式开关，不能靠父节点连坐。
 */
const TAB_OF_SCREEN = { 'm-boards': 'm-tab-start', 'm-games': 'm-tab-game', 'm-codex': 'm-tab-codex', 'm-player': 'm-tab-me' };
const TAB_BTN_IDS = ['m-tab-start', 'm-tab-game', 'm-tab-codex', 'm-tab-me'];

/** 切屏时同步底栏：显隐 + 选中态（唯一入口，见 showScreen） */
function syncTabbar(id) {
  const bar = $('#m-tabbar');
  if (!bar) return;
  const active = id === 'm-player' && $('#m-player').dataset.section ? null : TAB_OF_SCREEN[id] || null;
  bar.classList.toggle('hidden', !active);
  for (const bid of TAB_BTN_IDS) {
    const b = $('#' + bid);
    if (b) {
      b.classList.toggle('active', bid === active);
      if (bid === active) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    }
  }
}

function showScreen(id) {
  if (id !== 'm-game') window.WWConnectionState.stopLiveClock(state);
  if (id !== 'm-game') audioUI?.leave();
  const changed = $('#' + id).classList.contains('hidden');
  if (changed) state.pageEpoch = (state.pageEpoch || 0) + 1;
  // 'm-player'（屏2b 玩家中心）与 'm-games'（屏2c 我的对局）也在这个清单里：切换即整屏显隐，
  // 与 #m-codex 同一套做法（这是**唯一**的屏清单，任何新屏都要加进来）
  ['m-boards', 'm-setup', 'm-settings', 'm-codex', 'm-player', 'm-games', 'm-rules', 'm-cast', 'm-game'].forEach((s) => $('#' + s).classList.toggle('hidden', s !== id));
  if (id === 'm-game' && state.view) updateLive(state.view);
  syncTabbar(id);
  if (changed) window.WWPresentation.enter($('#' + id));
}

// Read-only guest reference: keep the setup DOM, owner, seat, scroll and wizard in this app.
// The child may only report readiness/detail state or request closing; it never receives a profile or token.
function openMobileCast(trigger) {
  const href = window.AICast.referenceUrl(trigger.href, location.origin, { locale: I18N.getLocale(),
    font: document.documentElement.dataset.prefFont, motion: document.documentElement.dataset.prefMotion });
  if (!href) return;
  if (state.castReference) closeMobileCastDom();
  const from = ['m-rules', 'm-setup', 'm-boards'].find(id => !$('#' + id).classList.contains('hidden')) || 'm-boards';
  if (from !== 'm-boards') saveMobileSetupDraft();
  const frame = $('#m-cast-frame');
  const token = window.crypto.randomUUID ? window.crypto.randomUUID()
    : [...window.crypto.getRandomValues(new Uint8Array(16))].map(n => n.toString(16).padStart(2, '0')).join('');
  const url = new URL(href, location.origin); url.searchParams.set('panel', token);
  const context = { from, trigger, profileId: state.profileId, ticket: getRequestGuard().begin(state.profileId), token, detailOpen: false, closed: false };
  state.castReference = context;
  $('#m-cast-status').hidden = false; $('#m-cast-retry').hidden = true; frame.hidden = true;
  I18N.bind($('#m-cast-loading'), 'common.loading');
  const current = () => !context.closed && state.castReference === context;
  const message = event => {
    if (!current() || event.origin !== location.origin || event.source !== frame.contentWindow || event.data?.token !== token) return;
    if (event.data.type === 'ww-cast-ready') {
      clearTimeout(context.timer); $('#m-cast-status').hidden = true; frame.hidden = false; frame.focus({ preventScroll: true });
    } else if (event.data.type === 'ww-cast-detail') context.detailOpen = event.data.open === true;
    else if (event.data.type === 'ww-cast-close') dismissTop();
  };
  context.message = message; window.addEventListener('message', message);
  context.timer = setTimeout(() => {
    if (!current()) return;
    I18N.bind($('#m-cast-loading'), 'cast.loadFailed'); $('#m-cast-retry').hidden = false;
  }, 8000);
  showScreen('m-cast');
  trackOverlay('screen-cast', closeMobileCastDom, { veto: () => {
    if (!current() || !context.detailOpen) return false;
    frame.contentWindow.postMessage({ type: 'ww-cast-dismiss-detail', token }, location.origin); return true;
  } });
  frame.src = url.pathname + url.search;
}
function closeMobileCastDom() {
  const context = state.castReference;
  if (!context) return;
  context.closed = true; clearTimeout(context.timer); window.removeEventListener('message', context.message);
  state.castReference = null;
  const frame = $('#m-cast-frame'); frame.hidden = true; frame.src = 'about:blank';
  const changed = context.profileId !== state.profileId || !getRequestGuard().isCurrent(context.ticket);
  if (changed) {
    for (let i = backStack.length - 1; i >= 0; i--) if (['screen-setup', 'setup-board', 'screen-rules'].includes(backStack[i].kind)) backStack.splice(i, 1);
    writeMobileHistory(backStack.length, true);
  }
  showScreen(changed ? 'm-boards' : context.from);
  if (changed) flash(I18N.t('cast.playerChanged'));
  else if (context.trigger.isConnected) context.trigger.focus({ preventScroll: true });
}

let mobileSetupWizard = null;
let mobileSetupNameDraft = null;
function syncMobileSetupName() {
  if (!mobileSetupNameDraft) return;
  const view = mobileSetupNameDraft.view('nickname'); const input = $('#m-my-name');
  if (input.value !== view.value) input.value = view.value;
  input.readOnly = view.locked;
  $('#m-name-language-hint').hidden = !view.locked;
}
function mobileSetupSourceName() {
  return mobileSetupNameDraft ? mobileSetupNameDraft.snapshot().nickname : $('#m-my-name').value.trim();
}
function mobileWizardOf() {
  if (!mobileSetupWizard || mobileSetupWizard.profileId !== state.profileId) {
    const owner = state.profiles.find(p => p.id === state.profileId);
    mobileSetupWizard = window.WWSetupWizard.createWizard({ storage: localStorage, profileId: state.profileId, ownerNickname: owner?.nickname, locale: I18N.getLocale() });
  }
  return mobileSetupWizard;
}
function mobileAiSeats() {
  const total = Object.values(state.boardCounts).reduce((sum, count) => sum + count, 0);
  const human = Number($('#m-my-seat').value || 0);
  return Array.from({ length: total }, (_, i) => i + 1).filter(seat => seat !== human);
}
function mobileAiRoster() {
  const wizard = mobileWizardOf();
  if (!state.setupAiRoster || state.setupAiRosterProfileId !== wizard.profileId) {
    state.setupAiRoster = window.AICast.createSetupRoster(state.meta, wizard.data.aiRoster || wizard.data.players);
    state.setupAiRosterProfileId = wizard.profileId;
  }
  return state.setupAiRoster;
}
function mobileAiLocked() { return mobileWizardOf().submissionPhase !== 'editing' || $('#m-start').disabled; }
function mobileAiSummary() {
  const seats = mobileAiSeats(), roster = mobileAiRoster();
  const custom = seats.filter(seat => roster.hasCustomNames([seat]) || !!roster.snapshot().find(row => row.seat === seat)?.personality).length;
  return { n: seats.length, custom };
}
function renderMobileAiSummary() {
  I18N.bind($('#m-roster-count'), 'roster.summary', mobileAiSummary);
  I18N.bind($('#m-roster-seat-hint'), $('#m-my-seat').value === 'random' ? 'roster.randomSeat' : 'roster.fixedSeat');
  $('#m-roster-open').disabled = mobileAiLocked();
}
let mobileSetupRosterUI = null;
function getMobileSetupRosterUI() {
  if (!mobileSetupRosterUI) mobileSetupRosterUI = window.WWSetupRosterUI.create({ I18N, document, el, ln, lb, Cast: window.AICast,
    wizard: mobileWizardOf, roster: mobileAiRoster, seats: mobileAiSeats, locked: mobileAiLocked, meta: () => state.meta,
    guard: getRequestGuard, profileId: () => state.profileId, persist: saveMobileSetupDraft,
    replace: roster => { state.setupAiRoster = roster; }, confirm: message => confirm(message), flash, openSheet, dismiss: sheetDismiss,
    scrollTop: () => $('#m-sheet .m-sheet-body')?.scrollTop,
    restoreScroll: top => { const body = $('#m-sheet .m-sheet-body'); if (body) body.scrollTop = top; },
    registerDirty: (fn, previous) => { if (fn || state.setupAiDirty === previous) state.setupAiDirty = fn; } });
  return mobileSetupRosterUI;
}
function saveMobileSetupDraft() {
  if (!mobileSetupWizard || mobileSetupWizard.profileId !== state.profileId) return;
  const counts = state.boardCounts;
  const roster = mobileAiRoster();
  if (mobileSetupWizard.submissionPhase === 'editing') roster.ensure(mobileAiSeats());
  mobileSetupWizard.set({ boardId: state.boardId,
    contentLocale: $('#m-content-locale').value || mobileSetupWizard.snapshot().contentLocale,
    board: { boardId: state.boardId, boardName: state.meta.boards[state.boardId]?.name || '自定义', roles: counts },
    rules: state.rules, playerCount: Object.values(counts).reduce((a, b) => a + b, 0),
    mySeat: $('#m-my-seat').value || 'random', seatStrategy: $('#m-my-seat').value === 'random' ? 'random' : 'fixed',
    nickname: mobileSetupSourceName().trim(), participation: 'play', aiRoster: roster.snapshot() });
  renderMobileAiSummary();
  if (mobileSetupWizard.draftPersisted === false) I18N.bind($('#m-hint'), 'setup.draftUnavailable');
}
function restoreMobileSetupDraft() {
  const w = mobileWizardOf(); const draft = w.data;
  I18N.clear($('#m-hint'));
  state.mock = w.modeOf() === 'mock';
  $('#m-content-locale').value = w.snapshot().contentLocale;
  const restored = window.WWSetupWizard.restoreBoardRules(draft, state.meta);
  state.boardId = restored.boardId; state.boardCounts = restored.boardCounts; state.rules = restored.rules;
  state.setupAiRoster = window.AICast.createSetupRoster(state.meta, draft.aiRoster || draft.players);
  state.setupAiRosterProfileId = w.profileId;
  // Never carry the previous profile's name or seat into a fresh profile's draft.
  const owner = state.profiles.find(p => p.id === w.profileId);
  mobileSetupNameDraft = I18N.createProfileTextDraft(owner, { nickname: typeof draft.nickname === 'string' ? draft.nickname : owner?.nickname || '' });
  syncMobileSetupName();
  $('#m-my-name').dataset.touched = typeof draft.nickname === 'string' ? '1' : '';
  $('#m-my-seat').value = 'random';
  renderBoardGrid(); prepareBoardRules();
  $('#m-my-seat').value = [...$('#m-my-seat').options].some(o => o.value === String(draft.mySeat)) ? String(draft.mySeat) : 'random';
  syncMockBtn(); saveMobileSetupDraft();
  if (restored.repaired) I18N.bind($('#m-hint'), 'setup.draftRepaired');
}
function beginMobileSetup() {
  if (!state.profileId) { flash(I18N.t('profiles.loadingFailed')); return; }
  if (mobileSetupWizard?.submissionPhase === 'created') mobileSetupWizard = null;
  restoreMobileSetupDraft();
  const w = mobileWizardOf(); const resumeStep = Math.min(w.step, 3);
  showScreen('m-setup'); setMobileSetupStage('mode');
  trackOverlay('screen-setup', () => { saveMobileSetupDraft(); showScreen('m-boards'); $('#m-play-new').focus({ preventScroll: true }); });
  if (resumeStep >= 2) {
    setMobileSetupStage('board');
    trackOverlay('setup-board', () => setMobileSetupStage('mode'));
  }
  if (resumeStep >= 3) gotoRules();
  if (w.submissionPhase === 'unknown') void showMobileCreateRecovery(w);
  else if (w.restored && $('#m-hint').getAttribute('data-i18n') !== 'setup.draftRepaired') I18N.bind($('#m-hint'), 'setup.draftRestored');
  void refreshMobileModelStatus();
}
async function refreshMobileModelStatus() {
  const w = mobileSetupWizard;
  const ticket = getRequestGuard().begin(state.profileId);
  if (!w) return;
  if (w.modeOf() === 'mock') { I18N.bind($('#m-mode-status'), 'wizard.mockHint'); return; }
  try {
    const cfg = await api('GET', '/api/config');
    if (w !== mobileSetupWizard || w.modeOf() !== 'real' || !getRequestGuard().isCurrent(ticket)) return;
    I18N.bind($('#m-mode-status'), !cfg.hasKey || !cfg.model || !cfg.baseUrl ? 'wizard.keyMissing'
      : cfg.keyBindingValid === false ? 'setup.bindingInvalid' : cfg.connectionStatus?.status === 'verified' ? 'setup.modelVerified'
        : cfg.connectionStatus?.status === 'failed' ? 'setup.modelTestFailed' : 'setup.modelSaved', { model: I18N.displayText(cfg.model) });
  } catch (e) {
    if (w === mobileSetupWizard && getRequestGuard().isCurrent(ticket)) I18N.bind($('#m-mode-status'), 'setup.configReadFailed', { error: I18N.displayText(e.message) });
  }
}

function gotoRules() {
  saveMobileSetupDraft(); mobileWizardOf().goTo(3);
  showScreen('m-rules');
  trackOverlay('screen-rules', () => { showScreen('m-setup'); setMobileSetupStage('board'); });
  I18N.bind($('#m-rules-title'), 'setup.participation');
  renderSeatSelect();
}

function setMobileSetupStage(stage) {
  mobileWizardOf().goTo(stage === 'mode' ? 1 : 2);
  $('#m-setup').dataset.stage = stage;
  I18N.bind($('#m-setup-title'), stage === 'mode' ? 'setup.mode' : 'setup.board');
  $('#m-setup-step').textContent = stage === 'mode' ? '1 / 4' : '2 / 4';
  $('#m-setup .m-scroll').scrollTop = 0;
  window.WWPresentation.enter($('#m-setup .m-scroll'), true);
}

function wireMobileSetup() {
  $('#m-content-locale').addEventListener('change', saveMobileSetupDraft);
  $('#m-mode-settings').addEventListener('click', () => { saveMobileSetupDraft(); openMobileSettings({ category: 'model' }); });
  $('#m-repair-settings').addEventListener('click', () => { saveMobileSetupDraft(); openMobileSettings({ category: 'model' }); });
  $('#m-setup-back').addEventListener('click', () => { if (!dismissTop()) showScreen('m-boards'); });
  $('#m-mode-next').addEventListener('click', async () => {
    const btn = $('#m-mode-next'); btn.disabled = true;
    const w = mobileWizardOf();
    try {
      if (!state.mock) {
        const cfg = await api('GET', '/api/config');
        if (w !== mobileSetupWizard) return;
        if (!cfg.hasKey || !cfg.model || !cfg.baseUrl || cfg.keyBindingValid === false) {
          I18N.bind($('#m-mode-status'), cfg.keyBindingValid === false && cfg.hasKey ? 'setup.bindingInvalid' : 'wizard.keyMissing'); return;
        }
      }
      I18N.clear($('#m-mode-status')); $('#m-mode-status').textContent = '';
      saveMobileSetupDraft();
      setMobileSetupStage('board');
      trackOverlay('setup-board', () => setMobileSetupStage('mode'));
    } catch (e) { I18N.bind($('#m-mode-status'), 'setup.configReadFailed', { error: I18N.displayText(e.message) }); }
    finally { btn.disabled = false; }
  });
}

function prepareBoardRules() {
  // 摘要
  const counts = state.boardCounts;
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  $('#m-board-summary').replaceChildren(ln('b', null, 'setup.composition', { n: total }),
    ln('p', null, 'profile.text', () => ({ text: window.WWContentLocale.composition(counts, state.meta.roles, I18N.getLocale()) })),
    ln('p', 'hint', 'setup.humanMode'));
  // 自定义编辑器
  const ce = $('#m-custom-editor');
  if (state.boardId === 'custom') {
    ce.classList.remove('hidden');
    ce.innerHTML = '';
    for (const [rid, meta] of Object.entries(state.meta.roles)) {
      const row = el('div', 'm-custom-row');
      row.appendChild(ln('span', null, 'profile.text', () => ({ text: `${meta.emoji} ${window.WWContentLocale.roleName(rid, meta, I18N.getLocale())}` })));
      const cnt = el('span', 'cnt');
      const num = el('b', null, String(state.boardCounts[rid] || 0));
      const minus = el('button', null, '−'); const plus = el('button', null, '+');
      I18N.bind(minus, 'setup.decreaseRole', () => ({ role: window.WWContentLocale.roleName(rid, meta, I18N.getLocale()) }), 'aria-label');
      I18N.bind(plus, 'setup.increaseRole', () => ({ role: window.WWContentLocale.roleName(rid, meta, I18N.getLocale()) }), 'aria-label');
      const redraw = () => {
        num.textContent = state.boardCounts[rid]; renderSeatSelect(); saveMobileSetupDraft();
        const total = Object.values(state.boardCounts).reduce((a, b) => a + b, 0);
        I18N.bind($('#m-board-summary').querySelector('b'), 'setup.composition', { n: total });
      };
      minus.addEventListener('click', () => { state.boardCounts[rid] = Math.max(0, (state.boardCounts[rid] || 0) - 1); redraw(); });
      plus.addEventListener('click', () => { state.boardCounts[rid] = Math.min(20, (state.boardCounts[rid] || 0) + 1); redraw(); });
      cnt.append(minus, num, plus);
      row.appendChild(cnt);
      ce.appendChild(row);
    }
  } else { ce.classList.add('hidden'); }
  renderRulesList();
  renderSeatSelect();
}

function renderRulesList() {
  const box = $('#m-rules-list');
  box.innerHTML = '';
  for (const m of state.meta.ruleMeta) {
    const copy = () => window.WWContentLocale.rule(m, I18N.getLocale());
    const item = el('div', 'rule-item');
    const label = el('span', 'rlabel');
    label.append(ln('b', null, 'profile.text', () => ({ text: copy().label })), el('br'),
      ln('span', 'hint', 'profile.text', () => ({ text: copy().desc || '' })));
    item.appendChild(label);
    if (m.type === 'bool') {
      const cb = el('input'); cb.type = 'checkbox';
      I18N.bind(cb, 'profile.text', () => ({ text: copy().label }), 'aria-label');
      cb.checked = getPath(state.rules, m.path || m.key);
      cb.addEventListener('change', () => { setPath(state.rules, m.path || m.key, cb.checked); saveMobileSetupDraft(); });
      const touch = el('label', 'rule-toggle'); touch.appendChild(cb); item.appendChild(touch);
    } else if (m.type === 'enum') {
      const sel = el('select');
      I18N.bind(sel, 'profile.text', () => ({ text: copy().label }), 'aria-label');
      for (const [i, o] of m.options.entries()) sel.appendChild(ln('option', null, 'profile.text', () => ({ text: copy().options[i].label }))).value = o.value;
      sel.value = String(getPath(state.rules, m.key));
      sel.addEventListener('change', () => {
        // JSON metadata cannot carry parse functions; recover the option's original type.
        const option = m.options.find(o => String(o.value) === sel.value);
        const value = option ? option.value : sel.value;
        setPath(state.rules, m.key, typeof getPath(state.meta.defaultRules, m.key) === 'number' ? Number(value) : value);
        saveMobileSetupDraft();
      });
      item.appendChild(sel);
    } else if (m.type === 'nightOrder') {
      item.appendChild(ln('div', 'rule-night-sequence', 'profile.text', () => ({ text: state.rules.nightOrder
        .map(id => window.WWContentLocale.roleName(id, state.meta.roles[id], I18N.getLocale())).join(' → ') })));
    }
    box.appendChild(item);
  }
}

/** 我的座位：默认"🎲 随机"（老坐 1 号很难受），也可指定某一号；选择记在 localStorage 里 */
function renderSeatSelect() {
  const sel = $('#m-my-seat');
  const total = Object.values(state.boardCounts).reduce((a, b) => a + b, 0);
  const cur = String(sel.value || savedSeatChoice());
  I18N.bind(sel, 'setup.seatRandomHelp', null, 'title');
  sel.innerHTML = '';
  sel.appendChild(ln('option', null, 'profile.text', () => ({ text: `🎲 ${I18N.t('setup.seatRandom')}` }))).value = 'random';
  for (let i = 1; i <= total; i++) sel.appendChild(ln('option', null, 'setup.seatOption', { n: i })).value = i;
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : 'random';
}

function savedSeatChoice() {
  return window.WWGameDraft.readSeat(localStorage, 'ww_seat'); // 与桌面版共用同一个键
}

// ---------------- 底部弹层（手机习惯的交互容器） ----------------
// 中部 modal（#m-modal）适合短内容；档案管理（PROF-01）与私人标注编辑（NOTE-04）
// 用贴底弹层：拇指够得着按钮、输入框离软键盘近，长表单也不挤在屏幕中央。
// 结构约束：max-height: min(85dvh, 100%)，正文（.m-sheet-body）内部滚动，
// 保存/取消固定在 .m-sheet-foot —— 键盘弹出时按钮也不被顶走。
let sheetViewportCleanup = null, sheetReturnFocus = null;
function openSheet(title, bodyEl, footEl, opts) {
  const o = opts || {};
  const root = $('#m-sheet');
  if (!root) return null;
  const wasOpen = !!root.firstChild; // 弹层内换页（档案列表↔编辑）：同一层换内容，返回深度不加深
  if (!wasOpen) sheetReturnFocus = document.activeElement;
  if (sheetViewportCleanup) sheetViewportCleanup(); // 换页前先摘掉上一层的视口监听（避免叠加）
  runSheetTeardown(); // 换页同理：上一页的一次性清理必须先跑（例如裁切页的位图）
  forgetOverlayDirty(); // M2-d §5.2：换页/重开 = 上一页的表单已经不在 DOM 上，它的 dirty() 一并失效
  root.innerHTML = '';
  const mask = el('div', 'm-sheet-mask');
  const sheet = el('div', 'm-sheet');
  const head = el('div', 'm-sheet-head');
  const t = el('h3');
  t.id = 'm-sheet-title'; t.tabIndex = -1;
  sheet.setAttribute('role', 'dialog'); sheet.setAttribute('aria-modal', 'true'); sheet.setAttribute('aria-labelledby', t.id);
  // 标题可能拼座位昵称：文字一律走 createTextNode，不进 innerHTML（安全线不变）。
  // 徽记是**本次改造新增**的那一半：`o.icon` 只是 icons.js 白名单里的一个 id，
  // 认不出来的 id 会被 normalizeId 拒掉（返回空串），所以它同样不是用户输入。
  if (o.icon) t.insertAdjacentHTML('afterbegin', window.WWIcons.iconMarkup(o.icon));
  t.appendChild(document.createTextNode(window.WWIcons.plainLabel(title || '')));
  if (o.titleKey) {
    if (o.icon) t.setAttribute('data-ww-icon', o.icon);
    I18N.bind(t, o.titleKey, o.titleVars);
  }
  head.appendChild(t);
  const close = el('button', 'btn ghost small', ico('close'));
  close.setAttribute('data-ww-icon', 'close');
  I18N.bind(close, 'common.close', null, 'aria-label');
  close.addEventListener('click', sheetDismiss);
  head.appendChild(close);
  const body = el('div', 'm-sheet-body');
  if (bodyEl) body.appendChild(bodyEl);
  sheet.append(head, body);
  if (footEl) { const foot = el('div', 'm-sheet-foot'); foot.appendChild(footEl); sheet.appendChild(foot); }
  mask.appendChild(sheet);
  mask.addEventListener('click', (e) => { if (e.target === mask) sheetDismiss(); });
  root.appendChild(mask);
  // 返回栈：底部弹层也占一层；vetoClose（有未保存修改）时返回键先确认，不静默丢草稿
  trackOverlay('sheet', closeSheetDom, { swapIfOpen: wasOpen, veto: o.vetoClose || null });
  sheet.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return;
    const items = [...sheet.querySelectorAll('button, input, textarea, select, a[href], [tabindex]')]
      .filter(node => !node.disabled && node.tabIndex >= 0 && node.getClientRects().length && !node.closest('[hidden]'));
    const first = items[0], last = items[items.length - 1], current = document.activeElement;
    if (!first) { event.preventDefault(); t.focus(); return; }
    if (event.shiftKey && (current === first || !items.includes(current))) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (current === last || !items.includes(current))) { event.preventDefault(); first.focus(); }
  });
  t.focus({ preventScroll: true });
  // 软键盘遮挡补偿（简单实现）：输入框聚焦或视口被键盘压矮时，把焦点元素滚进可视区
  let revealTimer = null;
  const revealFocused = () => {
    if (revealTimer !== null) clearTimeout(revealTimer); revealTimer = null;
    const ae = document.activeElement;
    if (!ae || root.inert || !sheet.contains(ae) || !ae.matches?.('input, textarea, select, [contenteditable="true"]') || !ae.scrollIntoView) return;
    revealTimer = setTimeout(() => {
      revealTimer = null;
      if (root.contains(sheet) && !root.inert && ae.isConnected && document.activeElement === ae) ae.scrollIntoView({ block: 'nearest' });
    }, 220);
  };
  sheet.addEventListener('focusin', revealFocused);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', revealFocused);
  sheetViewportCleanup = () => {
    if (revealTimer !== null) clearTimeout(revealTimer); revealTimer = null;
    sheet.removeEventListener?.('focusin', revealFocused);
    if (window.visualViewport) window.visualViewport.removeEventListener('resize', revealFocused);
    sheetViewportCleanup = null;
  };
  sheetTeardown = o.onTeardown || null; // 本页的清理钩子（换页与关层都会跑到）
  return sheet;
}

// ---------------- 玩家档案（PROF-01，与桌面端同一套 API） ----------------
// 本机多档案：战绩/笔记/经验池按档案隔离；API 配置是安装级的，切换档案不动它。
// 唯一身份是 UUID，昵称允许重名；归档替代删除，删除只对已归档档案开放（服务端二次校验）。
//
// M1 §4.1 头像的唯一真值在 web/shared/ 的两个共享模块（桌面端 app.js 引用同一份，所以"两端一致"
// 是结构事实而不是"两处碰巧写得一样"——改造前那份九宫格 emoji 表就是这样长成两份的）：
//   · avatar-badge.js —— 八个内置头像的统一线稿徽记（一份 <symbol> 定义 + <use> 引用）与显示回落；
//   · avatar-image.js —— 选图预检 / 居中覆盖裁切 / 只编码一次 / 2MiB 守卫 / §4.3 三接口的请求形状。
// 这里只保留"画在哪块 DOM、由谁触发"。
// ⚠ 纪律：只改**头像**那一行。聊天内容、玩家昵称、战绩/日志文案里的正常 emoji 一个都不动
//    （头像之外没有第二条 emoji 清理路径，也不加任何全局 emoji 正则）。

/** 表单内联错误行（沿用档案表单原有配色，不再多写一处色值） */
function formErrorLine() {
  const p = el('p', 'hint');
  p.style.color = '#ff8080';
  return p;
}

/** 头像三接口（§4.3）发的是**原始 PNG 字节**：api() 只发 JSON，所以另走一次 fetch。
 *  错误口径与 api() 对齐：401 弹局域网配对门。 */
const rawFetch = (url, init) => fetch(url, init);
async function avatarRequest(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e && e.status === 401) showPairingGate();
    throw e;
  }
}

/** 头像显示位的唯一入口：内置徽记 / 自定义图 / 加载失败回落，全部由共享模块决定 */
function renderAvatarInto(node, profile) {
  if (!node) return;
  window.WWAvatarBadge.renderInto(node, profile || null);
}

async function loadProfiles() {
  // M1：拉列表 + 选中 id 落地收在共享模块（两端原本逐字相同），这里只接上本端的界面刷新
  return window.WWProfileState.loadProfiles({
    api, state, storage: localStorage, guard: getRequestGuard(), preserveOnFailure: true,
    onLoaded: () => {
      void getProfileLocaleController().activate(state.profiles.find(p => p.id === state.profileId));
      renderProfileStrip();
      applyProfilePrefs(currentProfilePrefs()); // 档案级偏好跟随当前档案（FIN-07 行4）
      // M2-d §5.2：档案落地后推进请求代次（档案真的变了才换，同档案的并发请求不受影响）
      getRequestGuard().setCurrent(state.profileId);
      refreshVisiblePlayerCenter();
    },
    onFailed: (msg) => renderProfileStrip(I18N.t('profile.readFailed', { label: I18N.t('profile.listTitle'), error: I18N.displayText(msg, 'common.unknownError') })),
  });
}

/** 当前档案的偏好（无档案时回落默认值） */
function currentProfilePrefs() {
  return window.WWProfileState.prefsOf(state.profiles, state.profileId);
}

/**
 * 偏好控件（同一套语义在手机端有**两组**控件：设置弹窗 #m-pref-*、玩家中心 #m-pc-pref-*）。
 * 回显必须两组都写 —— 只写一组就会出现"两个开关各说各话"（玩家中心显示旧值）。
 * 为什么不共用同一组 id：同一文档里 id 必须唯一，第二处只能另起前缀。
 */
const PREF_CONTROL_PAIRS = [['#m-pref-font', '#m-pc-pref-font'], ['#m-pref-layout', '#m-pc-pref-layout'], ['#m-pref-motion', '#m-pc-pref-motion']];

/** 偏好应用：html[data-pref-*] → style.css 共享变量（与桌面端同一套语义/CSS） */
function applyProfilePrefs(prefs) {
  audioUI?.refresh();
  const p = prefs || {};
  const root = document.documentElement;
  root.dataset.prefFont = Number(p.fontScale) > 1 ? 'lg' : (Number(p.fontScale) > 0 && Number(p.fontScale) < 1 ? 'sm' : 'std');
  root.dataset.prefLayout = p.layout === 'compact' ? 'compact' : 'reading';
  root.dataset.prefMotion = p.reducedMotion ? '0' : '1';
  const [fontIds, layoutIds, motionIds] = PREF_CONTROL_PAIRS;
  for (const id of fontIds) { const n = document.querySelector(id); if (n) n.value = root.dataset.prefFont; }
  for (const id of layoutIds) { const n = document.querySelector(id); if (n) n.value = root.dataset.prefLayout; }
  for (const id of motionIds) { const n = document.querySelector(id); if (n) n.checked = !!p.reducedMotion; }
}

/**
 * 偏好保存：PATCH 当前档案；失败回滚应用（计划 §11 行4）。
 * FIX-10：与桌面端同一套逻辑 —— 409（revision 过期）时重新拉取最新 revision 并重试**一次**，
 * 而不是直接放弃（原实现会让内存 revision 永久过期 → 之后每次保存都 409，自锁到刷新页面为止）；
 * 重试仍失败则给出可读的冲突说明，不静默吞掉、也不无限重试。
 */
async function saveProfilePrefs(prefs) {
  const payload = {
    fontScale: Number(prefs.fontScale) || 1,
    layout: prefs.layout || 'reading',
    reducedMotion: !!prefs.reducedMotion,
  };
  const pid = state.profileId;
  const prof = state.profiles.find((x) => x.id === pid);
  if (!prof) { applyProfilePrefs(currentProfilePrefs()); return; }
  // M2-d §5.3：写入收进**串行队列**（合并尚未发送的连续修改；409 时重读版本、
  // 无冲突字段合并后重试一次，同字段冲突保留草稿）。判断全在 web/shared/prefs-queue.js，
  // 与桌面端同一份 —— 两端不会各自演化出不同的冲突处理。
  const ticket = getRequestGuard().begin(pid);
  const out = await getPrefsQueue().submit(pid, payload);
  if (out.profile) { prof.preferences = out.profile.preferences; prof.revision = out.profile.revision; }
  // §5.3：完成时若已切档 ⇒ **只更新原档案缓存**（上面一行），当前页面一个像素都不动
  if (!getRequestGuard().isCurrent(ticket)) return;
  applyProfilePrefs(prof.preferences); // 成功回显服务端值；失败/冲突回滚到档案既有值
  // 成功也要有反馈（与桌面端同款文案）：手机端原来保存成功是**完全静默**的，
  // 改了字号/布局后没有任何确认，用户不知道到底存没存进档案。
  if (out.status === 'saved') flash(I18N.t('profile.prefsSaved'));
  else if (out.status === 'conflict') {
    flash(I18N.t('profile.prefsConflict'));
  } else flash(I18N.t('profile.prefsFailed', { error: I18N.displayText(out.error?.message, 'common.unknownError') }));
}

/**
 * 偏好控件 → 应用 + 落档案（设置弹窗与玩家中心**共用这一份**；谁触发的谁把三个控件传进来）。
 * ⚠ 不要把本函数直接当 change 监听器：它形参就是"三个控件"，事件对象会被当成 f（踩过这类坑）。
 */
function commitPrefsFromControls(f, l, m) {
  const prefs = {
    fontScale: f && f.value === 'lg' ? 1.2 : (f && f.value === 'sm' ? 0.9 : 1),
    layout: l && l.value === 'compact' ? 'compact' : 'reading',
    reducedMotion: !!(m && m.checked),
  };
  applyProfilePrefs(prefs);
  saveProfilePrefs(prefs);
}

/** 玩家中心那组控件（#m-pc-pref-*）的监听器 */
function onPcPrefControlChange() {
  const f = document.querySelector('#m-pc-pref-font'), l = document.querySelector('#m-pc-pref-layout'), m = document.querySelector('#m-pc-pref-motion');
  commitPrefsFromControls(f, l, m);
}

function profileLabel(p) {
  // <option> 只能承载纯文本，装不下 SVG 徽记 —— 这里用徽记的**可读名**保住"是哪个内置头像"
  // 这条信息（不再需要第二张 emoji 对照表），聊天/昵称里的 emoji 与此无关、照旧。
  return `${window.WWAvatarBadge.textLabel(p.avatarId)} ${I18N.profileName(p)}${p.archivedAt ? I18N.t('profile.archived') : ''}`;
}

function renderProfileStrip(err) {
  const sel = $('#m-profile-select');
  if (sel) {
    sel.innerHTML = '';
    for (const p of state.profiles.filter((x) => !x.archivedAt)) {
      const o = ln('option', null, 'profile.name', () => ({ name: profileLabel(p) })); o.value = p.id; // 昵称不可信：textContent
      sel.appendChild(o);
    }
    if (state.profileId) sel.value = state.profileId;
    sel.disabled = !state.profiles.length;
    if (err) sel.title = I18N.displayText(err, 'profiles.loadingFailed'); else sel.removeAttribute('title');
  }
  renderHomeProfile(err); // FIN-04：首页「当前档案」行与规则页选择器同一份数据
}

/** 首页档案行：头像 + 昵称 + 管理入口（点整行进档案管理弹层） */
function renderHomeProfile(err) {
  const av = $('#m-profile-avatar'), nick = $('#m-profile-nick');
  if (!av || !nick) return;
  const p = state.profiles.find((x) => x.id === state.profileId && !x.archivedAt);
  // 共享模块保证只有两种结果：自定义图（服务端给的 avatarUrl）或该档案 avatarId 的内置徽记；
  // 缺失/脏数据也回落到默认徽记 —— 不存在"什么都不画"的第三种情况（也就不会有破图）。
  renderAvatarInto(av, p);
  nick.textContent = p ? I18N.profileName(p) : I18N.t(err ? 'profiles.loadingFailed' : 'profiles.default');
  if (err) nick.title = I18N.getLang() === 'en' ? I18N.t('profiles.loadingFailed') : err; else nick.removeAttribute('title');
  updateHomeProfileHeaderLevel(p);
}

function onSelectProfile(pid) {
  // §5.2：本窗口有未保存的资料或笔记 ⇒ 切档先确认（用户取消就停在这里，草稿一个字都不动）
  const decision = window.WWSwitchGuard.decideSwitch({ dirty: hasUnsavedDraft(), source: window.WWSwitchGuard.SELF });
  if (decision.action === 'confirm' && !confirm(I18N.t('profile.switchConfirm', { reason: decision.reason }))) return;
  const inSetup = !!($('#m-setup') && !$('#m-setup').classList.contains('hidden')) || !!($('#m-rules') && !$('#m-rules').classList.contains('hidden'));
  if (inSetup && mobileSetupWizard?.submissionPhase === 'submitting') { flash(I18N.t('setup.submitting')); return; }
  if (inSetup) saveMobileSetupDraft();
  // §5.2 先换代再写存储：切档之前发出的请求回来时一律作废（迟到响应不得覆盖新档案页面）
  getRequestGuard().setCurrent(pid);
  // M1：写选中键 + 昵称预填收在共享模块（两端原本逐字相同），这里只接本端的界面刷新
  window.WWProfileState.selectProfile({ state, storage: localStorage, profileId: pid, nameInput: $('#m-my-name') });
  if (inSetup) {
    restoreMobileSetupDraft();
    mobileWizardOf().goTo(!$('#m-rules').classList.contains('hidden') ? 3 : $('#m-setup').dataset.stage === 'board' ? 2 : 1);
    void refreshMobileModelStatus();
  }
  void getProfileLocaleController().activate(state.profiles.find(p => p.id === pid));
  applyProfilePrefs(currentProfilePrefs()); // 切档 → 外观偏好跟着档案走
  renderProfileStrip();
  refreshVisiblePlayerCenter();
  if (!$('#m-games').classList.contains('hidden')) void openMyGamesPage();
  if (!state.game) loadResumeCard();
}

/** 档案管理弹层（底部）：新建/编辑/选用/归档/恢复/删除/导出/导入。每次操作后重开本层刷新列表。 */
let profileDataUIM = null;
function getProfileDataUIM() {
  if (!profileDataUIM) profileDataUIM = window.WWProfileDataUI.create({ state, I18N, api, el, ln, lb, getRequestGuard,
    document, confirm, alert, archiveBlockReason: window.WWSwitchGuard.archiveBlockReason,
    pageEpoch: () => state.pageEpoch || 0, reloadProfiles: loadProfiles,
    afterImport: () => { if ($('#m-sheet').firstChild) openProfileManager(); } });
  return profileDataUIM;
}

function openProfileManager() {
  const body = el('div');
  body.appendChild(ln('p', 'hint', 'profile.localHint'));
  const list = el('div', 'pm-list');
  const rows = [...state.profiles].sort((a, b) => (a.archivedAt ? 1 : 0) - (b.archivedAt ? 1 : 0) || String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')));
  for (const p of rows) {
    const row = el('div', 'pm-row' + (p.archivedAt ? ' archived' : '') + (p.id === state.profileId ? ' current' : ''));
    row.dataset.profileId = p.id; // 供脚本/验收精确定位某一行（昵称允许重名，不能按昵称找）
    const main = el('div', 'pm-main');
    // 名前行：真实头像（自定义图或内置徽记）+ 昵称/归档/当前"三态文案"。
    // 与首页档案行是同一条渲染路径，玩家中心一眼能看出改没改成功。
    const name = el('div', 'pm-name');
    const avBox = el('span', 'pm-name-av');
    name.appendChild(avBox);
    name.appendChild(ln('span', null, 'profile.name', () => ({ name: `${I18N.profileName(p)}${p.archivedAt ? I18N.t('profile.archived') : ''}${p.id === state.profileId ? I18N.t('profile.current') : ''}` })));
    renderAvatarInto(avBox, p);
    main.appendChild(name);
    main.appendChild(ln('div', 'hint', 'profile.text', () => ({ text: I18N.t('profile.created', { date: (p.createdAt || '').slice(0, 10) }) + (p.archivedAt ? ' · ' + I18N.t('profile.archivedOn', { date: p.archivedAt.slice(0, 10) }) : '') })));
    row.appendChild(main);
    const ops = el('div', 'pm-ops');
    const op = (label, fn, cls = 'btn ghost small') => {
      const b = lb(cls, label);
      b.addEventListener('click', () => fn(p, b));
      ops.appendChild(b);
    };
    if (!p.archivedAt) {
      op('profile.use', (pp) => { onSelectProfile(pp.id); renderProfileStrip(); openProfileManager(); }, 'btn small');
    }
    op('profile.edit', (pp) => openProfileEdit(pp));
    if (!p.archivedAt) {
      op('profile.archive', (pp, b) => getProfileDataUIM().mutate(pp, 'archive', b, openProfileManager));
    } else {
      op('profile.restore', (pp, b) => getProfileDataUIM().mutate(pp, 'restore', b, openProfileManager));
      op('profile.delete', (pp, b) => getProfileDataUIM().mutate(pp, 'delete', b, openProfileManager), 'btn small danger');
    }
    op('profile.export', (pp) => exportProfile(`/api/profiles/${pp.id}/export`));
    row.appendChild(ops);
    list.appendChild(row);
  }
  body.appendChild(list);
  // 回收区入口（FIX-04）：「删除＝归档代替删除」以前删掉就找不回来，这里是唯一的恢复入口。
  const trashRow = el('div', 'btnrow');
  const trashBtn = lb('btn ghost pm-trash-entry', 'trash.title', 'trash');
  trashBtn.id = 'm-pm-trash-entry';
  trashBtn.addEventListener('click', openProfileTrash);
  trashRow.appendChild(trashBtn);
  body.appendChild(trashRow);
  // 计数异步补：失败不静默（标签直接写"读取失败"、title 给出原因），也不影响档案管理本身可用。
  api('GET', '/api/profiles/trash').then((r) => {
    I18N.bind(trashBtn, 'trash.count', { n: ((r && r.items) || []).length });
  }).catch((e) => {
    I18N.bind(trashBtn, 'trash.readFailedLabel');
    I18N.bind(trashBtn, 'profile.text', () => ({ text: I18N.displayText(e?.message, 'common.unknownError') }), 'title');
  });
  body.appendChild(ln('p', 'hint', 'profile.deviceHint'));
  const foot = el('div', 'btnrow');
  const mk = lb('btn primary', 'profile.new');
  mk.addEventListener('click', () => openProfileEdit(null));
  foot.appendChild(mk);
  const imp = lb('btn ghost', 'profile.import', 'import');
  imp.addEventListener('click', openProfileImport);
  foot.appendChild(imp);
  openSheet(I18N.t('profile.listTitle'), body, foot, { titleKey: 'profile.listTitle', icon: 'players' });
}

/**
 * 新建/编辑档案：在同一底部弹层里换页，保存后回列表（与桌面端同一套字段、同一套共享模块）。
 *
 * 头像的两条状态轴分开管，互不覆盖：
 *   · `avatarId` —— 内置徽记，同时也是**删掉自定义图之后的回退**（服务端从不动它）；
 *   · `customUrl` / `pendingBlob` —— 自定义图：已保存的用服务端给的 `avatarUrl`，
 *     刚裁好还没保存的用 `pendingBlob`（内存里的 PNG Blob）。
 * 「改成什么样」全部攒到「保存」才落盘；只有「删除自定义头像」是立即生效的显式动作
 * （§4.1 第 6 条要求的两个明确动作语义不同，所以是两个按钮）。
 * `draft` 用于"选图 → 裁切页 → 返回"时把昵称/简介/已选内置头像原样带回，玩家不会白填一遍。
 */
function openProfileEdit(existing, draft) {
  const Badge = window.WWAvatarBadge;
  const Img = window.WWAvatarImage;
  const d = draft || {};
  const body = el('div');
  const err = formErrorLine();
  const textDraft = I18N.createLocalizedProfileTextDraft(existing, {
    ...d,
    nickname: d.nickname !== undefined ? d.nickname : existing?.nickname,
    bio: d.bio !== undefined ? d.bio : existing?.bio,
  });

  // revision 自己拿在手上：删除自定义头像会立即推进它，若继续用外面临时快照里的旧值，
  // 接着点「保存」必然 409（一次"刚被别处修改过"的假警报）。
  let rev = existing ? existing.revision : null;
  let savedProfile = existing || null; // Keep the created ID if a later avatar upload fails; retry must not create a second player.
  let editorActive = true;
  let pickSeq = 0;
  let avatarId = d.avatarId !== undefined ? d.avatarId : (existing ? existing.avatarId : Badge.DEFAULT_AVATAR_ID);
  let customUrl = d.customUrl !== undefined ? d.customUrl : (existing ? (existing.avatarUrl || null) : null);
  let pendingBlob = d.pendingBlob || null;
  let removeCustom = !!d.removeCustom;

  const nameL = el('label');
  const nameLabel = ln('span', null, 'profile.nickname');
  nameL.appendChild(nameLabel);
  const nameI = el('input');
    // R06：同桌面端 —— 原生 maxlength 按码元，放到 2×，真正的 20 码点由共享模型钳制
    const nameMax = window.WWProfileState.NICKNAME_MAX;
    nameI.maxLength = nameMax * 2;
    nameI.addEventListener('input', () => { const c = window.WWProfileState.clampProfileText(nameI.value, nameMax); if (c !== nameI.value) nameI.value = c; textDraft.set('nickname', c); syncTextView(); });
    nameI.id = 'profile-form-nick';
  nameI.value = textDraft.view('nickname').value;
  nameL.appendChild(nameI);
  body.appendChild(nameL);

  const bioL = el('label');
  const bioLabel = ln('span', null, 'profile.bio');
  bioL.appendChild(bioLabel);
  const bioI = el('textarea');
    // R06：简介同理
    const bioMax = window.WWProfileState.BIO_MAX;
    bioI.maxLength = bioMax * 2;
    bioI.addEventListener('input', () => { const c = window.WWProfileState.clampProfileText(bioI.value, bioMax); if (c !== bioI.value) bioI.value = c; textDraft.set('bio', c); syncTextView(); });
    bioI.rows = 2; bioI.id = 'profile-form-bio';
  bioI.value = textDraft.view('bio').value;
  bioL.appendChild(bioI);
  body.appendChild(bioL);
  const originalHint = ln('p', 'hint', 'profile.originalHint');
  const editOriginal = lb('btn ghost', 'profile.editOriginal');
  editOriginal.id = 'profile-edit-original';
  const editEnglish = lb('btn ghost', 'profile.editEnglish');
  editEnglish.id = 'profile-edit-english';
  const staleHint = ln('p', 'hint', 'profile.bioStale');
  staleHint.id = 'profile-bio-stale';
  const confirmBio = lb('btn ghost', 'profile.confirmEnglishBio');
  confirmBio.id = 'profile-confirm-english-bio';
  body.append(originalHint, editOriginal, editEnglish, staleHint, confirmBio);
  const syncTextView = () => {
    const name = textDraft.view('nickname'), bio = textDraft.view('bio');
    if (nameI.value !== name.value) nameI.value = name.value;
    nameI.readOnly = name.locked;
    if (bioI.value !== bio.value) bioI.value = bio.value;
    bioI.readOnly = bio.locked;
    const english = I18N.getLang() === 'en';
    I18N.bind(nameLabel, english ? 'profile.englishName' : 'profile.nickname');
    I18N.bind(bioLabel, english ? 'profile.englishBio' : 'profile.bio');
    nameI.placeholder = english ? I18N.t('profile.englishNamePlaceholder') : '';
    bioI.placeholder = english ? I18N.t('profile.englishBioPlaceholder') : '';
    editOriginal.hidden = !english;
    editEnglish.hidden = english;
    staleHint.hidden = confirmBio.hidden = !english || !textDraft.bioStale();
  };
  editOriginal.addEventListener('click', () => { I18N.setLang('zh-CN'); if (window.WWIcons) window.WWIcons.mount(document); nameI.focus(); });
  editEnglish.addEventListener('click', () => { I18N.setLang('en-US'); if (window.WWIcons) window.WWIcons.mount(document); nameI.focus(); });
  confirmBio.addEventListener('click', () => { textDraft.confirmBio(); syncTextView(); });

  // ---------------- 头像（§4.1 第 1/5/6 条）----------------
  body.appendChild(ln('div', 'hint', 'avatar.hint'));

  const curBox = el('div', 'av-current');
  const curAv = el('span', 'av-current-av');
  curAv.id = 'av-current-preview';
  const curTxt = elText('span', 'hint', '');
  curTxt.id = 'av-current-note';
  curBox.append(curAv, curTxt);
  body.appendChild(curBox);

  const avRow = el('div', 'chip-row av-row');
  avRow.id = 'av-builtin-row';
  const chips = new Map();
  for (const aid of Badge.AVATAR_IDS) {
    const c = el('button', 'chip av-chip', Badge.badgeMarkup(aid));
    c.type = 'button';
    c.id = `av-chip-${aid}`;
    I18N.bind(c, 'avatar.builtinLabel', () => ({ name: Badge.nameOf(aid) }), 'title');
    I18N.bind(c, 'avatar.builtinLabel', () => ({ name: Badge.nameOf(aid) }), 'aria-label');
    c.addEventListener('click', () => { avatarId = aid; syncAvatarUi(); });
    chips.set(aid, c);
    avRow.appendChild(c);
  }
  body.appendChild(avRow);

  const avHint = el('div', 'hint');
  avHint.id = 'av-custom-note';
  const customRow = el('div', 'btnrow');
  const pick = lb('btn', 'avatar.pick');
  pick.id = 'av-pick'; pick.type = 'button';
  const useBuiltin = lb('btn ghost', 'avatar.useBuiltin');
  useBuiltin.id = 'av-use-builtin'; useBuiltin.type = 'button';
  const delCustom = lb('btn ghost small danger', 'avatar.delete');
  delCustom.id = 'av-delete-custom'; delCustom.type = 'button';
  const fileI = document.createElement('input');
  fileI.type = 'file';
  fileI.id = 'av-file';
  fileI.hidden = true;
  fileI.accept = Img.ACCEPT_ATTR;
  customRow.append(pick, useBuiltin, delCustom);
  body.append(avHint, customRow, fileI);
  body.appendChild(err);

  // 预览的异步竞态守卫：连点会先后触发两次绘制，旧的那次不许覆盖新的
  let paintSeq = 0;
  async function paintCurrent() {
    const seq = ++paintSeq;
    curAv.innerHTML = '';
    if (pendingBlob) {
      // 已裁好但还没上传：用画布把它画出来（CSP img-src 'self' 不允许 data:/blob: 图片 URL）
      const c = el('canvas', 'av-current-canvas');
      c.id = 'av-pending-preview';
      c.width = 64; c.height = 64;
      curAv.appendChild(c);
      I18N.bind(curTxt, 'avatar.pending');
      try {
        const bmp = await window.createImageBitmap(pendingBlob);
        if (seq === paintSeq) c.getContext('2d').drawImage(bmp, 0, 0, 64, 64);
        Img.releaseBitmap(bmp);
      } catch (_) { /* 预览画不出来不影响保存：真正的图源是 pendingBlob 本身 */ }
      return;
    }
    I18N.bind(curTxt, removeCustom ? 'avatar.useAfterSave' : customUrl ? 'avatar.customCurrent' : 'avatar.builtinCurrent', () => ({ name: Badge.nameOf(avatarId) }));
    // 与首页档案行同一条渲染路径：这里看到的就是保存后看到的
    renderAvatarInto(curAv, { avatarId, avatarUrl: removeCustom ? null : customUrl });
  }

  function syncAvatarUi() {
    for (const [aid, c] of chips) c.classList.toggle('sel', aid === avatarId);
    const hasCustom = !!pendingBlob || (!!customUrl && !removeCustom);
    I18N.bind(pick, hasCustom ? 'avatar.pickAgain' : 'avatar.pick');
    useBuiltin.disabled = !hasCustom;
    delCustom.hidden = !customUrl;
    delCustom.disabled = !existing || !customUrl;
    // 自定义图会盖过内置徽记：不说清"上面选的是删除后的回退"，玩家点了会以为没反应
    I18N.bind(avHint, hasCustom ? 'avatar.fallbackHint' : 'avatar.builtinHint', () => ({ name: Badge.nameOf(avatarId) }));
    paintCurrent();
  }

  useBuiltin.addEventListener('click', () => { pendingBlob = null; removeCustom = true; syncAvatarUi(); });

  pick.addEventListener('click', () => { fileI.click(); });
  fileI.addEventListener('change', async () => {
    const f = fileI.files && fileI.files[0];
    fileI.value = ''; // 清空：同一个文件再选一次也要能触发 change
    if (!f) return;
    const seq = ++pickSeq;
    I18N.clear(err);
    // §4.1 第 2 条：类型/体积/可解码/宽高三层预检都在共享模块里，失败必有明确原因
    const prep = await Img.prepareSource(f);
    if (!editorActive || seq !== pickSeq) { if (prep.ok) Img.releaseBitmap(prep.bitmap); return; }
    if (!prep.ok) { I18N.bind(err, 'profile.text', () => ({ text: I18N.displayText(prep.message) })); return; }
    const snap = () => ({ ...textDraft.snapshot(), avatarId, customUrl, pendingBlob, removeCustom });
    openAvatarCrop({
      source: prep,
      onConfirm: (blob) => openProfileEdit(savedProfile, { ...snap(), pendingBlob: blob, removeCustom: false }),
      onUseBuiltin: () => openProfileEdit(savedProfile, { ...snap(), pendingBlob: null, removeCustom: true }),
      onCancel: () => openProfileEdit(savedProfile, snap()),
    });
  });

  delCustom.addEventListener('click', async () => {
    if (!customUrl || !existing) return;
    if (!confirm(I18N.t('avatar.deleteConfirm', { name: Badge.nameOf(avatarId) }))) return;
    delCustom.disabled = true;
    I18N.clear(err);
    try {
      const resp = await avatarRequest(() => Img.deleteAvatar(rawFetch, { profileId: existing.id, revision: rev }));
      const merged = Img.mergeAvatarResult(state.profiles, resp);
      if (merged && Number.isInteger(merged.revision)) rev = merged.revision;
      if (merged) savedProfile = merged;
      // 服务端只删图片、**不动 avatarId**：回退靠的就是它
      customUrl = null; pendingBlob = null; removeCustom = false;
      await loadProfiles(); // 首页档案行立即跟上（§4.1 第 5 条）
      syncAvatarUi();
    } catch (e) {
      I18N.bind(err, 'avatar.deleteFailed', () => ({ error: I18N.displayText(e.message, 'common.unknownError') }));
    } finally {
      delCustom.disabled = false;
    }
  });

  const foot = el('div', 'btnrow');
  const back = lb('btn ghost', 'profile.back');
  back.addEventListener('click', () => openProfileManager());
  foot.appendChild(back);
  const go = lb('btn primary', existing ? 'profile.save' : 'profile.create');
  go.addEventListener('click', async () => {
    if (go.disabled || !editorActive) return;
    const sourceText = textDraft.payload();
    const nick = sourceText.nickname.trim();
    if (!nick) { I18N.bind(err, 'profile.nameRequired'); return; }
    if (textDraft.invalidEnglish()) { I18N.bind(err, 'profile.englishInvalid'); return; }
    // Existing hidden source may be saved unchanged when editing the avatar; new Chinese text needs its explicit editing environment.
    if (I18N.getLang() === 'en' && ['nickname', 'bio'].some(k => /\p{Script=Han}/u.test(sourceText[k]) && sourceText[k] !== (existing?.[k] || ''))) {
      I18N.bind(err, 'profile.editNeedsChinese'); return;
    }
    I18N.clear(err);
    go.disabled = true;
    body.inert = true;
    // §5.2：保存/创建**成功之后**，这份表单就不再是"未保存的内容"，必须立刻把 dirty 摘掉 ——
    // 新建档案紧接着会 `onSelectProfile(新档案)`"新建即选用"，此刻表单还开着且昵称已填，
    // dirty 仍为 true 就会弹原生 confirm 把整页挡住（桌面端已被 ui:check 实测抓到同类缺陷）。
    const markSaved = () => { if (editorActive) state.profileFormDirty = null; };
    try {
      await getProfileLocaleController().whenSettled();
      if (!editorActive) return;
      let prof = savedProfile;
      const isNew = !savedProfile;
      if (savedProfile) {
        const r = await api('PATCH', `/api/profiles/${savedProfile.id}`, { expectedRevision: rev, ...sourceText, avatarId });
        prof = (r && r.profile) || savedProfile;
      } else {
        const r = await api('POST', '/api/profiles', { ...sourceText, avatarId,
          preferences: { uiLocale: I18N.getLocale(), audioLocale: I18N.getLocale() } });
        prof = r.profile;
      }
      savedProfile = prof;
      if (prof && Number.isInteger(prof.revision)) rev = prof.revision;
      // §4.1 第 7 条：头像只在玩家真的动了它时才发请求。先保存资料再传图，
      // 任何一步失败都不会留下"图没了"的中间态（原头像保持不变）。
      if (pendingBlob) {
        const resp = await avatarRequest(() => Img.putAvatar(rawFetch, { profileId: prof.id, revision: rev, body: pendingBlob }));
        const merged = Img.mergeAvatarResult(state.profiles, resp);
        if (merged && Number.isInteger(merged.revision)) rev = merged.revision;
      } else if (removeCustom && customUrl) {
        const resp = await avatarRequest(() => Img.deleteAvatar(rawFetch, { profileId: prof.id, revision: rev }));
        const merged = Img.mergeAvatarResult(state.profiles, resp);
        if (merged && Number.isInteger(merged.revision)) rev = merged.revision;
      }
      markSaved(); // 资料与头像都已落库 ⇒ 表单不再是"未保存的内容"
      await loadProfiles();
      if (editorActive) {
        if (isNew || !existing) await onSelectProfile(prof.id); // Select only after the image is safely persisted.
        openProfileManager();
      }
    } catch (e) {
      go.disabled = false;
      body.inert = false;
      if (e.status === 409 || /已被其他窗口|revision/i.test(e.message || '')) I18N.bind(err, 'profile.changed');
      else I18N.bind(err, 'profile.text', () => ({ text: I18N.displayText(e.message, 'common.unknownError') }));
    }
  });
  foot.appendChild(go);
  const titleKey = existing ? 'profile.editTitle' : 'profile.createTitle';
  const languageChanged = () => { syncTextView(); syncAvatarUi(); };
  const preferencesSaved = event => { if (editorActive) rev = window.WWProfileState.advanceEditorRevision(savedProfile, event.detail.profile, rev); };
  openSheet(I18N.t(titleKey), body, foot, { icon: existing ? 'edit' : 'create', titleKey,
    onTeardown: () => { editorActive = false; ++pickSeq; ++paintSeq; document.removeEventListener('ww:languagechange', languageChanged); document.removeEventListener('ww:profilepreferencesaved', preferencesSaved); } });
  document.addEventListener('ww:languagechange', languageChanged);
  document.addEventListener('ww:profilepreferencesaved', preferencesSaved);
  syncTextView();
  syncAvatarUi();
  // M2-d §5.2 登记给切档守卫：资料表单被改过（昵称/简介/选了新头像/改用内置图）⇒ 切档先确认。
  // 必须在 openSheet **之后**登记 —— 打开任何弹层都会清掉上一层的 dirty 引用（见 closeSheet/openSheet）。
  state.profileFormOpen = true;
  state.profileFormDirty = () => (
    textDraft.dirty()
    || !!pendingBlob
    || removeCustom
    || avatarId !== (existing ? existing.avatarId : Badge.DEFAULT_AVATAR_ID)
  );
}

/**
 * 方形裁切页（§4.1 第 3 条）：拖动 + 缩放 + 方形/圆形实时预览；确认时按「居中覆盖」裁成
 * 512×512 并**重新编码一次** PNG（重编码本身就会丢掉 EXIF/GPS 等元数据）。
 *
 * 它是在同一个底部弹层里换页（openSheet 的 swapIfOpen），返回深度不加深。
 * 位图不进 DOM，`innerHTML = ''` 收不走它 —— 所以所有出口（确认/改用内置/返回/✕/遮罩/系统返回）
 * 都汇到 `release()`；作为编辑页之上的子弹窗，系统关闭只关裁切，原编辑 DOM 与草稿保留。
 * 预览全是 <canvas>：CSP 是 `img-src 'self'`（src/static.js），`data:`/`blob:` 图片 URL 会被拦掉；
 * 解码走 createImageBitmap（不经过 URL）。编码复用这张 512×512 展示画布。
 */
function openAvatarCrop(cfg) {
  const Img = window.WWAvatarImage;
  const S = Img.OUTPUT_SIZE;
  const P = 96; // 预览画布内部分辨率（CSS 展示 64px）
  const source = cfg.source;
  let view = Img.initialView(source.width, source.height, S);
  let released = false;
  let drag = null;

  const release = () => {
    if (released) return;
    released = true;
    Img.releaseBitmap(source.bitmap);
  };
  const leave = (fn) => { if (released) return; release(); closeModalTop(true); fn(); };

  const wrap = el('div');
  const head = el('div', 'mhead');
  head.appendChild(ln('h2', null, 'avatar.cropTitle'));
  const close = lb('btn ghost small', 'common.close');
  close.id = 'av-crop-close';
  close.addEventListener('click', closeModalTop);
  head.appendChild(close);
  const body = el('div', 'mbody avatar-crop-body');
  body.appendChild(ln('p', 'hint', 'avatar.cropHint', { size: S }));

  const stage = el('canvas', 'av-crop-stage');
  stage.id = 'av-crop-stage';
  stage.width = S; stage.height = S;
  I18N.bind(stage, 'avatar.cropAria', null, 'aria-label');
  body.appendChild(stage);

  const mkPreview = (id, label, round) => {
    const box = el('div', 'av-crop-preview' + (round ? ' round' : ''));
    const c = el('canvas');
    c.id = id; c.width = P; c.height = P;
    box.append(c, ln('span', null, label));
    return { box, ctx: c.getContext('2d') };
  };
  const sq = mkPreview('av-crop-square', 'avatar.square', false);
  const rd = mkPreview('av-crop-round', 'avatar.round', true);
  const previews = el('div', 'av-crop-previews');
  previews.append(sq.box, rd.box);
  body.appendChild(previews);

  const zoomRow = el('div', 'av-crop-zoom');
  const zOut = el('button', 'btn small', '－'); zOut.id = 'av-crop-zoom-out'; zOut.type = 'button';
  const zVal = elText('span', 'hint', ''); zVal.id = 'av-crop-zoom';
  const zIn = el('button', 'btn small', '＋'); zIn.id = 'av-crop-zoom-in'; zIn.type = 'button';
  I18N.bind(zOut, 'avatar.zoomOut', null, 'aria-label');
  I18N.bind(zIn, 'avatar.zoomIn', null, 'aria-label');
  zoomRow.append(zOut, zVal, zIn);
  body.appendChild(zoomRow);

  const err = formErrorLine();
  err.setAttribute('role', 'status');
  body.appendChild(err);

  function paint() {
    Img.drawCrop(stage.getContext('2d'), source.bitmap, S, view);
    for (const p of [{ ctx: sq.ctx, round: false }, { ctx: rd.ctx, round: true }]) {
      p.ctx.clearRect(0, 0, P, P);
      p.ctx.save();
      if (p.round) { p.ctx.beginPath(); p.ctx.arc(P / 2, P / 2, P / 2, 0, Math.PI * 2); p.ctx.clip(); }
      p.ctx.drawImage(stage, 0, 0, P, P);
      p.ctx.restore();
    }
    zVal.textContent = `${view.zoom.toFixed(2)}×`;
    zOut.disabled = view.zoom <= Img.MIN_ZOOM;
    zIn.disabled = view.zoom >= Img.MAX_ZOOM;
  }

  // 指针位移是 CSS 像素，而裁切几何按"画布内部像素"算：展示尺寸通常小于 512，必须换算
  stage.addEventListener('pointerdown', (e) => {
    if (typeof e.button === 'number' && e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY };
    try { stage.setPointerCapture(e.pointerId); } catch (_) { /* 不支持捕获时退化为"指针在区域内才能拖" */ }
    if (typeof e.preventDefault === 'function') e.preventDefault();
  });
  stage.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const r = stage.getBoundingClientRect();
    const k = r.width > 0 ? S / r.width : 1;
    view = Img.dragView(source.width, source.height, S, view, (e.clientX - drag.x) * k, (e.clientY - drag.y) * k);
    drag = { x: e.clientX, y: e.clientY };
    paint();
  });
  const endDrag = () => { drag = null; };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  stage.addEventListener('lostpointercapture', endDrag);
  zOut.addEventListener('click', () => { view = Img.zoomView(source.width, source.height, S, view, view.zoom - Img.ZOOM_STEP); paint(); });
  zIn.addEventListener('click', () => { view = Img.zoomView(source.width, source.height, S, view, view.zoom + Img.ZOOM_STEP); paint(); });

  const foot = el('div', 'avatar-crop-actions');
  const back = lb('btn ghost', 'profile.back');
  back.id = 'av-crop-cancel';
  back.addEventListener('click', () => leave(cfg.onCancel));
  const useBuiltin = lb('btn ghost', 'avatar.builtin');
  useBuiltin.id = 'av-crop-builtin';
  useBuiltin.addEventListener('click', () => leave(cfg.onUseBuiltin));
  const ok = lb('btn primary', 'avatar.confirmCrop');
  ok.id = 'av-crop-confirm';
  ok.addEventListener('click', async () => {
    if (ok.disabled || released) return;
    ok.disabled = true;
    I18N.bind(ok, 'avatar.encoding');
    I18N.clear(err);
    const r = await Img.produceAvatar({ image: source.bitmap, view, outSize: S, canvas: stage });
    if (released) return;
    // 超 2MiB 时只有这一句原文文案，且**绝不**降采样/降色深重编一次
    if (!r.ok) {
      I18N.bind(err, 'profile.text', () => ({ text: I18N.displayText(r.message) }));
      I18N.bind(ok, 'avatar.confirmCrop'); ok.disabled = false; return;
    }
    leave(() => cfg.onConfirm(r.blob));
  });
  foot.append(ok, back, useBuiltin);
  wrap.append(head, body, foot);

  paint();
  // Child modal dismissal restores the same editor sheet; replacement only releases, never reopens a stale form.
  const returnFocus = document.getElementById('av-pick');
  openModal(wrap, { onTeardown: () => { release(); if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true }); } });
}

/** 导入档案包（PROF-04）：文件 → 预览（不写盘）→ 确认 → 落地为新档案（ID 重映射，绝不覆盖现有局） */
/** 手机浏览器沿用同源下载；Android WebView 则走原生 SAF 保存桥。 */
function exportProfile(url) {
  const match = /^\/api\/profiles\/([A-Za-z0-9_-]{1,64})\/export$/.exec(String(url || ''));
  if (!match) {
    const outcome = window.WWTransferStatus.failedResult(new Error(I18N.t('transfer.badUrl')));
    flash(window.WWTransferStatus.formatOutcome(outcome), 'warn');
    return outcome;
  }
  if (window.WWExport && typeof window.WWExport.exportProfile === 'function') {
    return androidExportProfile(match[1]);
  }
  return browserExportProfile(url);
}

let androidExportPending = null;
function androidExportProfile(profileId) {
  const S = window.WWTransferStatus;
  if (androidExportPending) {
    const busy = S.failedResult(new Error(I18N.t('transfer.busy')));
    flash(S.formatOutcome(busy), 'warn');
    return Promise.resolve(busy);
  }
  // Java 的同步返回只能是 {pending:true} 或受理失败；真正的 saved/cancelled/failed
  // 由 ACTION_CREATE_DOCUMENT 结束后经 __wwExportResult 回来，绝不把「受理」报成「已保存」。
  return new Promise((resolve) => {
    const finish = (raw) => {
      if (!androidExportPending) return;
      androidExportPending = null;
      delete window.__wwExportResult;
      let parsed = raw;
      try { if (typeof raw === 'string') parsed = JSON.parse(raw); }
      catch (e) { parsed = S.failedResult(new Error(I18N.t('transfer.parseFailed', { error: I18N.displayText(e.message) }))); }
      const outcome = S.normalizeResult(parsed);
      flash(S.formatOutcome(outcome), outcome.status === 'failed' ? 'warn' : '', 5000);
      resolve(outcome);
    };
    androidExportPending = { profileId, finish };
    window.__wwExportResult = (raw) => {
      if (androidExportPending && androidExportPending.profileId === profileId) finish(raw);
    };
    try {
      const accepted = JSON.parse(window.WWExport.exportProfile(profileId));
      if (accepted && accepted.pending === true) {
        flash(I18N.t('transfer.opened'), '', 2500);
      } else {
        finish(accepted);
      }
    } catch (e) { finish(S.failedResult(e)); }
  });
}

/**
 * 浏览器导出臂（M2-e）：同源下载 + 三态归一化，行为与桌面端 web/app.js 的同名函数一致。
 * 文案只到「已发起下载」—— 浏览器无法确认用户是否保存（计划书 :237）。
 */
function browserExportProfile(url) {
  const S = window.WWTransferStatus;
  let outcome;
  try {
    const a = document.createElement('a');
    const u = String(url || '');
    // 只放行本站的档案导出端点（前缀白名单）
    // 导出地址不合法时在本地拒绝，不能放宽前缀白名单。
    if (!/^\/api\/profiles\/[^/]+\/export$/.test(u)) {
      throw new Error(I18N.t('transfer.badUrl'));
    }
    a.href = u;
    a.download = '';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    outcome = S.browserExportOutcome({ downloadStarted: true });
  } catch (e) {
    outcome = S.browserExportOutcome({ error: e });
  }
  const msg = S.formatOutcome(outcome);
  if (typeof flash === 'function') flash(msg, outcome.status === 'failed' ? 'warn' : '');
  else if (outcome.status === 'failed') alert(msg);
  return outcome;
}

function openProfileImport() { return getProfileDataUIM().importProfile(arguments[0]); }

// ---------------- 回收区（FIX-04）：删除后的恢复入口 ----------------
// 背景：删除是「归档代替删除」——目录搬进回收区、数据不丢，但此前**没有任何恢复入口**，
// 删掉就找不回来。服务端补齐了 GET /api/profiles/trash 与 POST /api/profiles/trash/<id>/restore，
// 这里是最小可用入口（与桌面端 web/app.js 同源实现，字段与文案保持一致）。
// 布局：走既有的底部弹层 openSheet（.m-sheet + .m-sheet-body 内部滚动），
// 不复用 .modal —— 手机端档案管理本来就是这张底部弹层，换页而不是叠层。
function renderProfileTrash(listEl, msgEl) { return getProfileDataUIM().renderTrash(listEl, msgEl); }

/** 回收区面板（手机端）：底部弹层换页，列出被删除（进回收区）的档案，每项带「恢复」 */
function openProfileTrash() {
  const body = el('div');
  body.appendChild(ln('p', 'hint', 'trash.hint'));
  const msg = el('p', 'hint');
  msg.id = 'm-pm-trash-msg';
  msg.setAttribute('role', 'status');
  body.appendChild(msg);
  const list = el('div', 'pm-list');
  list.id = 'm-pm-trash-list';
  list.dataset.state = 'loading';
  body.appendChild(list);
  const foot = el('div', 'btnrow');
  const back = lb('btn primary', 'trash.back');
  back.addEventListener('click', () => openProfileManager());
  foot.appendChild(back);
  openSheet(I18N.t('trash.title'), body, foot, { icon: 'trash', titleKey: 'trash.title' });
  renderProfileTrash(list, msg);
}

function confirmMobileSetup(wizard, cfg) {
  return new Promise((resolve) => {
    let settled = false;
    let confirmed = false;
    wizard.goTo(4);
    const finish = (ok) => { if (!settled) { settled = true; confirmed = ok; resolve(ok); } };
    const body = el('div', 'ng-mobile-confirm');
    body.appendChild(el('p', 'ng-inscription', '4 / 4 · READY TO BEGIN'));
    const rows = window.WWSetupWizard.summarize(wizard.snapshot(), { locale: I18N.getLocale(),
      boardName: window.WWContentLocale.board(wizard.data.boardId, state.meta.boards[wizard.data.boardId], I18N.getLocale()).name,
      profileName: I18N.profileName(state.profiles.find(p => p.id === wizard.profileId)),
      model: cfg.model, hasApiKey: cfg.hasKey, bindingValid: cfg.keyBindingValid !== false, connectionStatus: cfg.connectionStatus });
    for (const row of rows) {
      const item = el('div', 'setup-confirm-row');
      const currentRow = () => window.WWSetupWizard.summarize(wizard.snapshot(), { locale: I18N.getLocale(),
        boardName: window.WWContentLocale.board(wizard.data.boardId, state.meta.boards[wizard.data.boardId], I18N.getLocale()).name,
        profileName: I18N.profileName(state.profiles.find(p => p.id === wizard.profileId)), model: cfg.model, hasApiKey: cfg.hasKey, bindingValid: cfg.keyBindingValid !== false, connectionStatus: cfg.connectionStatus }).find(r => r.key === row.key);
      item.append(ln('span', 'k', 'profile.text', () => ({ text: currentRow().label })), ln('span', 'v', 'profile.text', () => ({ text: currentRow().text })));
      body.appendChild(item);
    }
    body.appendChild(ln('p', 'hint', 'roster.confirm', mobileAiSummary));
    const foot = el('div', 'btnrow');
    const back = lb('btn ghost', 'wizard.prev');
    back.addEventListener('click', () => { finish(false); sheetDismiss(); });
    const confirm = lb('btn primary', 'wizard.confirm');
    confirm.id = 'm-confirm-create';
    confirm.addEventListener('click', () => { confirm.disabled = true; wizard.freeze({ expectedModelConfigRevision: cfg.connectionStatus?.revision }); finish(true); sheetDismiss(); });
    foot.append(back, confirm);
    openSheet(I18N.t('wizard.confirm'), body, foot, { titleKey: 'wizard.confirm', onTeardown: () => {
      finish(false); if (!confirmed) wizard.goTo(3);
    } });
  });
}

function queryMobileWizardGames(snapshot) {
  return window.WWSetupWizard.queryAttempt(api, snapshot);
}
async function showMobileCreateRecovery(wizard) {
  const guard = getRequestGuard(); const ticket = guard.begin(wizard.profileId);
  const isCurrent = () => wizard === mobileSetupWizard && guard.isCurrent(ticket) && wizard.profileId === state.profileId;
  if (!isCurrent()) return;
  const body = el('div'); const foot = el('div'); let panel;
  I18N.bind($('#m-err'), 'setup.unknownResult');
  openSheet(I18N.t('setup.unknownTitle'), body, foot, { titleKey: 'setup.unknownTitle', onTeardown: () => panel?.dispose() });
  panel = window.WWSetupRecoveryUI.mount(body, { wizard, I18N, isCurrent, actionsContainer: foot, query: queryMobileWizardGames,
    create: payload => api('POST', '/api/games', window.WWSetupWizard.toRequest(payload)), confirmRetry: message => confirm(message),
    onMatches: () => { sheetDismiss(); openMyGamesPage(); },
    onCreated: (created, current) => finishMobileCreation(wizard, created, current, sheetDismiss),
    onContinue: async (receipt, current) => {
      const next = await window.SessionModel.prepareStart(api, { ...receipt }, wizard.profileId, () => false, {
        isCurrent: current, beforeStart: handle => window.WWGameDraft.writeHandle(localStorage, 'mww_current', handle),
      });
      if (!next || !current()) return;
      window.WWGameDraft.writeHandle(localStorage, 'mww_current', next);
      wizard.acknowledgeRecovered({ explicit: true, gameId: next.gameId, ownerProfileId: next.ownerProfileId });
      wizard.finalizeCreated(); state.game = next; sheetDismiss(); enterGame();
    },
  });
  await panel.initialize();
}

async function finishMobileCreation(wizard, created, isCurrent, onLeave = () => {}) {
  if (!isCurrent()) return;
  const handle = { gameId: created.gameId, playerToken: created.playerToken, godToken: created.godToken,
    mySeat: created.mySeat, mock: wizard.frozen.mode === 'mock', savedAt: Date.now(),
    ownerProfileId: wizard.profileId, ownerNickname: wizard.ownerNickname, contentLocale: created.contentLocale || wizard.frozen.contentLocale };
  try { window.WWGameDraft.writeHandle(localStorage, 'mww_current', handle); }
  catch (_) { wizard.deferCreated(); throw Object.assign(new Error('Match handle storage failed'), { errorCode: 'CREATE_DRAFT_STORAGE' }); }
  state.game = handle; wizard.finalizeCreated();
  try { await api('POST', `/api/games/${created.gameId}/start`, { token: created.godToken }); }
  catch (e) {
    if (!isCurrent()) return;
    onLeave(); flash(I18N.t('setup.startFailed', { error: localizedSessionError(e) }), '', 6000);
    showScreen('m-boards'); await loadResumeCard(); return;
  }
  if (isCurrent()) { onLeave(); enterGame(); }
}

async function startGame() {
  const guard = getRequestGuard(); const ticket = guard.begin(state.profileId);
  const current = () => guard.isCurrent(ticket);
  I18N.clear($('#m-err')); $('#m-err').textContent = '';
  if ($('#m-repair-settings')) $('#m-repair-settings').hidden = true;
  const startBtn = $('#m-start');
  if (startBtn && startBtn.disabled) return; // FIN-03：双击只产生一次业务提交（处理中保持宽度）
  if (startBtn) { startBtn.disabled = true; startBtn.classList.add('m-busy'); I18N.bind(startBtn, 'setup.submitting'); }
  try {
    saveMobileSetupDraft();
    const wizard = mobileWizardOf();
    if (wizard.submissionPhase === 'unknown') { await showMobileCreateRecovery(wizard); return; }
    if (wizard.submissionPhase === 'created') { if (state.game) enterGame(); return; }
    const counts = state.boardCounts;
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const wolves = Object.entries(counts).filter(([r]) => state.meta.roles[r].team === 'wolf').reduce((a, [, n]) => a + n, 0);
    if (total < 4 || wolves < 1 || wolves >= total - wolves) { I18N.bind($('#m-err'), 'setup.invalidBoard'); return; }
    const useMock = wizard.modeOf() === 'mock';
    // Owner is captured before the config read; late responses cannot open another profile's review.
    const cfg = useMock ? {} : await api('GET', '/api/config');
    if (!current() || wizard !== mobileSetupWizard || wizard.profileId !== state.profileId) return;
    if (!useMock && (!cfg.hasKey || !cfg.model || !cfg.baseUrl || cfg.keyBindingValid === false)) {
      if ($('#m-repair-settings')) $('#m-repair-settings').hidden = false;
      I18N.bind($('#m-err'), cfg.keyBindingValid === false && cfg.hasKey ? 'setup.bindingInvalid' : 'wizard.keyMissing'); return;
    }
    const seatChoice = String($('#m-my-seat').value || 'random');
    const randomSeat = seatChoice === 'random';
    const mySeat = randomSeat ? 0 : Number(seatChoice);
    const humanName = mobileSetupSourceName().trim() || I18N.t('setup.defaultName');
    const roster = mobileAiRoster(), contentLocale = wizard.snapshot().contentLocale || I18N.getLocale();
    roster.ensure(mobileAiSeats());
    const players = [];
    for (let i = 1; i <= total; i++) {
      players.push(i === mySeat
        ? { name: humanName, isHuman: true }
        : { ...roster.player(i, contentLocale), isHuman: false });
    }
    wizard.set({ players, nickname: humanName });
    if (!await confirmMobileSetup(wizard, cfg)) return;
    if (!current() || wizard !== mobileSetupWizard) return;
    // The body is captured before opening confirmation; no current-profile reads after await.
    try { window.WWGameDraft.writeSeat(localStorage, 'ww_seat', seatChoice); } catch (_) { /* 隐私模式忽略 */ }
    const outcome = await wizard.commit({
      locale: I18N.getLocale(),
      hasApiKey: !!cfg.hasKey, bindingValid: cfg.keyBindingValid !== false,
      expectedModelConfigRevision: cfg.connectionStatus?.revision,
      create: payload => api('POST', '/api/games', window.WWSetupWizard.toRequest(payload)),
      queryExisting: queryMobileWizardGames,
    });
    if (!current() || wizard !== mobileSetupWizard) return;
    if (!outcome.allowed) {
      $('#m-err').textContent = outcome.reason;
      if (outcome.fix === 'settings' && $('#m-repair-settings')) $('#m-repair-settings').hidden = false;
      if (outcome.unknown) await showMobileCreateRecovery(wizard);
      return;
    }
    await finishMobileCreation(wizard, outcome.created, () => current() && wizard === mobileSetupWizard);
  } catch (e) {
    if (current()) {
      $('#m-err').textContent = localizedSessionError(e);
      if (mobileSetupWizard?.submissionPhase === 'unknown') await showMobileCreateRecovery(mobileSetupWizard);
    }
  }
  finally {
    // 还原时不能只写 textContent：i18n 词典里的 `m.start` 是「⚔ 开始游戏」，
    // 直接写会把 data-ww-icon 的徽记抹掉（按钮从此只剩一个 emoji）。
    // 所以写完文案再按标记重画一次 —— 与切语言后重画走的是同一条路。
    if (startBtn) { startBtn.disabled = false; startBtn.classList.remove('m-busy'); I18N.bind(startBtn, 'setup.reviewNext'); window.WWIcons.mountNode(startBtn); }
    renderMobileAiSummary();
  }
}

/**
 * FIN-04 首页「▶ 继续上局」卡：不再一进页面就跳进对局——首页先给出
 * 模式 / 阶段 / 保存时间，由玩家点「继续」再进（恢复前核对归属与模式）。
 * 句柄仍存在本机 localStorage（mww_current），只恢复本机自己的局。
 */
async function loadResumeCard() {
  const card = $('#m-resume-card');
  if (!card) return;
  state.resume = null;
  card.classList.add('hidden');
  const saved = window.WWGameDraft.readHandleRaw(localStorage, 'mww_current');
  if (!saved) { await adoptResumableForHandleless(); return; }
  let g = null;
  try { g = window.WWGameDraft.parseHandle(saved); } catch (_) { window.WWGameDraft.clearHandle(localStorage, 'mww_current'); card.classList.add('hidden'); return; }
  // 会话摘要同时覆盖内存与磁盘；列表落盘有延迟，不能因列表暂缺就删除有效句柄。
  try {
    const r = await api('GET', `/api/games/${g.gameId}/session?token=${g.playerToken || g.godToken}`);
    if (!r || r.finished) {
      window.WWGameDraft.clearHandle(localStorage, 'mww_current'); // 确实已结束 / 不存在 / 从未开局 → 才允许清句柄
      card.classList.add('hidden');
      return;
    }
    g = window.SessionModel.withView(g, r);
    state.resume = { handle: g, fromDisk: !r.inMemory, needsStart: !r.started };
    I18N.bind($('#m-resume-title'), r.started ? 'resume.continue' : 'setup.continueCreated');
    bindResumeMeta(g, r);
    card.classList.remove('hidden');
  } catch (_) { card.classList.add('hidden'); } // 离线/权限失败：保留句柄，联网后再验证。
}

/** 无句柄时（换浏览器/清了存储）按服务端可恢复局找回（管理会话；LAN 手机仍靠句柄） */
async function adoptResumableForHandleless() {
  const card = $('#m-resume-card');
  try {
    const { rows } = await api('GET', '/api/games');
    const r = window.SessionModel.findOwned(rows, state.profileId);
    if (!r) { card.classList.add('hidden'); return; }
    const t = await api('GET', `/api/games/${r.id}/tokens`);
    const handle = window.SessionModel.withView({ gameId: r.id, playerToken: t.player, godToken: t.god, mock: !!r.mock, savedAt: r.date ? new Date(r.date).getTime() : null }, r);
    state.resume = { handle, fromDisk: !r.inMemory, needsStart: !r.started };
    try { window.WWGameDraft.writeHandle(localStorage, 'mww_current', handle); } catch (_) {}
    I18N.bind($('#m-resume-title'), !r.started ? 'setup.continueCreated' : r.inMemory ? 'resume.activeTitle' : 'resume.diskTitle');
    bindResumeMeta(handle, r);
    card.classList.remove('hidden');
  } catch (_) { card.classList.add('hidden'); }
}

function resumeMetaText(g, v) {
  // v 为 null（磁盘可恢复局，只有行状态）时退化为句柄里的信息
  const seats = v && v.players ? v.players.length : (g.seats || 0);
  const parts = [];
  if (seats) parts.push(I18N.t('matches.seats', { n: seats }));
  if (g.mock !== undefined) parts.push(`${g.mock ? '🧪' : '💳'} ${I18N.t(g.mock ? 'matches.practice' : 'matches.real')}`);
  parts.push(v ? `${I18N.t('matches.day', { n: v.day || 0 })} · ${window.WWContentLocale.phase(v.phase, PHASE_LABEL, I18N.getLocale())}` : I18N.t('matches.diskHint'));
  const at = window.WWContentLocale.date(g.savedAt, I18N.getLocale());
  if (at) parts.push(I18N.t('matches.saved', { date: at }));
  return parts.join(' · ');
}

function bindResumeMeta(handle, view) {
  I18N.bind($('#m-resume-meta'), 'profile.text', () => ({ text: [
    I18N.profileName({ id: handle.ownerProfileId, nickname: handle.ownerNickname, englishName: handle.ownerEnglishName }), resumeMetaText(handle, view),
    !view.inMemory ? I18N.t('matches.diskHint') : '',
  ].filter(Boolean).join(' · ') }));
}
function localizedSessionError(error) {
  return error?.errorCode ? I18N.errorMessage({ errorCode: error.errorCode, error: error.message }, error.status)
    : I18N.displayText(error?.message, 'common.unknownError');
}

async function resumeGame() {
  if (!state.resume || state.resuming) return;
  state.resuming = true;
  try {
    const recoveryWizard = state.resume.recoveryWizard;
    const acknowledge = next => recoveryWizard?.acknowledgeRecovered({ explicit: true, gameId: next.gameId, ownerProfileId: next.ownerProfileId });
    if (state.resume.needsStart) {
      const handle = state.resume.handle;
      const next = await window.SessionModel.prepareStart(api, handle, state.profileId, confirmForeignOwnerM, {
        beforeStart: candidate => window.WWGameDraft.writeHandle(localStorage, 'mww_current', candidate),
      });
      if (!next) return;
      window.WWGameDraft.writeHandle(localStorage, 'mww_current', next);
      acknowledge(next); recoveryWizard?.finalizeCreated(); state.game = next; enterGame(); return;
    }
    const next = await window.SessionModel.prepare(api, state.resume.handle, state.profileId, confirmForeignOwnerM);
    if (!next) return;
    acknowledge(next);
    next.savedAt = Date.now();
    state.resume = { handle: next };
    state.game = next;
    window.WWGameDraft.writeHandle(localStorage, 'mww_current', next);
    recoveryWizard?.finalizeCreated();
    enterGame();
  } catch (e) {
    flash(I18N.t('matches.resumeFailed', { error: localizedSessionError(e) }));
  } finally { state.resuming = false; }
}

function confirmForeignOwnerM(handle) {
  const names = () => ({ owner: I18N.profileName({ id: handle.ownerProfileId, nickname: handle.ownerNickname, englishName: handle.ownerEnglishName }),
    current: I18N.profileName(state.profiles.find(p => p.id === state.profileId)) });
  return new Promise((resolve) => {
    let settled = false;
    const body = el('div');
    body.appendChild(ln('p', 'hint', 'matches.ownerExplanation', names));
    const foot = el('div', 'btnrow owner-resume-actions');
    const finish = (proceed, close = true) => { if (settled) return; settled = true; resolve(proceed); if (close) closeSheet(); };
    const sw = lb('btn primary', 'matches.switchOwner', null, names);
    sw.disabled = !state.profiles.some((p) => p.id === handle.ownerProfileId && !p.archivedAt);
    sw.addEventListener('click', () => { onSelectProfile(handle.ownerProfileId); if (state.profileId === handle.ownerProfileId) finish(true); });
    const keep = lb('btn ghost', 'matches.keepCurrent');
    keep.addEventListener('click', () => finish(true));
    const cancel = lb('btn ghost', 'matches.cancelResume');
    cancel.addEventListener('click', () => finish(false));
    foot.append(sw, keep, cancel);
    openSheet(I18N.t('matches.ownerConfirm'), body, foot, { titleKey: 'matches.ownerConfirm', onTeardown: () => finish(false, false) });
  });
}

/** 把对局句柄（含保存时间）落回 localStorage；immediate=true 跳过 60s 节流 */
function persistGameHandle(immediate) {
  const g = state.game;
  if (!g || !g.gameId) return;
  const now = Date.now();
  if (!immediate && now - (state.lastHandleWrite || 0) < 60000) return;
  state.lastHandleWrite = now;
  g.savedAt = now;
  try { window.WWGameDraft.writeHandle(localStorage, 'mww_current', g); } catch (_) { /* 隐私模式忽略 */ }
}

// ---------------- 屏3：对局 ----------------
function enterGame() {
  state.timelineReader?.dispose(); state.timelineReader = null;
  state.timelineViewport?.dispose(); state.timelineViewport = null;
  state.displayedEvents = new Map();
  getGameViewSync().invalidate();
  state.nightBroadcastEpoch = (state.nightBroadcastEpoch || 0) + 1; state.nightQueue = []; state.nightPlaying = false;
  state.submitting = false; state.gameLanguageRefreshPending = false;
  $('#m-keys').dataset.task = ''; $('#m-dialog').dataset.task = '';
  persistGameHandle(true);
  showScreen('m-game');
  state.playerAfter = 0; state.roleShown = false; state.roleRevealed = false; state.lastNightStep = null;
  roleRevealController?.cancel();
  state.speakingSeat = 0;
  // FIN-06：进对局默认落在发言页；返回栈压 game 哨兵（返回键→回发言页→离局确认）
  flowPinned = true; flowNewCount = 0; state.voteProgress = null; state.liveSince = null;
  setGameTab('speech');
  const top = backStack[backStack.length - 1];
  if (!top || top.kind !== 'game') trackOverlay('game', () => {});
  // 私人标注 V2（NOTE-04/05）：先读旧 key（迁移的输入，读不到新存储时兜底显示），
  // 再异步拉服务端标注（含旧数据一次性迁移）。拉到后 updateSeats 刷新角标。
  state.anno = { rev: 0, seats: {}, loaded: false, available: false, gameId: state.game.gameId };
  state.annoUndo = null; // 换局不残留撤销快照
  try { state.tags = window.WWGameDraft.readTags(localStorage, 'mww_tags_', state.game.gameId); } catch (_) { state.tags = {}; }
  $('#m-flow').innerHTML = '';
  const mycard = $('#m-mycard');
  if (mycard) mycard.dataset.sig = ''; // 换局强制重画身份牌（sig 相同的旧局残影）
  const paused = $('#m-paused-banner');
  if (paused) { paused.classList.add('hidden'); paused.innerHTML = ''; paused.dataset.sig = ''; }
  startPolling();
  initAnnotations();
}

// ---------------- 局内页签（FIN-06 §10.1：发言 | 玩家 | 笔记） ----------------
function setGameTab(name) {
  state.gameTab = name;
  const game = $('#m-game');
  game.classList.toggle('tab-speech', name === 'speech');
  game.classList.toggle('tab-players', name === 'players');
  game.classList.toggle('tab-notes', name === 'notes');
  // AC-02：页签类与面板显隐必须同一处管理——旧实现只切类，#m-notes-pane 的 hidden
  // 从未摘掉，笔记页签选中后面板仍 display:none（验收实测复现）
  const notes = name === 'notes';
  const board = $('#m-board');
  const pane = $('#m-notes-pane');
  if (board) board.classList.toggle('hidden', notes);
  if (pane) {
    pane.classList.toggle('hidden', !notes);
    pane.setAttribute('aria-hidden', notes ? 'false' : 'true');
  }
  const map = { speech: 'm-tabbtn-speech', players: 'm-tabbtn-players', notes: 'm-tabbtn-notes' };
  for (const [tab, id] of Object.entries(map)) {
    const b = document.getElementById(id);
    if (!b) continue;
    b.classList.toggle('active', tab === name);
    b.setAttribute('aria-selected', tab === name ? 'true' : 'false');
  }
  if (name === 'notes') renderNotesListM(); // 每次进笔记页重读最新标注（保存过/别的窗口改过都能看到）
}

let gameViewSync = null;
function getGameViewSync() {
  if (!gameViewSync) gameViewSync = window.WWViewSync.create({
    getContext: () => ({ gameId: state.game?.gameId || null, playerToken: state.game?.playerToken || null,
      godToken: state.game?.godToken || null, profileId: state.profileId, profileEpoch: getRequestGuard().current().epoch }),
    onStatus: paintGameSync,
  });
  return gameViewSync;
}
function paintGameSync(result) {
  paintActionSync();
  let bar = $('#m-sync-status');
  if (result.kind === 'ready') { if (bar) bar.hidden = true; state.syncErrorShown = false; state.runtimeRecovery = null; return; }
  if (!bar) {
    bar = el('div', 'game-sync-status'); bar.id = 'm-sync-status'; bar.setAttribute('role', 'status'); bar.setAttribute('aria-live', 'polite');
    const text = ln('p', null, 'game.syncNeeded'); const retry = lb('btn ghost', 'game.recheck'); retry.type = 'button';
    retry.addEventListener('click', () => poll({ fresh: true })); bar.append(text, retry); $('#m-game .m-bar').after(bar);
  }
  bar.hidden = false; bar.setAttribute('aria-busy', String(result.kind === 'checking'));
  I18N.bind(bar.querySelector('p'), result.kind === 'checking' ? 'game.syncChecking' : 'game.syncNeeded');
  bar.querySelector('button').disabled = result.kind === 'checking';
  paintRuntimeRecovery();
  if (result.kind === 'failed' && [403, 404].includes(result.error?.status)) void inspectRuntimeRecovery();
  if (result.kind === 'failed' && !state.syncErrorShown) {
    state.syncErrorShown = true; appendSys(`⚠ ${I18N.t('game.pullFailed', { error: I18N.errorMessage(result.error, result.error?.status) })}`);
  }
}
function paintRuntimeRecovery() {
  const bar = $('#m-sync-status');
  if (!bar) return;
  let button = bar.querySelector('.runtime-recover');
  if (!button) { button = lb('btn primary runtime-recover', 'game.restoreFromSave'); button.type = 'button'; button.addEventListener('click', resumeRuntimeGame); bar.appendChild(button); }
  const candidate = state.runtimeRecovery?.handle.gameId === state.game?.gameId ? state.runtimeRecovery : null;
  button.hidden = !candidate; button.disabled = !!state.runtimeRecovering;
  bar.dataset.recovery = String(!!candidate);
  if (candidate) {
    I18N.bind(bar.querySelector('p'), candidate.kind === 'disk' ? 'game.restartAvailable' : 'game.permissionAvailable');
    const key = state.runtimeRecovering ? 'game.resuming' : candidate.kind === 'disk' ? 'game.restoreFromSave' : 'game.refreshSession';
    I18N.bind(button, key); I18N.bind(button, key, undefined, 'aria-label');
  }
}
async function inspectRuntimeRecovery() {
  if (state.runtimeRecoveryCheck || state.runtimeRecovering || !state.game) return;
  const g = state.game, sync = getGameViewSync(), ticket = sync.capture();
  const operation = window.SessionModel.inspectRecovery(api, g);
  state.runtimeRecoveryCheck = operation;
  try {
    const candidate = await operation;
    if (!sync.current(ticket) || !sync.needsSync() || state.runtimeRecovering) return;
    state.runtimeRecovery = candidate; paintRuntimeRecovery();
  } catch (_) { /* Offline or unauthorized: preserve the handle and never start automatically. */ }
  finally { if (state.runtimeRecoveryCheck === operation) state.runtimeRecoveryCheck = null; }
}
async function resumeRuntimeGame() {
  if (state.runtimeRecovering || !state.runtimeRecovery || !state.game) return;
  let active = state.game, profile = state.profileId;
  const sameHandle = () => state.game?.gameId === active.gameId && state.game?.playerToken === active.playerToken && state.game?.godToken === active.godToken;
  const current = () => sameHandle() && state.profileId === profile;
  state.runtimeRecovering = true; paintRuntimeRecovery();
  try {
    if (!confirm(I18N.t('game.restoreConfirm')) || !current()) return;
    window.WWPublicHistoryUI.preserveRecoveredInput(state, sessionStorage, captureDraft().text);
    stopPolling();
    const next = await window.SessionModel.prepare(api, active, profile, async candidate => {
      if (!current()) return false;
      const approved = await confirmForeignOwnerM(candidate);
      if (approved && sameHandle()) profile = state.profileId;
      return approved && current();
    }, { isCurrent: current });
    if (!next || !current()) return;
    prepareGameRebase(); state.game = next; active = next;
    getGameViewSync().invalidate(); state.runtimeRecoveryAwaiting = true;
    try { window.WWGameDraft.writeHandle(localStorage, 'mww_current', next); } catch (_) { flash(I18N.t('notes.storageFailed')); }
    const refreshed = await poll({ fresh: true, recovery: true });
    if (!current()) return;
    if (refreshed.ok) { finishGameRebase(); hint(I18N.t('game.resumed')); }
  } catch (e) {
    if (current()) hint(I18N.t('game.resumeFailed', { error: I18N.errorMessage(e, e.status) }));
  } finally {
    state.runtimeRecovering = false;
    if (current()) { paintRuntimeRecovery(); startPolling(); }
  }
}

function paintActionSync() {
  const box = $('#m-keys');
  if (!box) return;
  const blocked = getGameViewSync().needsSync();
  box.dataset.syncBlocked = String(blocked);
  for (const button of box.querySelectorAll('button')) button.setAttribute('aria-disabled', String(blocked || button.disabled));
}
function startPolling() {
  // M1：停旧 → 建推送 → 否则退回轮询 的顺序判断收在共享模块（两端原本逐字相同的四行）
  window.WWConnectionState.startConnection({ stopPolling, startStream, startFallback: startPollFallback });
}
function startPollFallback() {
  if (!window.WWConnectionState.beginFallback(state, poll)) return; // 已在轮询：不叠定时器（与原来同义）
  poll();
}
function stopPolling() {
  getGameViewSync().cancelReads();
  window.WWConnectionState.stopConnection(state, ['stream']);
}

/**
 * SSE 推送：只在服务端有变化时推帧。推送是优化不是依赖——
 * 不支持/被反代缓冲/断流一律回退轮询，手机端照常可玩。
 * 看门狗：40s 既无帧也无心跳才判定连接已死（AC-09：服务端心跳 ≈16s 一次，
 * 旧值 8s 小于一个心跳周期，正常空闲必误降级；40s = 2 个心跳 + 余量，轮询兜底不受影响）。
 */
function startStream() {
  if (!window.WWConnectionState.canStream(state)) return false; // 不支持 SSE / 没有对局（两端原本逐字相同的三行）
  const g = state.game;
  const sync = getGameViewSync(), ticket = sync.captureRead();
  try {
    state.stream = window.WWConnectionState.openStream({
      kind: 'player',
      url: window.WWConnectionState.streamUrl(g.gameId, g.playerToken || g.godToken, state.playerAfter || 0, { displayDelta: true }),
      isCurrent: () => sync.currentRead(ticket),
      onActivity: () => { state.lastStreamAt = Date.now(); },
      onFrame: (kind, v) => {
        if (sync.epochChanged(ticket, 'player', v)) {
          stopStream(); sync.requireEpochSync(ticket); startPollFallback(); return;
        }
        sync.accept(ticket, 'player', v, applyView);
      },
      onEnd: () => { stopStream(); poll(); },
      onError: () => { stopStream(); appendSys(() => I18N.t('game.streamInterrupted')); startPollFallback(); },
    });
    state.lastStreamAt = Date.now();
    state.streamWatchdog = setInterval(() => {
      // M1：判空那一跳收进共享模块；阈值（本端 40s）与降级动作仍留在本端
      window.WWConnectionState.watchdogTick(state, () => Date.now() - (state.lastStreamAt || 0) > 40000, () => {
        stopStream();
        appendSys(() => I18N.t('game.streamSilent'));
        startPollFallback();
      });
    }, 8000);
    return true;
  } catch (_) {
    stopStream();
    return false;
  }
}

function stopStream() {
  window.WWConnectionState.stopStreams(state, ['stream']);
}

function poll(options = {}) {
  if (state.runtimeRecovering && options.recovery !== true) return Promise.resolve({ ok: false, stale: true });
  const g = state.game;
  if (!g) return Promise.resolve({ ok: false, stale: true });
  const sync = getGameViewSync(), ticket = sync.captureRead();
  return sync.read({ fresh: options.fresh === true,
    load: async (signal, current, { full }) => ({ player: await api('GET', window.WWConnectionState.viewUrl(g.gameId, g.playerToken || g.godToken, full ? 0 : state.playerAfter), undefined, { signal }) }),
    onRebase: () => prepareGameRebase(),
    apply: (_, v) => applyView(v),
    onRebaseDone: () => { finishGameRebase(); Promise.resolve().then(() => { if (sync.currentRead(ticket)) startPolling(); }); },
  });
}

function showRecoveredInput() {
  window.WWPublicHistoryUI.showRecoveredInput($('#m-flow'), { state, I18N, ln, lb, sessionStorage, confirm });
}
function prepareGameRebase() {
  const draft = captureDraft(), old = state.view;
  window.WWPublicHistoryUI.preserveRecoveredInput(state, sessionStorage, draft.text);
  state.timelineRecovery = { draft, pending: old?.pending, anchor: window.WWPublicHistoryUI.timelineAnchor($('#m-flow')),
    focused: document.activeElement === $('#m-dialog textarea') };
  getAudioUI().leave();
  state.nightBroadcastEpoch = (state.nightBroadcastEpoch || 0) + 1; state.nightQueue = []; state.nightPlaying = false;
  clearNightWaitM(); state.lastNightStep = null; state.speakingSeat = 0; state.voteProgress = null; state.liveSince = null;
  state.playerAfter = 0; state.view = null; actionState.target = null;
}
function finishGameRebase() {
  const recovery = state.timelineRecovery;
  if (!recovery) return;
  const pending = state.view?.pending;
  const ta = $('#m-dialog textarea');
  if (ta && recovery.draft.text && !(I18N.getLang() === 'en' && /\p{Script=Han}/u.test(recovery.draft.text))
    && pending?.pendingId && pending.pendingId === recovery.pending?.pendingId && pending.task === recovery.pending?.task) {
    if (!ta.value) { ta.value = recovery.draft.text; ta.dispatchEvent(new Event('input', { bubbles: true })); }
    if (recovery.focused) ta.focus({ preventScroll: true });
  }
  showRecoveredInput();
  window.WWPublicHistoryUI.restoreTimelineAnchor($('#m-flow'), recovery.anchor);
  state.timelineRecovery = null; state.runtimeRecoveryAwaiting = false; getAudioUI().ingest(state.view?.events);
}

/** 渲染一份视图。SSE 与轮询共用；事件按 seq 游标过滤，重连重发也不会画两遍。 */
function applyView(v) {
  if (!v) return;
  const previous = state.view;
  v = window.WWPublicHistoryUI.mergeGameDisplays(previous, v);
  // FIN-06 §10.10：切后台/锁屏/切网回前台后，若服务端阶段/任务已推进，
  // 之前选的目标一律作废（不允许沿用过期目标直接提交），动作区按新任务重建。
  if (state.hiddenSnap) {
    const h = state.hiddenSnap;
    state.hiddenSnap = null;
    if ((v.day !== h.day) || (v.phase !== h.phase) || (((v.pending || {}).task) || '') !== h.task) {
      actionState.target = null; // FIX-15：作废即"没选"（此前写 0，与"显式空刀"同值，判空判不出来）
      const keys = $('#m-keys');
      if (keys) keys.dataset.task = ''; // 强制动作区下一次重建（目标作废要可见）
    }
  }
  state.view = v;
  if (state.leaveAskOpen) syncLeaveGamePromptM();
  const rebasing = !!state.timelineRecovery;
  if (!rebasing && !$('#m-game').classList.contains('hidden')) getAudioUI().ingest(v.events);
  const freshFrom = state.playerAfter; // 只有新事件才触发横幅/闪光
  if (state.playerAfter === 0) {
    state.timelineReader?.dispose(); state.timelineReader = null;
    state.timelineViewport?.dispose(); state.timelineViewport = null;
    $('#m-flow').innerHTML = '';
    state.displayedEvents = new Map();
    state.seatNames = {}; for (const p of v.players) state.seatNames[p.seat] = p.name;
    state.speakingSeat = 0;
  }
  if (window.WWTimelineReader && !state.timelineReader && state.displayedEvents.size + v.events.length > window.WWTimelineReader.THRESHOLD) {
    state.timelineReader = window.WWTimelineReader.create($('#m-flow'), {
      I18N, getEvents: () => state.displayedEvents, canShow: e => window.WWTimelineReader.canShow(e, state),
      render: e => {
        const node = renderEventNode(e);
        if (node) { decorateEventReferenceM(node, e); window.WWPublicHistoryUI.decorateGameEvent(e, node, gameDisplayEnvM()); }
        return node;
      },
      onNavigate: follow => { flowPinned = follow; if (follow) flowNewCount = 0; updateToBottomBtn(); state.timelineViewport?.remember(); },
    });
  }
  state.timelineReader?.begin(rebasing ? !!state.timelineRecovery.anchor?.pinned : flowPinned);
  const batch = document.createDocumentFragment();
  const flushBatch = () => { if (batch.firstChild) $('#m-flow').appendChild(batch); };
  for (const e of v.events) {
    if (e.seq <= (freshFrom || 0)) continue; // 幂等：已渲染过的 seq 直接跳过
    // 夜晚播报：服务端已把整夜步骤一次性发来（播报与行动解耦，见 src/engine/flow.js 的 nightPhase），
    // 这里先入队、按固定间隔一条条播 —— 直接渲染的话并发后几条会同时冒出来（用户反馈的"播报变奇怪"）
    if (e.type === 'night_step' && !rebasing) { state.nightQueue = state.nightQueue || []; state.nightQueue.push(e); continue; }
    if (e.type === 'night_step' && rebasing) state.lastNightStep = e.data;
    if (e.type === 'phase') {
      flushBatch(); // A dawn flush must remain after earlier rows, not before a detached batch.
      state.nightOpen = window.WWPhaseLabel.isNightEvent(e);
      if (!state.nightOpen) { clearNightWaitM(); flushNightBroadcastM(); } // 天亮 → 收等待提示，并把没播完的补上
    }
    const node = displayGameEventM(e);
    if (node) {
      batch.appendChild(node);
      // FIN-10 §13.1.3：用户上翻阅读时不拉走视野，改记"N 条新发言"，由「↓ 最新」提示
    }
    if ((node || state.timelineReader?.canShow(e)) && !rebasing && !flowPinned && e.seq > freshFrom && (e.type === 'speech' || e.type === 'system' || e.type === 'night_step')) flowNewCount++;
    feedStage(e, !rebasing && e.seq > freshFrom);
  }
  flushBatch();
  state.timelineReader?.end();
  if (state.nightQueue && state.nightQueue.length) playNightBroadcastM();
  if (v.events.length) state.playerAfter = Math.max(state.playerAfter, ...v.events.map((e) => e.seq));
  if (freshFrom !== 0 && (previous?.publicDisplays !== v.publicDisplays || previous?.publicDisplaysError !== v.publicDisplaysError
    || previous?.privateDisplays !== v.privateDisplays || previous?.privateDisplaysError !== v.privateDisplaysError || previous?.privateDisplayScope !== v.privateDisplayScope)) window.WWPublicHistoryUI.refreshGameDisplays($('#m-flow'), gameDisplayEnvM(), previous);
  updateLive(v);
  updateHeader(v);
  updateSeats(v);
  renderMyCard(v);
  updateActionbar(v);
  updatePausedBanner(v);
  updateMemoryChip(v);
  maybeShowRole(v);
  persistGameHandle(false); // 节流落"保存时间"：首页继续上局卡显示最近保存点
  paintActionSync();
  if (freshFrom === 0 && !rebasing) showRecoveredInput();
  if (state.runtimeRecoveryAwaiting && v.observation?.fullHistory === true) finishGameRebase();
  // Header/actions/role overlays change the pane height. Follow only after the final layout,
  // otherwise its first queued scroll event can be misread as a user leaving the latest record.
  scrollFlow(false);
  if (window.WWTimelineReader && !state.timelineViewport) state.timelineViewport = window.WWTimelineReader.watchViewport($('#m-flow'), {
    isFollowing: () => flowPinned && (!state.timelineReader || state.timelineReader.atLatest()),
    onRestore: follow => { flowPinned = follow; updateToBottomBtn(); },
  });
  state.timelineViewport?.remember();
}

/** 夜晚播报播放器（手机端）：与桌面端同一套节奏，只是等待提示挂在自己的节点上。
 *  间隔 12 秒：用户要求 10~30 秒之间并让总播报时长**短于**夜里真实行动时长
 *  （6~8 步 × 12 秒 ≈ 72~96 秒，而真实一夜通常 2~5 分钟），所以选 12 秒。 */
const NIGHT_BROADCAST_GAP_M = 12000;

function clearNightWaitM() {
  const w = document.getElementById('m-night-wait');
  if (w) w.remove();
}

function showNightWaitM() {
  if (document.getElementById('m-night-wait')) return;
  const node = ln('div', 'msg event', 'game.waitNight');
  node.id = 'm-night-wait';
  const flow = document.getElementById('m-flow');
  if (!flow) return;
  flow.appendChild(node);
  scrollFlow(false);
}

/** 天亮时把还没播完的夜间播报立刻补齐（与桌面端同一套保险逻辑） */
function flushNightBroadcastM() {
  if (!state.nightQueue || !state.nightQueue.length) return;
  const flow = document.getElementById('m-flow');
  for (const e of state.nightQueue) {
    state.lastNightStep = e.data;
    const node = displayGameEventM(e);
    if (node && flow) flow.appendChild(node);
  }
  state.nightQueue = [];
  if (state.view) updateHeader(state.view);
  clearNightWaitM();
  scrollFlow(false);
}

async function playNightBroadcastM() {
  if (state.nightPlaying) return;
  const epoch = state.nightBroadcastEpoch || 0;
  state.nightPlaying = true;
  const flow = document.getElementById('m-flow');
  while (state.nightQueue && state.nightQueue.length) {
    const e = state.nightQueue.shift();
    state.lastNightStep = e.data; // 仅记录固定流程的播报位置，不表示真实行动进度
    if (state.view) updateHeader(state.view);
    clearNightWaitM();
    const node = displayGameEventM(e);
    if (node && flow) flow.appendChild(node);
    scrollFlow(false);
    await new Promise((r) => setTimeout(r, NIGHT_BROADCAST_GAP_M));
    if ((state.nightBroadcastEpoch || 0) !== epoch) return;
  }
  state.nightPlaying = false;
  if (state.nightOpen) showNightWaitM(); // 播报结束不代表行动结束；不猜测当前在等待谁
}

/**
 * 暂停原因只取可证分类。恢复是显式事务；回复未知时仅提供只读检查。
 */
function updatePausedBanner(v) {
  const box = $('#m-paused-banner');
  if (!box) return;
  const p = v && v.paused;
  if (!p) {
    if (!box.classList.contains('hidden')) { box.classList.add('hidden'); box.innerHTML = ''; box.dataset.sig = ''; }
    return;
  }
  const busy = !!state.pausedResumeOperation && state.pausedResumeOperation.gameId === state.game?.gameId;
  const checking = !!state.pausedResumeUncertain && state.pausedResumeUncertain.gameId === state.game?.gameId;
  const sig = JSON.stringify([p.kind, p.code, p.message, p.at, p.nextFlushTime, I18N.getLocale(), busy, checking]);
  if (box.dataset.sig === sig) return; // 1.2s 轮询：内容未变不重建 DOM
  box.dataset.sig = sig;
  const notice = window.WWGameLocale.pauseNotice(p, I18N.getLocale());
  const title = notice.title;
  const when = notice.hint + (notice.category === 'quota' && p.nextFlushTime ? ` ${I18N.t('game.resetAt', { time: I18N.displayText(String(p.nextFlushTime)) })}` : '');
  box.setAttribute('aria-busy', String(!!busy));
  box.classList.remove('hidden');
  box.innerHTML =
    `<div class="pb-content">` +
    `<div class="pb-title">${escapeHtml(I18N.t('game.paused'))}</div>` +
    `<div class="pb-msg">${escapeHtml(title)}</div>` +
    `<div class="pb-hint">${escapeHtml(I18N.t(checking ? 'game.resumeUnknown' : notice.storage ? 'game.historyKept' : 'game.progressRetained'))}</div>` +
    `<details class="pb-details"><summary>${escapeHtml(I18N.t('game.pauseDetails'))}</summary>` +
    `<p>${p.code ? `${escapeHtml(I18N.displayText(String(p.code)))}: ` : ''}${escapeHtml(I18N.displayText(p.message, 'common.unknownError'))}</p><p>${escapeHtml(when)}</p></details></div>` +
    `<div class="pb-actions">` +
    `<button class="btn primary" id="m-btn-resume-paused"${busy ? ' disabled' : ''}>${icoLabel('resume', I18N.t(busy ? 'game.resuming' : checking ? 'game.resumeCheckOnly' : notice.actionKey))}</button>` +
    `<button class="btn ghost" id="m-btn-terminate-paused">${icoLabel('end', I18N.t('game.terminate'))}</button>` +
    `</div>`;
  $('#m-btn-resume-paused').addEventListener('click', resumePausedGame);
  $('#m-btn-terminate-paused').addEventListener('click', terminateGame);
}

/** 日切反思进度（日切边界后台整理记忆，不阻塞对局） */
function updateMemoryChip(v) {
  const node = $('#m-memory');
  if (!node) return;
  const m = v && v.memory;
  if (!m) { node.classList.add('hidden'); return; }
  node.classList.remove('hidden');
  node.textContent = I18N.t('game.memory', { done: m.done, total: m.total });
}

async function resumePausedGame() {
  const g = state.game;
  if (!g || state.runtimeRecovering || state.pausedResumeOperation || state.returningToLobby) return;
  const sync = getGameViewSync(); let ticket = sync.capture();
  let profile = state.profileId;
  const operation = { gameId: g.gameId }; state.pausedResumeOperation = operation;
  const current = () => state.pausedResumeOperation === operation && sync.current(ticket) && !state.returningToLobby;
  const checking = state.pausedResumeUncertain?.gameId === g.gameId;
  state.runtimeRecovering = true; updatePausedBanner(state.view);
  try {
    const draft = captureDraft();
    if (draft.text) {
      window.WWPublicHistoryUI.preserveRecoveredInput(state, sessionStorage, draft.text);
      if (state.recoveredInput?.storageFailed) throw Object.assign(new Error('Input backup unavailable'), { errorCode: 'game.leaveDraftFailed' });
    }
    stopPolling();
    const result = await window.SessionModel.preparePaused(api, g, profile, async candidate => {
      if (!current()) return false;
      const approved = await confirmForeignOwnerM(candidate);
      if (approved && state.pausedResumeOperation === operation && state.game?.gameId === g.gameId && !state.returningToLobby) {
        profile = state.profileId; ticket = sync.capture();
      }
      return approved && current();
    }, { isCurrent: current, checkOnly: !!checking, beforeResume: next => next.mock || confirm(I18N.t('game.pausedResumeConfirm')) });
    if (!result || !current()) return;
    state.pausedResumeUncertain = null;
    prepareGameRebase(); state.game = result.handle; sync.invalidate();
    ticket = sync.capture();
    state.runtimeRecoveryAwaiting = true;
    try { window.WWGameDraft.writeHandle(localStorage, 'mww_current', state.game); } catch (_) { flash(I18N.t('notes.storageFailed')); }
    const refreshed = await poll({ fresh: true, recovery: true });
    if (!current()) return;
    if (refreshed.ok) { finishGameRebase(); hint(I18N.t(state.view?.paused ? 'game.stillPaused' : 'game.resumed')); }
    else hint(I18N.t('game.resumeAwaiting'));
  } catch (e) {
    if (!current()) return;
    if (e.errorCode === 'SESSION_RESUME_UNCERTAIN') state.pausedResumeUncertain = { gameId: g.gameId, epoch: e.resumeEpoch };
    hint(e.errorCode === 'game.leaveDraftFailed' ? I18N.t(e.errorCode) : I18N.t('game.resumeFailed', { error: I18N.errorMessage(e, e.status) }));
  } finally {
    const live = current();
    if (state.pausedResumeOperation === operation) { state.pausedResumeOperation = null; state.runtimeRecovering = false; }
    if (live) { updatePausedBanner(state.view); startPolling(); }
  }
}

/**
 * 流程区滚动：force=true 强制贴底。
 * ⚠ 不能用"离底部距离"判断是否跟随：轮询一次可能新增几百像素（一段长发言），
 * 距离法会当场判定"用户已经上翻"从而永久停止跟随（实测过：内容停在上面，
 * 底部浮出「↓ 最新」而其实没人滚动过）。所以显式记一个跟随状态，
 * 只有**用户自己**滚动时才可能取消跟随。
 */
let flowPinned = true;
let flowSelfScroll = false;
let flowNewCount = 0; // 上翻期间新增的发言条数（FIN-10：不拉走视野，改提示）
function scrollFlow(force) {
  const s = $('#m-flow');
  if (!s) return;
  if (force) { flowPinned = true; flowNewCount = 0; state.timelineReader?.latest(); }
  if (flowPinned) {
    flowSelfScroll = true;
    const behavior = s.style?.scrollBehavior;
    try { if (s.style) s.style.scrollBehavior = 'auto'; s.scrollTop = s.scrollHeight; }
    finally { if (s.style) s.style.scrollBehavior = behavior; }
    flowSelfScroll = false;
  }
  updateToBottomBtn();
  state.timelineViewport?.remember();
}
function onFlowScroll() {
  if (flowSelfScroll) return; // 程序自己滚的不算用户操作
  if (state.timelineViewport?.isResizing()) return; // Restore the pre-layout anchor before deciding whether the reader followed.
  const s = $('#m-flow');
  if (!s) return;
  const pinned = s.scrollHeight - s.scrollTop - s.clientHeight < 60 && (!state.timelineReader || state.timelineReader.atLatest());
  if (pinned) flowNewCount = 0; // 回到底部：未读清零
  flowPinned = pinned;
  state.timelineReader?.setFollowing(pinned);
  updateToBottomBtn();
  state.timelineViewport?.remember(); // Showing the Latest row itself changes the scrollport height.
}
/** 往上翻历史时浮出「↓ 最新 / ↓ N 条新发言」：信息滚出视野后必须有一条随时回到底部的路 */
function updateToBottomBtn() {
  const b = $('#m-to-bottom');
  if (!b) return;
  b.classList.toggle('hidden', flowPinned && (!state.timelineReader || state.timelineReader.atLatest()));
  const label = flowNewCount > 0 ? `↓ <span class="newcnt">${escapeHtml(I18N.t('game.newSpeech', { n: flowNewCount }))}</span>` : `↓ ${I18N.t('game.latest')}`;
  if (b.dataset.label !== label) { b.dataset.label = label; b.innerHTML = label; }
}
function appendSys(text) { $('#m-flow').appendChild(typeof text === 'function' ? ln('div', 'sysline', 'profile.text', () => ({ text: text() })) : el('div', 'sysline', text)); scrollFlow(false); }

/** Cache only the authorized events actually released by the night presentation queue. */
function displayGameEventM(e) {
  if (!state.displayedEvents) state.displayedEvents = new Map();
  state.displayedEvents.set(e.seq, e);
  if (state.timelineReader) {
    if (!state.timelineReader.inBatch() && !flowPinned && state.timelineReader.canShow(e)) flowNewCount++;
    state.timelineReader.changed(); return null;
  }
  const node = renderEventNode(e);
  if (node) {
    decorateEventReferenceM(node, e);
    if (state.view?.publicDisplays?.[e.seq] || state.view?.privateDisplays?.[e.seq]) window.WWPublicHistoryUI.decorateGameEvent(e, node, gameDisplayEnvM());
  }
  return node;
}
function decorateEventReferenceM(node, event) {
  node.dataset.eventSeq = String(event.seq);
  if ((['speech', 'wolf_propose', 'ai_reasoning'].includes(event.type) || state.view?.privateDisplays?.[event.seq]) && Number.isInteger(event.seq)) {
    const meta = node.querySelector('.meta');
    if (meta) meta.appendChild(ln('span', 'event-reference', 'notes.eventRef', { n: event.seq }));
  }
}
function renderEnglishGameEvent(e, view) {
  const d = e.data || {}, priv = Array.isArray(e.visibleTo) || e.visibleTo === 'god';
  const text = window.WWGameLocale.event({ ...view, roles: state.meta.roles }, e, I18N.getLocale());
  if (text === null) return null;
  if (e.type === 'speech' || e.type === 'wolf_propose') {
    const context = { wolf: 'Wolf chat', lastwords: 'Last words', sheriff: 'Campaign', pk: 'Runoff' }[d.context || (e.type === 'wolf_propose' ? 'wolf' : '')] || '';
    const node = el('div', `msg ${priv ? 'private' : ''} ${context === 'Wolf chat' ? 'wolf' : ''} ${isMine(e) ? 'mine' : ''}`);
    node.appendChild(el('div', 'meta', `<span class="who">${seatLabel(e.actor)}</span> ${escapeHtml(context)}`));
    node.appendChild(elText('div', 'game-event-body', text));
    if (e.type === 'wolf_propose' && d.target) node.appendChild(elText('div', 'hint', `Suggested attack: Seat ${d.target}`));
    return node;
  }
  if (e.type === 'ai_reasoning') {
    const node = el('div', 'msg private');
    node.appendChild(elText('div', 'meta', window.WWGameLocale.seatName(e.actor, null, I18N.getLocale()) + ' · Private reasoning'));
    node.appendChild(elText('div', 'game-event-body', window.WWGameLocale.sourceText(d.text, I18N.getLocale())));
    return node;
  }
  if (e.type === 'system' && priv && view.privateDisplays?.[e.seq]) {
    const node = el('div', 'msg private');
    node.appendChild(ln('div', 'meta', 'history.privateRecord'));
    node.appendChild(elText('div', 'game-event-body', text));
    return node;
  }
  const cls = e.type === 'phase' || e.type === 'game_over' ? `banner ${window.WWPhaseLabel.isNightEvent(e) || d.winner === 'wolf' ? 'night' : ''}`
    : e.type === 'system' || e.type === 'ai_status' || e.type === 'direction' ? 'sysline'
      : `msg ${priv ? 'private' : 'event'} ${['wolf_kill', 'wolf_kill_vote', 'teammates'].includes(e.type) ? 'wolf' : ''} ${['duel', 'explode', 'shoot'].includes(e.type) ? 'red' : ''}`;
  return elText('div', cls, text);
}
function renderEventNode(e) {
  if (state.view?.me && Array.isArray(e.visibleTo) && state.roleRevealed === false && !state.view.finished) return null;
  if (I18N.getLang() === 'en') return renderEnglishGameEvent(e, state.view || {});
  const d = e.data || {};
  const priv = Array.isArray(e.visibleTo);
  switch (e.type) {
    case 'phase': { const night = window.WWPhaseLabel.isNightEvent(e); return el('div', `banner ${night ? 'night' : ''}`, d.title || ''); }
    case 'night_step': return el('div', 'msg event', `🕯 ${escapeHtml(window.WWGameLocale.nightSequence(d, I18N.getLocale()))}`);
    case 'system': return el('div', 'sysline', escapeHtml(e.text || d.text || ''));
    case 'ai_status': return elText('div', 'sysline', d.message || '模型响应异常，本次已使用规则兜底行动。');
    case 'deaths': {
      const ds = d.deaths || [];
      const rules = state.view && state.view.rules;
      const showCause = !rules || rules.revealOnDeath !== false; // 暗牌局只报死亡不报死因
      return el('div', `msg event ${ds.length ? 'red' : 'green'}`, ds.length
        ? `天亮了。昨夜死亡：${ds.map((x) => `${x.seat}号${showCause ? `（${causeLabel(x.cause)}）` : ''}`).join('、')}。`
        : '天亮了。昨夜是平安夜，无人死亡。');
    }
    case 'speech': {
      const tag = { wolf: '🔒 狼聊', lastwords: '🕯 遗言', sheriff: '🎩 警上', pk: '⚔ PK' }[d.context] || '';
      const mine = isMine(e);
      // 统一左对齐、靠颜色区分'我说的'（旧版是 AI 左/我右，窄列上白扔一半宽度）
      const m = el('div', `msg ${d.context === 'wolf' ? 'wolf' : ''} ${priv ? 'private' : ''} ${mine ? 'mine' : ''}`);
      m.appendChild(el('div', 'meta', `<span class="who">${seatLabel(e.actor)}</span> ${tag}`));
      m.appendChild(el('div', 'game-event-body', escapeHtml(d.text || '')));
      return m;
    }
    case 'role_reveal': return el('div', 'msg event', `${seatLabel(d.seat)} 的身份是 ${roleChipHtml(d.role)}`);
    case 'vote_reveal': {
      const detail = (d.votes || []).map((x) => `${x.seat}→${x.target || '弃'}${x.weight !== 1 ? `<small>×${x.weight}</small>` : ''}`).join('，');
      const tally = Object.entries(d.tally || {}).map(([s, n]) => `${s === '0' ? '弃票' : s + '号'}:${n}票`).join('，');
      const curse = d.curseBonus && Object.keys(d.curseBonus).length
        ? `（🐦 ${Object.entries(d.curseBonus).map(([s, bonus]) => s + '号 +' + bonus + '票').join('、')}，乌鸦诅咒）` : '';
      return el('div', 'msg event', `🗳 亮票：${detail}<br><span class="hint">${tally}${curse}</span>`);
    }
    case 'duel': return el('div', 'msg event red', `⚔️ ${seatLabel(e.actor)}（骑士）翻牌发起决斗，指定 ${seatLabel(d.target)}！`);
    case 'sheriff_run': return d.run ? el('div', 'msg event', `🎩 ${seatLabel(e.actor)} 举手，上警竞选警长！`) : null;
    case 'sheriff_elected': return el('div', 'msg event green', `🎩 ${seatLabel(d.seat)} 当选警长！`);
    case 'sheriff_none': return el('div', 'msg event', '本局没有产生警长。');
    case 'explode': return el('div', 'msg event red', `💥 ${seatLabel(e.actor)} 自爆${d.target ? `，带走 ${seatLabel(d.target)}` : '，天黑了'}！`);
    case 'shoot': return d.target ? el('div', 'msg event red', `🔫 ${seatLabel(e.actor)} 开枪带走了 ${seatLabel(d.target)}！`) : el('div', 'msg event', `🔫 ${seatLabel(e.actor)} 没有开枪。`);
    case 'idiot_save': return el('div', 'msg event', `🃏 ${seatLabel(d.seat)} 是白痴，免疫放逐（不可投票）`);
    case 'direction': return el('div', 'sysline', `${seatLabel(d.by)}（警长）决定从 ${d.startSeat} 号开始${d.direction === 'cw' ? '顺时针' : '逆时针'}发言`);
    case 'game_over': {
      if (d.winner === 'none') return el('div', 'banner', `⏹ ${escapeHtml(d.reason || '对局已终止')}`);
      if (d.winner === 'draw') return el('div', 'banner', '🤝 平局（未分胜负）');
      const b = el('div', `banner ${d.winner === 'good' ? '' : 'night'}`, d.winner === 'good' ? '🎉 好人阵营获胜！' : '🐺 狼人阵营获胜！');
      b.style.fontSize = '15px';
      return b;
    }
    case 'deal': { const r = roleInfo(d.role); return el('div', 'msg private', `${isMine(e) ? '🔒 你的身份牌' : `🔒 ${seatLabel(e.actor)} 的身份牌`}：${roleChipHtml(d.role)}<div class="hint" style="margin-top:4px">${r.short}</div>`); }
    case 'teammates': return el('div', 'msg private wolf', `🔒 ${isMine(e) ? '你的' : seatLabel(e.actor) + ' 的'}狼队：${(d.seats || []).map((s) => seatLabel(s)).join('、') || '无'}`);
    case 'wolf_propose': { const sug = d.target ? `（建议刀 ${d.target} 号）` : ''; return el('div', 'msg private wolf', `🔒 ${seatLabel(e.actor)}${d.human ? '（你）' : ''}：${escapeHtml(d.text || '')}<span class="hint">${sug}</span>`); }
    case 'wolf_kill_vote': return el('div', 'msg private wolf', `🔒 ${seatLabel(e.actor)} 投刀：${d.target ? seatLabel(d.target) : '空刀'}`);
    case 'wolf_kill': return el('div', 'msg private wolf', `🔒 狼队决定袭击 ${d.target ? seatLabel(d.target) : '无人（空刀）'}`);
    case 'seer_check': return el('div', 'msg private', `🔒 ${isMine(e) ? '你' : seatLabel(e.actor)}查验 ${seatLabel(d.target)}：${d.isWolf ? '🐺 狼人' : '✅ 好人'}`);
    case 'gargoyle_check': {
      const who = isMine(e) ? '你' : seatLabel(e.actor);
      const roleName = roleInfo(d.role)?.name || d.role;
      return el('div', 'msg private', `🔒 ${who}查验 ${seatLabel(d.target)} 具体身份：${roleName}`);
    }
    case 'gravedigger_info': {
      const who = isMine(e) ? '你' : seatLabel(e.actor);
      const res = d.target ? `${seatLabel(d.target)} 为 ${d.isWolf ? '🐺 狼人阵营' : '✅ 好人阵营'}` : '昨日无玩家被放逐';
      return el('div', 'msg private', `🔒 ${who}（守墓人）验尸得知：${res}`);
    }
    case 'witch_info': return el('div', 'msg private', `🔒 ${isMine(e) ? '今晚被袭击的是' : seatLabel(e.actor) + ' 得知被袭击的是'}：${d.killTarget ? seatLabel(d.killTarget) : '无人'}`);
    case 'witch_action': return el('div', 'msg private', `🔒 ${isMine(e) ? '用药' : seatLabel(e.actor) + ' 用药'}：${d.antidote ? `解药→${seatLabel(d.killTarget)}；` : ''}${d.poison ? `毒药→${seatLabel(d.poison)}` : ''}${!d.antidote && !d.poison ? '空过' : ''}`);
    case 'night_guard': return el('div', 'msg private', `🔒 ${isMine(e) ? '你守护了' : seatLabel(e.actor) + ' 守护了'} ${d.target ? seatLabel(d.target) : '无人（空守）'}`);
    case 'night_dream': return el('div', 'msg private', `🔒 ${isMine(e) ? '你摄梦了' : seatLabel(e.actor) + '（摄梦人）摄梦了'} ${seatLabel(d.target)}${d.consecutive ? ' ⚠️ 连摄两晚，他今夜将死' : ''}`);
    case 'wolfbeauty_charm': return el('div', 'msg private', `🔒 ${isMine(e) ? '你魅惑了' : seatLabel(e.actor) + '（狼美人）魅惑了'} ${seatLabel(d.target)}`);
    case 'crow_curse': return el('div', 'msg private', `🔒 ${isMine(e) ? '你诅咒了' : seatLabel(e.actor) + '（乌鸦）诅咒了'} ${seatLabel(d.target)}（明日+${d.voteBonus ?? state.view?.rules?.crowVoteBonus ?? 0.5}票）`);
    case 'admirer_crush': return el('div', 'msg private', `🔒 ${isMine(e) ? '你暗恋上了' : seatLabel(e.actor) + '（暗恋者）暗恋上了'} ${seatLabel(d.target)}`);
    case 'ai_reasoning': return el('div', 'msg private', `💭 ${seatLabel(e.actor)} 内心独白（${escapeHtml(d.task || '')}）：${escapeHtml((d.text || '').slice(0, 400))}${(d.text || '').length > 400 ? '…' : ''}`);
    case 'vote_cast': return el('div', 'msg private', `🔒 ${isMine(e) ? '你' : seatLabel(e.actor)}投给了 ${d.target ? seatLabel(d.target) : '弃票'}`);
    default: return null;
  }
}
function causeLabel(cause) { return { wolf_kill: '被袭击', poison: '被毒杀', vote_out: '被放逐', shot: '被枪带走', explode_self: '自爆', explode_target: '被自爆带走', dream: '被连摄而亡', dream_follow: '梦随出局', charm_follow: '殉情出局', duel_win: '被决斗出局', duel_fail: '决斗谢罪' }[cause] || cause; }
function roleChipHtml(rid) { const r = roleInfo(rid); return `<span class="role-tag" style="color:${r.color}"><span class="role-coin" data-ww-role="${rid}"></span> ${r.name}</span>`; }

function updateHeader(v) {
  if (state.game) state.game = window.SessionModel.withView(state.game, v);
  const owner = $('#m-owner');
  if (owner) { owner.textContent = I18N.t('game.owner', { name: v.ownerProfileId ? I18N.profileName({ id: v.ownerProfileId, nickname: v.ownerNickname, englishName: v.ownerEnglishName }) : I18N.t('game.unowned') }); owner.title = owner.textContent; }
  $('#m-day').textContent = I18N.t('game.day', { n: v.day });
  $('#m-phase').textContent = window.WWGameLocale.phaseHeader(v, I18N.getLocale(), { roleRevealed: state.roleRevealed, oldLabels: PHASE_LABEL });
  document.body.classList.toggle('m-night', v.phase === 'night');
  document.body.classList.toggle('m-night-terror', v.phase === 'night');
}

// ---------------- 左右两列座位 ----------------
/**
 * 座位按**座位号**稳定排布：左列 1..⌈n/2⌉，右列其余。
 * 旧版是圆桌椭圆 + 以"我"为 6 点位旋转，找号数要在圆上数圈；现在号数顺序与列表一致。
 * 有目标类任务待办时（投票/查验/开枪…），座位直接变成可点选的目标：
 * 点一下即选中（灰红技能键随即变红），不用再去底部找号。
 */
function updateSeats(v) {
  if (!v) return;
  const ps = v.players || [];
  const left = $('#m-seats-l'), right = $('#m-seats-r');
  if (!left || !right) return;
  if (!ps.length) { left.innerHTML = ''; right.innerHTML = ''; left.dataset.roster = ''; right.dataset.roster = ''; return; }
  const roster = ps.map((p) => p.seat).join(',');
  const half = Math.ceil(ps.length / 2);
  // FIN-10 §13.1.1：座位以 seat 为 key 增量更新（发言字块/状态变化不再清空重建全部座位）；
  // 只有开局/换局（人数或座位集合变化）才走全量重建兜底。
  if (left.dataset.roster !== roster || right.dataset.roster !== roster) {
    left.dataset.roster = roster; right.dataset.roster = roster;
    left.innerHTML = ''; right.innerHTML = '';
    const portraits = window.AICast ? window.AICast.assignPortraits(ps) : new Map();
    ps.forEach((p) => {
      const s = el('div', 'srow');
      s.dataset.seat = String(p.seat);
      const ring = el('span', 'num');
      ring.appendChild(el('span', 'seat-index', String(p.seat)));
      if (window.AICast) window.AICast.decorate(ring, portraits.get(p.seat)); // 头像只在创建时画一次
      s.appendChild(ring);
      s.appendChild(el('div', 'nm'));
      s.addEventListener('click', () => {
        // 每次点击取**最新**玩家快照（onSeatTap 语义保留：选目标 / 开笔记 / 查看翻牌）
        const cur = ((state.view || {}).players || []).find((x) => x.seat === p.seat);
        if (cur) onSeatTap(cur);
      });
      (p.seat <= half ? left : right).appendChild(s);
    });
  }
  const mySeat = v.me ? v.me.seat : 0;
  const pick = actionState.needTarget ? new Set(actionState.candidates) : null;
  ps.forEach((p) => {
    const s = (p.seat <= half ? left : right).querySelector(`[data-seat="${p.seat}"]`);
    if (!s) return;
    s.classList.toggle('mine', p.seat === mySeat);
    s.classList.toggle('dead', !p.alive);
    s.classList.toggle('speaking', !!(p.alive && p.seat === state.speakingSeat));
    s.classList.toggle('pickable', !!(pick && p.alive && pick.has(p.seat)));
    s.classList.toggle('picked', actionState.target === p.seat);
    patchSeatBadges(s, p);
    const nm = s.querySelector('.nm');
    const name = window.WWGameLocale.playerName(p, I18N.getLocale());
    if (nm && nm.textContent !== name) nm.textContent = name; // display fallback never becomes stored player.name
  });
}

/** 座位角标增量同步：警徽 / 翻牌真身 / 我的标注摘要 / 旧格式兜底标记。签名不变不动 DOM。 */
function patchSeatBadges(s, p) {
  const revealed = !!(p.role && p.revealed);
  const sum = revealed ? '' : (seatTagSummary(p.seat) || '');
  const legacy = (!revealed && !sum && state.tags[p.seat] && roleInfo(state.tags[p.seat])) ? state.tags[p.seat] : null;
  const sig = `${p.isSheriff ? 1 : 0}|${revealed ? p.role : ''}|${sum}|${legacy || ''}`;
  if (s.dataset.badges === sig) return;
  s.dataset.badges = sig;
  const nm = s.querySelector('.nm');
  for (const old of [...s.querySelectorAll('.b, .tag-pill')]) old.remove();
  const put = (node) => { if (nm) s.insertBefore(node, nm); else s.appendChild(node); };
  if (p.isSheriff) put(el('span', 'b', '👑'));
  if (revealed) {
    const rr = roleInfo(p.role);
    const rc = el('span', 'b l role-coin', '');
    rc.setAttribute('data-role', p.role);
    rc.title = rr.name;
    rc.style.color = rr.color;
    put(rc);
  } else if (sum) {
    // 我的标注角标（NOTE-04）：倾向中文 · 首个候选身份 emoji+名。真身公开后由真身覆盖。
    const pill = el('span', 'tag-pill', ico('tag') + escapeHtml(sum));
    pill.title = I18N.t('game.noteSummary');
    put(pill);
  } else if (legacy) {
    // 旧格式兜底（无归属档案的旧局尚未迁移成功时）：保留旧 🏷 显示
    const b = el('span', 'b l', ico('tag'));
    b.style.color = roleInfo(legacy).color;
    put(b);
  }
}

// ---------------- 笔记页（FIN-06 §10.3）：全部座位标注列表 + 点击编辑 ----------------
// 复用桌面 renderNotesList 的语义（同一套 anno 数据与 seatTagSummary 摘要），布局按手机自实现：
// 全部座位各占一行（行高 ≥56），有笔记的排前面显示摘要，点任意一行进 openTagModal 底部弹层。
let privateNotesUIM = null;
function getPrivateNotesUIM() {
  if (!privateNotesUIM) privateNotesUIM = window.WWPrivateNotesUI.create({ state, I18N, el, elText, ln, lb, document, confirm,
    api: (...args) => api(...args), flash, updateSeats: view => updateSeats(view), renderNotesList: () => renderNotesListM(),
    possibleRolesFor, roleInfo, sessionStorage, localStorage, WWIcons: window.WWIcons,
    GameLocale: window.WWGameLocale, GameDraft: window.WWGameDraft, DraftStore: window.WWDraftStore,
    model: window.WWAnnotationsModel, legacyPrefix: 'mww_tags_', errorId: 'm-anno-err',
    closeSheet, openSheet, closeModalTop, openModal, replaceModal: () => { overlayReplaceNext = true; closeModalDom(); },
  });
  return privateNotesUIM;
}


function noteDisplayTextM(seat, original) {
  return getPrivateNotesUIM().displayText(seat, original);
}

/** A separate display editor, never an original-note editor. All late work is bound to this owner/game/modal. */
function openNoteTranslationM(seat) {
  return getPrivateNotesUIM().openTranslation(seat);
}



function undoAnnotationM(undo, button) {
  return getPrivateNotesUIM().undo(undo, button);
}

function renderNotesListM() {
  const box = $('#m-notes-list');
  if (!box) return;
  box.innerHTML = '';
  const v = state.view;
  if (!state.anno || !state.anno.loaded) { box.appendChild(ln('p', 'hint', 'notes.loading')); return; }
  if (!v || !(v.players || []).length) { box.appendChild(ln('p', 'hint', 'notes.noGame')); return; }
  // 最近一次笔记撤销（§11 行11）：独立于游戏行动撤销；仅记录最近一次
  if (state.annoUndo && state.annoUndo.seat != null) {
    const u = el('div', 'm-note-undo');
    const undo = state.annoUndo;
    u.appendChild(ln('span', 'hint', 'notes.changed', { seat: undo.seat }));
    const ub = lb('btn ghost small', 'notes.undo', 'undo');
    ub.disabled = !!state.anno.busy;
    ub.addEventListener('click', () => undoAnnotationM(undo, ub));
    u.appendChild(ub);
    box.appendChild(u);
  }
  let hasAny = false;
  for (const p of [...v.players].sort((a, b) => a.seat - b.seat)) {
    const a = (state.anno.seats || {})[p.seat];
    const display = state.anno.noteDisplays?.[p.seat];
    const has = !!(display?.translation || a && (a.leaning !== 'neutral' || (a.candidateRoleIds || []).length || a.claimedRoleId || a.note));
    if (has) hasAny = true;
    const row = el('button', 'm-note-row' + (has ? '' : ' empty') + (p.alive ? '' : ' dead'));
    row.dataset.seat = String(p.seat);
    row.type = 'button';
    row.appendChild(el('span', 'n-num', String(p.seat)));
    const main = el('div', 'n-main');
    main.appendChild(ln('div', 'n-name', 'profile.text', () => ({ text: `${window.WWGameLocale.seatName(p.seat, p.name, I18N.getLocale(), p.englishName)}${p.alive ? '' : ' · ' + I18N.t('game.dead')}` })));
    const known = window.WWPrivateNotesUI.knownRole(v, p, state.roleRevealed);
    main.appendChild(ln('div', 'n-sum anno-layer-system', known && p.seat === v.me?.seat ? 'notes.ownRole' : 'notes.system', () => ({ role: known ? roleInfo(known).name : I18N.t('notes.unknown') })));
    if (a?.claimedRoleId) main.appendChild(ln('div', 'n-sum anno-layer-claim', 'notes.claim', () => ({ role: roleInfo(a.claimedRoleId).name })));
    if (a?.candidateRoleIds?.length) main.appendChild(ln('div', 'n-sum anno-layer-guess', 'notes.guess', () => ({ roles: a.candidateRoleIds.map(rid => roleInfo(rid).name).join(' / ') })));
    main.appendChild(ln('div', 'n-sum', has ? 'profile.text' : 'notes.noNote', () => ({ text: seatTagSummary(p.seat) || I18N.t('notes.hasNote') })));
    if (a?.note) main.appendChild(ln('div', 'n-note', 'profile.text', () => ({ text: noteDisplayTextM(p.seat, a.note) })));
    else if (display?.translation) main.appendChild(ln('div', 'n-note', 'translation.removedShort'));
    row.appendChild(main);
    row.appendChild(ln('span', 'n-edit', 'notes.edit'));
    row.addEventListener('click', () => openTagModal(p.seat));
    const item = el('div', 'm-note-entry'); item.setAttribute('role', 'listitem'); item.appendChild(row);
    if (/\p{Script=Han}/u.test(a?.note || '') || display?.translation) {
      const button = lb('btn ghost small m-note-translation-link', !a?.note && display?.translation ? 'translation.preserved' : !display?.translation ? 'translation.add' : display.status === 'stale' ? 'translation.review' : 'translation.edit');
      button.addEventListener('click', () => openNoteTranslationM(p.seat)); item.appendChild(button);
    }
    box.appendChild(item);
  }
  if (!hasAny) {
    const tip = ln('p', 'hint', 'notes.empty');
    tip.style.marginTop = 'var(--sp-2)';
    box.appendChild(tip);
  }
}

/** 点座位：有待选目标就当选择器用，否则开笔记（记可能的身份） */
function onSeatTap(p) {
  const v = state.view;
  if (actionState.needTarget) {
    if (actionState.candidates.includes(p.seat)) {
      setTarget(p.seat);
      updateSeats(v);
    } else {
      flash(I18N.t('game.targetIllegal', { seat: p.seat }));
    }
    return;
  }
  if (v && v.me && p.alive && !p.revealed && p.seat !== v.me.seat) openTagModal(p.seat);
  else if (p.role && p.revealed) openInspect(p.role);
}

/** 选中目标：同步座位高亮 + 底部技能键由灰红转红 */
function setTarget(seat) {
  actionState.target = seat;
  const box = $('#m-keys');
  if (box) {
    box.querySelectorAll('.key.seat').forEach((k) => {
      const on = Number(k.dataset.seat) === seat;
      k.classList.toggle('on', on);
      k.classList.toggle('alt', !on);
    });
    const conf = box.querySelector('[data-confirm]');
    if (conf) setKeyEnabled(conf, seat > 0 || !!conf.dataset.allowZero);
  }
  const seatEl = $('#m-dialog-seat');
  if (seatEl) {
    seatEl.textContent = seat ? window.WWGameLocale.seatName(seat, '', I18N.getLocale()) : I18N.t('game.notSelected');
    seatEl.parentElement.dataset.selected = String(seat > 0);
  }
  if (typeof state !== 'undefined' && state?.view?.pending) {
    const ta = typeof document !== 'undefined' ? document.querySelector('#m-dialog textarea') : null;
    const draftStore = typeof getActionDraftStorage === 'function' ? getActionDraftStorage() : null;
    window.WWPublicHistoryUI?.saveActiveActionDraft(state, draftStore, {
      text: ta ? ta.value : '',
      target: seat,
      pending: state.view.pending,
      runVersion: state.view.observation?.epoch
    });
  }
}
window.setTarget = setTarget;

// ---------------- 事件副作用（全屏横幅 / 发言高亮）与"正在发言"节点 ----------------
/**
 * 旧版把最新事件单独渲染进一个"舞台"，长发言被 overflow:hidden 截断。
 * 现在发言与事件正文一律进入中间流程区（唯一的滚动区），这里只做两件事：
 * 全屏横幅（阶段切换等）与"谁在发言"的高亮。
 */
function feedStage(e, fresh) {
  const d = e.data || {};
  const priv = Array.isArray(e.visibleTo);
  switch (e.type) {
    case 'phase': {
      state.speakingSeat = 0;
      const night = window.WWPhaseLabel.isNightEvent(e);
      if (fresh) flash(window.WWGameLocale.phaseTitle(e, I18N.getLocale()), night ? 'night' : 'phase');
      document.body.classList.toggle('m-night-terror', night);
      if (night) {
        if (fresh) triggerNightfallTerrorVFX();
      } else {
        const fog = document.querySelector('.blood-fog-overlay');
        if (fog) fog.remove();
      }
      break;
    }
    case 'speech': {
      if (priv || d.context === 'wolf') break; // 私密/狼聊不进公开流程
      state.speakingSeat = e.actor;
      break;
    }
    case 'vote_reveal':
      state.speakingSeat = 0; // 投票阶段没有发言者
      state.voteProgress = null;
      break;
    // 私密投票的进度（服务端只播报计数，不含任何目标/座位）：
    // 一次放逐投票要串行 8~11 次调用、期间没有任何输出，这里是唯一能让玩家知道"在跑"的信号。
    case 'vote_progress':
      state.voteProgress = d.done < d.total ? { done: d.done, total: d.total, at: Date.now() } : null;
      break;
    case 'deaths': {
      const ds = d.deaths || [];
      if (fresh) flash(I18N.t(ds.length ? 'game.nightDeaths' : 'game.peaceful'), ds.length ? 'red' : 'night');
      break;
    }
    case 'role_reveal':
      if (fresh) flash(I18N.t('game.revealedSeat', { seat: d.seat }), '');
      break;
    case 'duel':
      if (fresh) {
        flash(I18N.t('game.duelFlash'), 'red');
        triggerKnightDuelVFX(e);
      }
      break;
    case 'explode':
      if (fresh) {
        flash(I18N.t('game.explodeFlash'), 'red');
        triggerSkillVFX('explode', { actor: e.actor, target: d.target || 0 });
      }
      break;
    case 'shoot':
      if (fresh && d.target) {
        flash(I18N.t('game.shotFlash'), 'red');
        triggerSkillVFX('shoot', { actor: e.actor, target: d.target });
      }
      break;
    case 'idiot_save':
      if (fresh) triggerSkillVFX('idiot_save', { actor: e.actor });
      break;
    case 'seer_check':
      if (fresh) triggerSkillVFX(d.isWolf ? 'seer_wolf' : 'seer_good', { target: d.target });
      break;
    case 'witch_action':
      if (fresh) {
        if (d.antidote) triggerSkillVFX('witch_heal', { target: d.killTarget });
        else if (d.poison) triggerSkillVFX('witch_poison', { target: d.poison });
      }
      break;
    case 'night_guard':
      if (fresh) triggerSkillVFX('guard', { target: d.target });
      break;
    case 'night_dream':
      if (fresh) triggerSkillVFX(d.consecutive ? 'dream_consecutive' : 'dream_safe', { target: d.target });
      break;
    case 'wolfbeauty_charm':
      if (fresh) triggerSkillVFX('wolfbeauty_charm', { target: d.target });
      break;
    case 'crow_curse':
      if (fresh) triggerSkillVFX('crow_curse', { target: d.target });
      break;
    case 'admirer_crush':
      if (fresh) triggerSkillVFX('admirer_crush', { target: d.target });
      break;
    case 'gargoyle_check':
      if (fresh) triggerSkillVFX('gargoyle_check', { target: d.target, role: d.role });
      break;
    case 'gravedigger_info':
      if (fresh) triggerSkillVFX(d.hasWolf ? 'gravedigger_wolf' : 'gravedigger_good', { count: d.wolfCount });
      break;
    case 'wolf_kill':
      if (fresh && d.target) triggerSkillVFX('wolf_kill', { target: d.target });
      break;
    case 'vote_reveal':
      if (fresh) triggerSkillVFX('villager_vote', { tally: d.tally });
      break;
    case 'system':
      if (fresh && d.code === 'duel_win') {
        triggerSkillVFX('duel_win', { target: d.params?.target });
      } else if (fresh && d.code === 'duel_fail') {
        triggerSkillVFX('duel_fail', { target: d.params?.target });
      }
      break;
    case 'sheriff_elected':
      if (fresh) flash(I18N.t('game.sheriffFlash'), '');
      break;
    case 'game_over': {
      const won = window.WWGameLocale.winner(d.winner, I18N.getLocale());
      if (fresh) flash(won, d.winner === 'wolf' ? 'night' : 'red');
      break;
    }
    default:
      break;
  }
}

/** 流程区底部的"正在发言/正在思考"节点（流式打字）：把漫长的空白等待变成即时反馈。
 *  FIN-10 §13.1.2：流式文本只更新当前节点的文本子节点，秒表只重建 meta 行 —— 不整块重建。 */
function updateLive(v, clockOnly = false) {
  const flow = $('#m-flow');
  if (!flow) return;
  const live = v && v.live && !v.finished && !v.paused ? v.live : null;
  // 私密投票期间没有公开发言（live.public=false），但服务端会播报"已收集几票"——
  // 那是这个阶段唯一能让玩家知道"程序在跑"的信号，不能因为 live 为空就把节点收掉。
  const vpRaw = v && !v.finished && !v.paused ? state.voteProgress : null;
  const vp = vpRaw && vpRaw.done < vpRaw.total ? vpRaw : null; // 收齐即收工，不依赖事件顺序
  window.WWConnectionState.syncLiveClock(state, !!(live || vp) && !$('#m-game').classList.contains('hidden'), () => {
    if (!document.hidden) updateLive(state.view, true);
  });
  let node = $('#m-live');
  if (!live && !vp) { if (node) node.remove(); state.liveSince = null; return; }
  if (!node) {
    node = el('div', 'msg live'); node.id = 'm-live';
    node.appendChild(el('div', 'meta'));
    node.appendChild(el('div', 'live-body'));
  }
  if (node.parentNode !== flow) flow.appendChild(node);
  else if (node !== flow.lastElementChild) flow.appendChild(node); // 始终贴底
  const lp = live ? (v.players || []).find((x) => x.seat === live.seat) : null;
  // SSE 没有增量也继续计时；同座位同任务的新请求由 startedAt 区分。
  const secs = window.WWConnectionState.liveSeconds(state, live, vp && vp.at);
  const countText = live ? ` · ${I18N.t('game.elapsed', { n: secs })}${vp ? ` · ${vp.done}/${vp.total}` : ''}` : I18N.t('game.voteProgress', { done: vp.done, total: vp.total, n: secs });
  if (clockOnly && node) {
    const counter = node.querySelector('[data-live-clock]');
    if (counter) counter.textContent = countText;
    return;
  }
  const meta = node.querySelector('.meta');
  const body = node.querySelector('.live-body');
  if (!live) {
    // 只有投票进度：明确告诉玩家"已经收到几票、等了多久"，而不是让他盯着空白
    const msig = `vp|${vp.done}/${vp.total}|${secs}`;
    delete node.dataset.txt; // A later empty live frame must replace this voting body.
    if (node.dataset.msig !== msig) {
      node.dataset.msig = msig;
      meta.innerHTML = `<span class="hint">… ${escapeHtml(I18N.t('game.collectVotes'))}</span>`;
      body.innerHTML = '';
      const counter = elText('div', 'hint', countText); counter.dataset.liveClock = '';
      body.appendChild(counter);
    }
    return;
  }
  const work = window.WWConnectionState.liveStatus(live, live.public, I18N.getLocale());
  const msig = `${live.seat}|${live.public ? 1 : 0}|${live.public && live.text ? 'say' : work}|${secs}|${vp ? `${vp.done}/${vp.total}` : ''}|${lp ? lp.name : ''}`;
  if (node.dataset.msig !== msig) {
    node.dataset.msig = msig;
    meta.innerHTML = '<span class="who"></span> <span class="hint live-status"></span><span class="hint" data-live-clock></span>';
    meta.querySelector('.who').textContent = window.WWGameLocale.seatName(live.seat, lp?.name, I18N.getLocale(), lp?.englishName);
    meta.querySelector('.live-status').textContent = work;
    meta.querySelector('[data-live-clock]').textContent = countText;
  }
  const displayText = window.WWGameLocale.sourceText(live.text, I18N.getLocale());
  const bodySig = `${work}|${live.public && live.text ? displayText : ''}`;
  if (node.dataset.txt !== bodySig) {
    node.dataset.txt = bodySig;
    body.innerHTML = '';
    if (live.public && live.text) {
      const txt = document.createElement('span');
      txt.className = 'typing-live';
      txt.textContent = displayText; // display only; original content stays unchanged
      body.append(txt, el('span', 'caret'));
    } else {
      body.appendChild(elText('div', 'hint', live.public ? I18N.t('game.speechPending') : work));
    }
  }
}

let flashTimer = null, flashHideTimer = null;
function flash(text, cls, durationMs = 1450) {
  const f = $('#m-flash');
  const cinematic = ['night', 'red', 'phase'].includes(cls);
  const settings = $('#m-settings');
  const inSettings = !cinematic && settings && !settings.classList.contains('hidden');
  if (inSettings) settings.querySelector('.m-head').after(f);
  else document.body.appendChild(f);
  f.className = 'm-flash' + (cls ? ' ' + cls : '') + (cinematic ? '' : ' m-flash-toast') + (inSettings ? ' m-settings-toast' : '');
  f.setAttribute('role', 'status'); f.setAttribute('aria-live', 'polite');
  f.setAttribute('aria-atomic', 'true');
  f.innerHTML = `<div class="flash-txt">${escapeHtml(text)}</div>`;
  clearTimeout(flashTimer); clearTimeout(flashHideTimer);
  flashTimer = setTimeout(() => {
    f.classList.add('fadeout');
    flashHideTimer = setTimeout(() => f.classList.add('hidden'), window.WWPresentation.reducedMotion() ? 0 : 180);
  }, cinematic ? durationMs : Math.max(durationMs, Math.min(6000, 1800 + String(text).length * 45)));
}

function possibleRolesFor(v, seat) {
  const revealedCount = {};
  for (const p of v.players) if (p.role && p.revealed) revealedCount[p.role] = (revealedCount[p.role] || 0) + 1;
  const myRole = v.me ? v.me.role : null;
  const out = [];
  for (const [rid, count] of Object.entries(v.board || {})) {
    let remaining = count - (revealedCount[rid] || 0);
    if (myRole === rid) remaining -= 1;
    if (remaining > 0) out.push(rid);
  }
  return out;
}

// ---------------- 私人标注 V2（NOTE-04/05，与桌面端同一套 API 与语义） ----------------
// 三层信息各司其职：候选身份（我还不确定）、自称身份（TA 说自己是谁）、倾向+把握（我的综合判断）。
// 合法性判断统一走 window.WWAnnotationsModel（web/shared/annotations-model.js，与 Node 侧同一套白名单）；
// 持久化在服务端档案目录（/api/games/:gid/annotations），带 revision 乐观并发；AI 完全不可见。
const AM = () => window.WWAnnotationsModel;

/** 进局初始化：① 旧 mww_tags_<gid>（{seat: roleId}）一次性迁移进新存储；② 拉取本局标注 */
function initAnnotations() {
  return getPrivateNotesUIM().init();
}

/** Private assessment/confidence summary, localized without changing stored annotations. */
function seatTagSummary(seat) {
  const A_ = AM();
  const a = state.anno && state.anno.seats && state.anno.seats[seat];
  if (!a || !A_) return null;
  if ((a.leaning || 'neutral') === 'neutral' && !(a.candidateRoleIds || []).length && !a.claimedRoleId) return null;
  const parts = [];
  if (a.leaning && a.leaning !== 'neutral') parts.push(I18N.t(`notes.lean.${a.leaning}`));
  if (a.confidence) parts.push(I18N.t(`notes.conf.${a.confidence}`));
  return parts.join(' · ') || null;
}

/**
 * 笔记草稿的会话存储钩子（§9.3 :302）：键是 **owner + gameId + seat**。
 * `owner` 用**开局时固化的对局归属**（`state.game.ownerProfileId`），而不是"现在浏览器选中的档案"——
 * 局中允许切到别的档案去看战绩，回来时这个座位的草稿必须还在原地。
 * Shared editor captures this host hook before asynchronous work; bindTo never follows a later profile switch.
 */
state.noteDraftHook = (() => {
  const at = (seat) => {
    const g = state.game;
    if (!g || !g.gameId) return null; // 没有对局 ⇒ 没有草稿归属，宁可不写也不写到错的键上
    return { ownerProfileId: g.ownerProfileId || null, gameId: g.gameId, seat };
  };
  return {
    at,
    load: (seat) => { const a = at(seat); return a ? window.WWDraftStore.readNoteDraft(sessionStorage, a) : null; },
    save: (seat, draft) => { const a = at(seat); if (a) window.WWDraftStore.writeNoteDraft(sessionStorage, a, draft); },
    clear: (seat) => { const a = at(seat); if (a) window.WWDraftStore.clearNoteDraft(sessionStorage, a); },
    bindTo: (seat) => {
      const address = at(seat);
      return { load: () => address ? window.WWDraftStore.readNoteDraft(sessionStorage, address) : null,
        save: (_, draft) => address ? window.WWDraftStore.writeNoteDraft(sessionStorage, address, draft) : false,
        clear: () => address ? window.WWDraftStore.clearNoteDraft(sessionStorage, address) : false };
    },
  };
})();


/** 标注编辑器（NOTE-04）：底部弹层。倾向/把握/候选（≤3）/自称/笔记/依据，保存取消常驻底部 */
function openTagModal(seat) {
  return getPrivateNotesUIM().openEditor(seat);
}

function openModal(inner, options = {}) {
  const root = $('#m-modal');
  const wasOpen = overlayAlive('modal'); // 弹窗换弹窗（齿轮→设置/确认）：同一层换内容，返回深度不变
  if (!wasOpen) modalReturnFocus = document.activeElement;
  runModalTeardown();
  root.innerHTML = '';
  const mask = el('div', 'modal-mask m-modal');
  const modal = el('div', 'modal');
  // ⚠ 不能把调用方给的容器整包塞进去：那样 .mhead/.mbody 会变成"孙子"，
  // flex 约束（.modal 的 max-height + .mbody 的 min-height:0）传不到正文，
  // 正文就被内容撑到真实高度（规则书实测 11192px）且滚不动。
  // 因此只要是"无类名的普通容器"，就把它的孩子直接挂到 .modal 下。
  if (inner && !inner.className && inner.children.length) {
    while (inner.firstChild) modal.appendChild(inner.firstChild);
  } else {
    modal.appendChild(inner);
  }
  modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true');
  const heading = modal.querySelector('h2, h3');
  if (heading) { heading.id = 'm-modal-title'; heading.tabIndex = -1; modal.setAttribute('aria-labelledby', heading.id); }
  // A child dialog must not let keyboard focus reach its still-open parent sheet.
  const parentSheet = $('#m-sheet'), wasInert = parentSheet.inert;
  parentSheet.inert = true;
  modal.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return;
    const items = [...modal.querySelectorAll('button, input, textarea, select, a[href], [tabindex]')]
      .filter(node => !node.disabled && node.tabIndex >= 0 && node.getClientRects().length && !node.closest('[hidden]'));
    const first = items[0], last = items[items.length - 1];
    if (!first) { event.preventDefault(); heading?.focus(); return; }
    const current = document.activeElement;
    if (event.shiftKey && (current === first || !items.includes(current))) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (current === last || !items.includes(current))) { event.preventDefault(); first.focus(); }
  });
  mask.appendChild(modal);
  mask.addEventListener('click', (e) => { if (e.target === mask) closeModalTop(); });
  root.appendChild(mask);
  modalTeardown = () => { parentSheet.inert = wasInert; options.onTeardown?.(); };
  trackOverlay('modal', closeModalDom, { swapIfOpen: wasOpen, veto: options.vetoClose });
  if (heading) heading.focus({ preventScroll: true });
}

// ---------------- 底部坞：左（身份牌 + 技能键）| 右（对话框） ----------------
let actionState = { target: null, explode: false, withdraw: false, needTarget: false, candidates: [] };

const TASK_LABEL = {
  speech: '轮到你发言', pk_speech: '平票 PK 发言', lastwords: '请留遗言',
  sheriff_speech: '警长竞选演讲', night_guard: '守卫行动', wolf_kill: '狼队投票定刀口',
  seer_check: '预言家查验', sheriff_vote: '警长竞选投票', vote: '放逐投票（互相保密）',
  pk_vote: 'PK 投票', wolf_say: '狼队讨论·轮到你（可跳过）', shoot: '开枪技能',
  badge_pass: '警徽去向', direction: '决定发言方向', sheriff_run: '是否上警', witch: '女巫用药',
  night_dream: '摄梦人·选摄梦对象（连摄两晚同一人则其死亡）',
  wolfbeauty_charm: '狼美人·选魅惑对象（你出局时他殉情）',
  crow_curse: '乌鸦·选诅咒对象（附加票数见本局规则，不可选择列表外玩家）',
  admirer_crush: '暗恋者·暗选心动对象（胜负阵营终身绑定）',
  gargoyle_check: '石像鬼·查验具体身份牌',
  gravedigger_confirm: '守墓人·确认前一日放逐者阵营',
};

/** 需要"点座位选人"的任务 → 确认键文案 / 允许的免选键 / 目标名词（FIX-15 可读提示用） */
const TARGET_TASKS = {
  night_guard: ['确认守护', '空守', '守护对象'],
  night_dream: ['确认摄梦', null, '摄梦对象'],
  wolfbeauty_charm: ['确认魅惑', null, '魅惑对象'],
  crow_curse: ['确认诅咒', null, '诅咒对象'],
  admirer_crush: ['确认心动', null, '暗恋对象'],
  wolf_kill: ['投刀', '空刀', '刀口'],
  seer_check: ['查验', null, '查验对象'],
  vote: ['投票', '弃票', '投票对象'],
  pk_vote: ['投票', '弃票', '投票对象'],
  sheriff_vote: ['投票', '弃票', '投票对象'],
  shoot: ['开枪', '不开枪', '开枪目标'],
  badge_pass: ['移交', '撕毁警徽', '接任警长'],
  gargoyle_check: ['查验', null, '查验目标'],
};

/**
 * 底部坞每 1.2s 会被轮询重刷：只有"任务签名"变化才重建 DOM，
 * 否则正在输入的发言会被清空（踩过一次）。
 */
function updateActionbar(v) {
  const hintBox = $('#m-pending-hint');
  const keys = $('#m-keys');
  const dlg = $('#m-dialog');
  if (!keys || !dlg) return;
  keys.dataset.terminal = v.finished ? 'true' : '';
  if (v.finished) {
    keys.hidden = dlg.hidden = false;
    actionState = { target: null, explode: false, withdraw: false, needTarget: false, candidates: [] };
    const draftStore = typeof getActionDraftStorage === 'function' ? getActionDraftStorage() : null;
    window.WWPublicHistoryUI?.clearActiveActionDraft(state, draftStore);
    hintBox.className = 'pending-hint waiting'; hintBox.textContent = I18N.t('game.finished');
    const sig = `finished:${v.observation?.epoch || ''}:${I18N.getLocale()}`;
    if (keys.dataset.task === sig) return;
    keys.dataset.task = sig; dlg.dataset.task = sig; keys.innerHTML = ''; dlg.innerHTML = '';
    keys.appendChild(keyEl(icoLabel('summary', I18N.t('game.viewSummary')), 'on', () => openSummarySheet()));
    keys.appendChild(keyEl(icoLabel('home', I18N.t('game.lobby')), '', returnToLobbyM));
    if (state.summaryShownFor !== state.game.gameId) {
      state.summaryShownFor = state.game.gameId;
      const ticket = getGameViewSync().capture();
      setTimeout(() => { if (getGameViewSync().current(ticket) && state.view?.finished) openSummarySheet(); }, 600);
    }
    return;
  }
  keys.hidden = dlg.hidden = !!v.paused;
  if (v.paused) {
    hintBox.className = 'pending-hint waiting'; hintBox.textContent = I18N.t('game.pausedHint');
    return; // Keep any draft nodes intact, but expose no stale action or "still thinking" hint.
  }
  const p = v.pending;
  if (v.me && state.roleRevealed === false && !v.finished) {
    if (keys.dataset.task !== 'unrevealed') { keys.innerHTML = ''; dlg.innerHTML = ''; keys.dataset.task = 'unrevealed'; }
    hintBox.textContent = I18N.t('game.revealAria');
    return;
  }

  // ① 狼队讨论：可以插话 / 加轮 / 提前结束
  if (!p && v.wolfTalk && v.wolfTalk.active) {
    const pend = freezePending(v, null);
    const sig = `wt:${v.observation?.epoch || ''}:${v.wolfTalk.round}/${v.wolfTalk.rounds}`;
    if (keys.dataset.task === sig) return;
    keys.dataset.task = sig; dlg.dataset.task = sig;
    keys.innerHTML = ''; dlg.innerHTML = '';
    hintBox.className = 'pending-hint mine';
    hintBox.textContent = I18N.t('game.wolfRound', { round: v.wolfTalk.round, total: v.wolfTalk.rounds });
    const ta = el('textarea'); ta.placeholder = I18N.t('game.interjectPlaceholder');
    const send = keyEl(I18N.t('game.interject'), 'off', () => wolfTalkAction('say', ta.value.trim(), ta, pend));
    send.dataset.confirm = '1';
    ta.addEventListener('input', () => setKeyEnabled(send, ta.value.trim().length > 0));
    // FIN-03：composing 期间 Enter 不发送
    ta.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      if (!send.disabled) send.click();
    });
    dlg.appendChild(ta);
    keys.appendChild(send);
    keys.append(
      keyEl(I18N.t('game.extraRound'), 'alt', () => wolfTalkAction('extra', undefined, undefined, pend)),
      keyEl(I18N.t('game.endTalk'), 'alt', () => wolfTalkAction('end', undefined, undefined, pend))
    );
    return;
  }

  // ② 空档：显示等待文案 + 随时可用的打断技能（自爆 / 决斗）
  if (!p) {
    const sig = `idle:${v.observation?.epoch || ''}:${v.phase}:${canExplodeNow(v) ? 1 : 0}${canDuelNow(v) ? 1 : 0}`;
    hintBox.className = 'pending-hint waiting';
    hintBox.textContent = waitingText(v);
    if (keys.dataset.task === sig) return;
    keys.dataset.task = sig; dlg.dataset.task = sig;
    keys.innerHTML = ''; dlg.innerHTML = '';
    dlg.appendChild(ln('div', 'idle', 'game.idle'));
    mountExplodeBtn(v, keys);
    mountDuelBtn(v, keys);
    return;
  }

  const sig = `task:${v.observation?.epoch || ''}:${p.pendingId}:${p.task}:${JSON.stringify(p.candidates || [])}:${p.canExplode ? 1 : 0}${p.canWithdraw ? 1 : 0}`;
  if (keys.dataset.task === sig) return;
  keys.dataset.task = sig; dlg.dataset.task = sig;
  keys.innerHTML = ''; dlg.innerHTML = '';
  // FIX-15：target 初值 null = "还没选"；0 = "显式放弃"（空刀/空守/弃票，由各自的键写入）。
  // 以前两者都是 0，"没选就提交"无法与"明确放弃"区分，于是未选目标时只能把确认键禁用 ——
  // 点了毫无反应也没有任何文字（玩家不知道自己为什么没投出去）。
  actionState = { target: null, explode: false, withdraw: false, needTarget: false, candidates: (p.candidates || []).slice() };
  buildActionUI(v, p, keys, dlg);
  if (p.task !== 'speech') mountExplodeBtn(v, keys);
  mountDuelBtn(v, keys);
  updateSeats(v); // 目标任务：让左右座位立刻变成可点选状态
}

// ---------------- 骑士随时决斗（白天任意时刻） ----------------
function canDuelNow(v) {
  return !!(v && v.me && v.me.alive && !v.finished && v.me.role === 'knight'
    && !v.pending // 轮到自己操作时不显示打断按钮（引擎正等你的操作，打断不会生效）
    && ['speech', 'vote', 'pk'].includes(v.phase)); // 白天任意时刻，警长竞选不可
}

/** 已排队未生效的打断请求提示（优先级高于普通等待文案） */
function queuedInterruptText(v) {
  const q = v && v.queued;
  if (q && q.explode) return I18N.t('game.explodeQueued', { target: q.explode.target ? I18N.t('game.explodeTarget', { seat: q.explode.target }) : '' });
  if (q && q.duel) return I18N.t('game.duelQueued') + ` (${q.duel.target})`;
  return null;
}

async function confirmDuel(v, pend) {
  const aliveSeats = v.players.filter((p) => p.alive && p.seat !== v.me.seat).map((p) => p.seat);
  const t = Number(window.prompt(I18N.t('game.duelPrompt', { seats: aliveSeats.join(', ') })));
  if (!aliveSeats.includes(t)) return;
  if (!window.confirm(I18N.t('game.duelConfirm', { seat: t }))) return;
  try {
    await submitAuxiliaryAction(pend, 'duel', { target: t });
    if (state.view?.finished || !getGameViewSync().current(pend?.viewTicket)) return;
    $('#m-pending-hint').textContent = I18N.t('game.duelQueued');
  } catch (e) { await afterActionFailure(e, pend); }
}

function mountDuelBtn(v, box) {
  if (!canDuelNow(v) || box.querySelector('.duel-now-btn')) return;
  const b = el('button', 'btn danger duel-now-btn', icoLabel('duel', I18N.t('game.duel')));
  const pend = freezePending(v, null);
  b.addEventListener('click', () => confirmDuel(v, pend));
  box.appendChild(b);
}

// ---------------- 随时自爆（白天任意时刻） ----------------
function canExplodeNow(v) {
  const r = v && v.me && v.me.role && roleInfo(v.me.role);
  return !!(v && v.me && v.me.alive && !v.finished && v.rules && v.rules.allowSelfExplode
    && !v.pending // 轮到自己操作时不显示打断按钮（轮到你发言时请直接勾选"自爆"）
    && ['speech', 'vote', 'pk'].includes(v.phase) && r && r.selfExplode); // 白天任意时刻，警长竞选不可
}

async function confirmExplode(v, pend) {
  let target = 0;
  if (v.me.role === 'whitewolfking') {
    const aliveSeats = v.players.filter((p) => p.alive && p.seat !== v.me.seat).map((p) => p.seat);
    const t = Number(window.prompt(I18N.t('game.explodePrompt', { seats: aliveSeats.join(', ') })));
    if (!aliveSeats.includes(t)) return;
    target = t;
  } else if (!window.confirm(I18N.t('game.explodeConfirm'))) return;
  try {
    await submitAuxiliaryAction(pend, 'explode', { target });
    if (state.view?.finished || !getGameViewSync().current(pend?.viewTicket)) return;
    $('#m-pending-hint').textContent = I18N.t('game.explodeQueued', { target: target ? I18N.t('game.explodeTarget', { seat: target }) : '' });
  } catch (e) { await afterActionFailure(e, pend); }
}

function mountExplodeBtn(v, box) {
  if (!canExplodeNow(v) || box.querySelector('.explode-now-btn')) return;
  const b = el('button', 'btn danger explode-now-btn', icoLabel('explode', I18N.t('game.explode')));
  b.style.flex = '1';
  const pend = freezePending(v, null);
  b.addEventListener('click', () => confirmExplode(v, pend));
  box.appendChild(b);
}

function waitingText(v) {
  const qi = queuedInterruptText(v);
  if (qi) return qi;
  if (v.phase === 'speech') return I18N.t('game.waitSpeech');
  if (v.phase === 'night') return I18N.t('game.waitNight');
  return I18N.t('game.waitPhase', { phase: window.WWContentLocale.phase(v.phase, PHASE_LABEL, I18N.getLocale()) });
}

/** 技能键：kind = on(可用·红) / off(不可用·灰红) / alt(次要但可用·暗红描边) */
function keyEl(label, kind, onClick, opts) {
  const o = opts || {};
  const b = el('button', `key ${kind}`, label);
  if (o.sub) b.appendChild(el('span', 'k-sub', o.sub));
  if (o.seat != null) b.dataset.seat = String(o.seat);
  if (o.confirm) b.dataset.confirm = '1';
  if (kind === 'off') b.disabled = true;
  if (onClick) b.addEventListener('click', onClick);
  return b;
}
/** 技能键可用性切换：灰红 ↔ 红。disabled 与视觉状态一起改，避免"看着能点其实点了没用" */
function setKeyEnabled(btn, on) {
  if (!btn) return;
  btn.classList.toggle('on', on);
  btn.classList.toggle('off', !on);
  btn.disabled = !on;
  btn.setAttribute('aria-disabled', String(!on || getGameViewSync().needsSync()));
}

/**
 * R01：**面板期冻结**的人类动作凭据（手机端）。
 * 只从真实的 view.pending 取值，并在构建底部坞的那一刻取一次；闭包里不再读 state.game。
 */
function freezePending(v, p) {
  return Object.freeze({
    gameId: (state.game && state.game.gameId) || null,
    token: (state.game && state.game.playerToken) || null,
    pendingId: (p && p.pendingId != null) ? p.pendingId : null, // 非等待态为 null，服务端行为不变
    task: (p && p.task) || null,
    viewEpoch: v?.observation?.epoch || null,
    viewTicket: Object.freeze({ ...getGameViewSync().capture(), viewEpoch: v?.observation?.epoch || null }),
  });
}

/** **人类动作的唯一提交路径**（R01 第 1 条）：确认键、技能快捷键、跳过按钮全部走这里 */
async function submitHumanAction(pend, payload) {
  if (state.view?.finished) throw Object.assign(new Error('SESSION_FINISHED'), { errorCode: 'SESSION_FINISHED', local: true });
  const body = { token: (pend && pend.token) || state.game.playerToken, payload };
  if (pend && pend.pendingId != null) body.pendingId = pend.pendingId; // 顶层为主
  const gid = (pend && pend.gameId) || (state.game && state.game.gameId);
  return getGameViewSync().action(pend?.viewTicket, () => api('POST', `/api/games/${gid}/action`, body));
}
function actionPanelCurrent(pend) {
  return !state.view?.finished && getGameViewSync().current(pend?.viewTicket) && state.view?.pending?.pendingId === pend?.pendingId
    && state.view?.pending?.task === pend?.task && (state.view?.observation?.epoch || null) === pend?.viewEpoch;
}
function submitAuxiliaryAction(pend, path, payload) {
  if (state.view?.finished) return Promise.reject(Object.assign(new Error('SESSION_FINISHED'), { errorCode: 'SESSION_FINISHED', local: true }));
  return getGameViewSync().action(pend?.viewTicket, () => api('POST', `/api/games/${pend.gameId}/${path}`, { token: pend.token, ...payload }));
}

function getActionDraftStorage() {
  return window.WWPublicHistoryUI?.getActionDraftStorage(localStorage, sessionStorage) || sessionStorage;
}

/** 失败瞬间抓草稿（已选目标 + 对话框输入），只在任务未变时放回 */
function captureDraft() {
  const ta = document.querySelector('#m-dialog textarea');
  return { target: actionState.target, text: ta ? ta.value : '' };
}
function restoreDraft(d) {
  if (!d) return;
  const ta = document.querySelector('#m-dialog textarea');
  if (ta && d.text) ta.value = d.text;
  if (d.target !== undefined) actionState.target = d.target;
}

/** 失败统一处理（R01 第 3、4 条）：保留草稿 + 刷新任务 + 明确提示；不自动重放、不动后端校验 */
async function afterActionFailure(e, pend) {
  /** 动作错误文案：优先用新 actionErrorMessage；测试替身没有时回退旧实现。 */
  function actionErrorText(error, status) {
    return (I18N.actionErrorMessage || I18N.errorMessage)(error, status);
  }
  const sync = getGameViewSync();
  if (state.view?.finished || !sync.current(pend?.viewTicket)) return;
  if (e?.local) { hint(actionErrorText(e, 0)); return; }
  const status = e && e.status;
  const conflict = status === 409;
  const unknown = !status || status >= 500;
  if (!conflict && !unknown) { hint(`✗ ${actionErrorText(e, status)}`); return; }
  const draft = captureDraft();
  const refreshed = await poll({ fresh: true }); // A pre-submit in-flight read cannot confirm this action.
  if (state.view?.finished || !sync.current(pend.viewTicket)) return;
  const nowTask = (state.view && state.view.pending && state.view.pending.task) || null;
  const same = !!(refreshed.ok && nowTask && pend && nowTask === pend.task && state.view.pending.pendingId === pend.pendingId);
  if (same) restoreDraft(draft);
  hint(`✗ ${actionErrorText(e, status)} ${I18N.t(!refreshed.ok ? 'game.actionUnverified' : conflict ? 'game.actionConflict' : 'game.actionUnknown', { kept: same ? I18N.t('game.inputKept') : '' })}`);
}

async function submitSimple(payload, pend) {
  if (state.submitting) return; // FIN-03：双击只产生一次业务提交
  if (navigator.onLine === false) { hint(I18N.t('game.offline')); return; } // never submit stale offline state
  state.submitting = true;
  const keys = $('#m-keys');
  const busy = keys ? keys.querySelector('[data-confirm]') : null;
  if (busy) { busy.disabled = true; busy.classList.add('m-busy'); } // 处理中保持宽度、吞点击
  try {
    await submitHumanAction(pend, payload);
    if (!actionPanelCurrent(pend)) return;
    const draftStore = typeof getActionDraftStorage === 'function' ? getActionDraftStorage() : null;
    window.WWPublicHistoryUI?.clearActiveActionDraft(state, draftStore, { pendingId: pend.pendingId, task: pend.task });
    $('#m-keys').innerHTML = ''; $('#m-keys').dataset.task = '';
    $('#m-dialog').innerHTML = ''; $('#m-dialog').dataset.task = '';
  } catch (e) {
    // 失败不清输入：既能"签名未变不重建"，也能在刷新任务后由 afterActionFailure 放回草稿
    if (busy) { busy.disabled = false; busy.classList.remove('m-busy'); }
    await afterActionFailure(e, pend);
  } finally {
    if (getGameViewSync().current(pend?.viewTicket)) state.submitting = false;
    if (getGameViewSync().current(pend?.viewTicket) && state.gameLanguageRefreshPending) { state.gameLanguageRefreshPending = false; relocalizeActionbarM(); }
  }
}
async function wolfTalkAction(kind, text, ta, pend) {
  try {
    await submitAuxiliaryAction(pend, 'wolftalk', { kind, text });
    if (state.view?.finished || !getGameViewSync().current(pend?.viewTicket)) return;
    if (kind === 'say' && ta && ta.value.trim() === text) ta.value = '';
    hint(I18N.t('game.sent'));
  } catch (e) { await afterActionFailure(e, pend); }
}
function hint(t) { $('#m-pending-hint').textContent = t; }

/** 板子页试玩开关的样式与文案（P2-b）：真实对局用红字，避免"以为在试玩其实在花钱" */
function syncMockBtn() {
  const b = $('#m-mock-btn');
  if (!b) return;
  // AC-11：模式卡选中态（#m-mock-btn 现为模式卡之一；红字开关已废除）
  // 卡片标签表达选项本身，不把未选中的「试玩」写成「真实对局」。保留标题/说明层级。
  b.classList.toggle('sel', !!state.mock);
  b.setAttribute('aria-checked', state.mock ? 'true' : 'false');
  const rb = document.querySelector('#m-real-btn');
  if (rb) { rb.classList.toggle('sel', !state.mock); rb.setAttribute('aria-checked', state.mock ? 'false' : 'true'); }
}

/**
 * 底部坞组装：
 *   对话框（右侧）= 发言输入 / 任务说明 / 已选目标
 *   技能键（左侧）= 确认与技能开关，**可用为红、不可用为灰红**
 * 目标类任务不再在底部堆一排座位号 —— 直接点左右两列的座位选人（见 onSeatTap）。
 */
function buildActionUI(v, p, keys, dlg) {
  // R01：**面板期冻结**凭据；下面的 simple(...) 与所有技能键闭包全部用它，闭包里不再读 state
  const pend = freezePending(v, p);
  const simple = (payload) => submitSimple(payload, pend);

  const me = v.me || {};
  hint(I18N.t('game.taskHint', { task: window.WWGameLocale.task(p.task, TASK_LABEL, I18N.getLocale()) }));

  // ---------- 发言类：输入框进对话框 ----------
  if (['speech', 'pk_speech', 'lastwords', 'sheriff_speech', 'wolf_say'].includes(p.task)) {
    const ta = el('textarea');
    ta.placeholder = I18N.t(p.task === 'lastwords' ? 'game.lastwordsPlaceholder' : 'game.speechPlaceholder');
    dlg.appendChild(ta);
    const canSend = () => ta.value.trim().length > 0
      || (p.task === 'sheriff_speech' && actionState.withdraw)
      || (p.task === 'wolf_say' && true); // 狼聊可空过（另有"跳过本轮"键）
    const send = keyEl(
      I18N.t(p.task === 'lastwords' ? 'game.lastwords' : 'game.send'),
      'off',
      async () => {
        const payload = { text: ta.value.trim() };
        if (p.canExplode && actionState.explode) {
          payload.explode = true;
          // FIX-15：target 初值已改为 null，白狼王自爆这里显式落成 0（与改动前发给服务端的字节一致）
          if (me.role === 'whitewolfking') payload.target = Number(actionState.target) || 0;
        }
        if (p.task === 'sheriff_speech') payload.withdraw = actionState.withdraw;
        await simple(payload);
      }
    );
    send.dataset.confirm = '1';
    let draftTimer = null, draftMaxTimer = null;
    const persistActiveDraft = (immediate = false) => {
      if (draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
      if (draftMaxTimer) { clearTimeout(draftMaxTimer); draftMaxTimer = null; }
      const text = ta.value;
      const target = actionState.target;
      const storage = typeof getActionDraftStorage === 'function' ? getActionDraftStorage() : null;
      const res = window.WWPublicHistoryUI?.saveActiveActionDraft(state, storage, {
        text,
        target,
        pending: pend,
        runVersion: v.observation?.epoch ?? pend.viewTicket
      });
      state.actionDraftStorageFailed = !res?.saved;
      if (res && !res.saved && text) hint(I18N.t('notes.storageFailed'));
    };
    const onDraftInput = () => {
      setKeyEnabled(send, canSend());
      if (draftTimer) clearTimeout(draftTimer);
      draftTimer = setTimeout(() => {
        if (draftMaxTimer) { clearTimeout(draftMaxTimer); draftMaxTimer = null; }
        draftTimer = null;
        persistActiveDraft(true);
      }, 200);
      if (!draftMaxTimer) {
        draftMaxTimer = setTimeout(() => {
          draftMaxTimer = null;
          if (draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
          persistActiveDraft(true);
        }, 800);
      }
    };
    ta.addEventListener('input', onDraftInput);
    ta.addEventListener('compositionend', onDraftInput);
    ta.addEventListener('blur', () => persistActiveDraft(true));
    const onFlush = () => persistActiveDraft(true);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', onFlush, { once: true });
      window.addEventListener('beforeunload', onFlush, { once: true });
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') persistActiveDraft(true); }, { once: true });
    }

    const draftStore = typeof getActionDraftStorage === 'function' ? getActionDraftStorage() : null;
    const restored = window.WWPublicHistoryUI?.resolveActiveActionDraft(state, draftStore, pend, { sessionStorage });
    if (restored?.status === 'current') {
      const draft = restored.draft;
      if (draft.text) ta.value = draft.text;
      if (draft.target !== null && draft.target !== undefined) {
        if (actionState.candidates && actionState.candidates.includes(draft.target)) {
          setTarget(draft.target);
        } else {
          actionState.target = null;
          hint(I18N.t('game.targetInvalid'));
        }
      }
      hint(I18N.t('game.draftRestored'));
    } else if (restored?.status === 'retired') {
      showRecoveredInput();
      hint(I18N.t('game.draftRetired'));
    }
    setKeyEnabled(send, canSend());
    // FIN-03：Enter 直接发送，但中文 composing 期间 Enter 只上屏候选，不发送
    ta.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey) return;
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      if (!send.disabled) send.click();
    });
    // 发送键和其它技能键放在同一条动作行里（以前单独占一行、还把行拉满宽，
    // 结果输入框被上下夹击显得变形）
    keys.appendChild(send);
    if (p.canExplode && me.role === 'whitewolfking') markNeedTarget(v, v.players.filter((x) => x.alive && x.seat !== me.seat).map((x) => x.seat), I18N.t('game.pickExplode'));
    if (p.canExplode) {
      const explodeKey = keyEl(icoLabel('explode', I18N.t('game.explode')), 'alt', () => {
        actionState.explode = !actionState.explode;
        hint(I18N.t(actionState.explode ? 'game.explodeSelected' : 'game.explodeCancelled'));
        refreshCanvas(v);
      });
      explodeKey.dataset.action = 'explode';
      keys.appendChild(explodeKey);
    }
    if (p.canWithdraw) {
      const withdrawKey = keyEl(icoLabel('withdraw', I18N.t('game.withdraw')), 'alt', () => {
        actionState.withdraw = !actionState.withdraw;
        setKeyEnabled(send, canSend());
        withdrawKey.classList.toggle('on', actionState.withdraw);
        hint(I18N.t(actionState.withdraw ? 'game.withdrawSelected' : 'game.withdrawCancelled'));
      });
      withdrawKey.dataset.action = 'withdraw'; keys.appendChild(withdrawKey);
    }
    if (p.task === 'wolf_say') {
      keys.appendChild(keyEl(I18N.t('game.skipRound'), 'alt', () => simple({ text: '' })));
    }
    return;
  }

  // ---------- 目标类：点座位选人，确认键灰红→红 ----------
  if (TARGET_TASKS[p.task]) {
    const [label, none, noun] = window.WWGameLocale.targets(p.task, TARGET_TASKS, I18N.getLocale());
    actionState.needTarget = true;
    markNeedTarget(v, p.candidates, I18N.t('game.pickPlayers'));
    // FIX-15：确认键**始终可点**（原来未选目标时是 disabled → 点了毫无反应、也没有任何文字，
    // 玩家不知道自己为什么没投出去）。现在未选目标就给出可读提示，与桌面端同款文案；
    // 选中座位后 setTarget() 会把它点亮成"主操作红"。显式点「空刀/空守/弃票」的行为完全不变。
    const conf = keyEl(label, 'alt', () => {
      if (actionState.target === null || actionState.target === undefined) {
        hint(`✗ ${I18N.t('game.needTarget', { noun, skip: p.allowNone && none ? I18N.t('game.skipHint', { action: none }) : '' })}`);
        return;
      }
      simple({ target: actionState.target });
    }, { confirm: true });
    keys.appendChild(conf);
    if (p.allowNone && none) keys.appendChild(keyEl(none, 'alt', () => simple({ target: 0 })));
    const draftStore = typeof getActionDraftStorage === 'function' ? getActionDraftStorage() : null;
    const restored = window.WWPublicHistoryUI?.resolveActiveActionDraft(state, draftStore, pend, { sessionStorage });
    if (restored?.status === 'current') {
      const draft = restored.draft;
      if (draft.target !== null && draft.target !== undefined) {
        if (p.candidates && p.candidates.includes(draft.target)) {
          setTarget(draft.target);
          hint(I18N.t('game.draftRestored'));
        } else {
          actionState.target = null;
          hint(I18N.t('game.targetInvalid'));
        }
      }
    } else if (p.candidates && p.candidates.length === 1) {
      setTarget(p.candidates[0]);
    } else if (restored?.status === 'retired') {
      showRecoveredInput();
      hint(I18N.t('game.draftRetired'));
    }
    return;
  }

  // ---------- 女巫：解药 / 毒药 / 空过 ----------
  if (p.task === 'witch') {
    const ex = p.extra || {};
    const mySeat = (state.view?.me && state.view.me.seat) || 0;
    if (window.WWGameLocale.witchAntidoteUsable(ex, mySeat)) {
      keys.appendChild(keyEl(icoLabel('antidote', I18N.t('game.antidote', { seat: ex.killTarget })), 'on', () => simple({ antidote: true, poison: 0 })));
    } else if (window.WWGameLocale.witchSelfSaveBlocked(ex, mySeat)) {
      keys.appendChild(keyEl(icoLabel('antidote', I18N.t('game.selfSaveForbidden')), 'off', null, { sub: I18N.t('game.selfSaveForbidden') }));
    } else {
      keys.appendChild(keyEl(icoLabel('antidote', I18N.t('game.antidoteUnavailable')), 'off', null, { sub: I18N.t(ex.antidoteUsed ? 'game.used' : 'game.noVictim') }));
    }
    const poisonKey = keyEl(icoLabel('poison', I18N.t('game.poison')), 'off', () => simple({ antidote: false, poison: Number(actionState.target) || 0 }), { confirm: true });
    if (ex.canPoison) {
      actionState.needTarget = true;
      markNeedTarget(v, v.players.filter((x) => x.alive).map((x) => x.seat), I18N.t('game.pickPoison'));
      keys.appendChild(poisonKey);
    } else {
      keys.appendChild(keyEl(icoLabel('poison', I18N.t('game.poisonUnavailable')), 'off', null, { sub: ex.poisonUsed ? I18N.t('game.used') : ' ' }));
    }
    keys.appendChild(keyEl(I18N.t('game.skip'), 'alt', () => simple({ antidote: false, poison: 0 })));
    return;
  }

  // ---------- 二选一：上警 / 方向 ----------
  if (p.task === 'sheriff_run') {
    keys.append(
      keyEl(icoLabel('sheriff', I18N.t('game.run')), 'on', () => simple({ run: true })),
      keyEl(I18N.t('game.noRun'), 'alt', () => simple({ run: false }))
    );
    return;
  }
  if (p.task === 'direction') {
    keys.append(
      keyEl(I18N.t('game.cw'), 'on', () => simple({ direction: 'cw' })),
      keyEl(I18N.t('game.ccw'), 'alt', () => simple({ direction: 'ccw' }))
    );
    return;
  }
  if (p.task === 'gravedigger_confirm') {
    const ex = p.extra || {};
    const factionText = ex.isWolf ? I18N.t('game.gravediggerWolf') : I18N.t('game.gravediggerGood');
    const msg = ex.target ? I18N.t('game.gravediggerExileTarget', { target: seatLabel(ex.target), faction: factionText }) : I18N.t('game.gravediggerNoneExiled');
    dlg.appendChild(el('div', 'hint', I18N.t('game.gravediggerExileResult', { msg })));
    keys.appendChild(keyEl(I18N.t('game.confirmInfo') || '已知悉', 'on', () => simple({ confirmed: true })));
    return;
  }

  keys.appendChild(elText('span', 'hint', I18N.t('game.unknownTask', { task: p.task })));
}

/** 标记"本次需要点座位选目标"：让玩家页座位卡进入可选状态，并在对话框里给出说明与显式入口
 *  （FIN-06 §10.4：非法目标禁用并说明；§10.7：切页签不靠长按——去玩家页选人有可见入口） */
function markNeedTarget(v, candidates, tip) {
  actionState.needTarget = true;
  actionState.candidates = (candidates || []).slice();
  const dlg = $('#m-dialog');
  if (dlg && !dlg.querySelector('.pick-tip')) {
    // Label/value are separate nodes: translated labels never touch the target.
    const t = el('div', 'idle pick-tip');
    t.appendChild(el('div', 'pick-hint', `🎯 ${escapeHtml(tip)}`));
    const sel = el('div', 'pick-sel');
    sel.dataset.selected = 'false';
    sel.appendChild(elText('span', 'pick-label', I18N.t('game.selected')));
    const value = elText('b', '', I18N.t('game.notSelected'));
    value.id = 'm-dialog-seat'; value.setAttribute('role', 'status'); value.setAttribute('aria-live', 'polite');
    sel.appendChild(value);
    t.appendChild(sel);
    const go = elText('button', 'btn small m-goto-players', I18N.t('game.goPlayers'));
    go.type = 'button';
    go.addEventListener('click', () => setGameTab('players'));
    t.appendChild(go);
    dlg.insertBefore(t, dlg.firstChild);
  }
}
/** 重绘技能键的勾选外观（自爆等开关型技能键） */
function refreshCanvas(v) {
  const keys = $('#m-keys');
  if (!keys) return;
  const b = keys.querySelector('[data-action="explode"]');
  if (b) {
    b.classList.toggle('on', actionState.explode);
    b.classList.toggle('alt', !actionState.explode);
  }
  updateSeats(v);
}

// ---------------- 翻牌 / 检视 / 规则书 ----------------
function roleArtHtml() { return '<div class="role-frame-host"></div>'; }
function mountRoleArt(root, rid, width) {
  const host = root.querySelector('.role-frame-host');
  if (!host) return null;
  return window.CardFrame.mount(host, { roleId: rid, revealed: true, name: roleInfo(rid).name, locale: I18N.getLocale(), width });
}
function triggerKnightDuelVFX(e) {
  if (window.WWPresentation && window.WWPresentation.reducedMotion && window.WWPresentation.reducedMotion()) return;
  const existing = document.querySelector('.duel-vfx-stage');
  if (existing) existing.remove();

  const stage = el('div', 'duel-vfx-stage duel-screen-shake');
  const clashWrap = el('div', 'duel-sword-clash');

  const bladeL = el('div', 'duel-blade-left');
  const bladeR = el('div', 'duel-blade-right');
  const spark = el('div', 'duel-impact-spark');
  const ring = el('div', 'duel-shockwave-ring');

  clashWrap.append(bladeL, bladeR, spark, ring);
  stage.appendChild(clashWrap);

  const bannerWrap = el('div', 'duel-banner-wrap');
  const title = el('div', 'duel-banner-title', '⚔️ 骑士圣裁 · 决斗！');
  const actor = e && e.actor != null ? `${e.actor}号 骑士` : '骑士';
  const target = (e && e.data && e.data.target != null) ? `${e.data.target}号 目标` : '决斗目标';
  const sub = el('div', 'duel-banner-sub', `${actor} 翻牌决斗 ➔ ${target}`);
  bannerWrap.append(title, sub);
  stage.appendChild(bannerWrap);

  document.body.appendChild(stage);

  setTimeout(() => {
    stage.style.transition = 'opacity .35s ease-out';
    stage.style.opacity = '0';
    setTimeout(() => stage.remove(), 360);
  }, 1600);
}

function triggerNightfallTerrorVFX() {
  if (window.WWPresentation && window.WWPresentation.reducedMotion && window.WWPresentation.reducedMotion()) return;
  const existing = document.querySelector('.blood-fog-overlay');
  if (!existing) {
    const fog = el('div', 'blood-fog-overlay');
    document.body.appendChild(fog);
  }
}

const ROLE_SKILLS = {
  wolfking: [
    { id: 'wolfking_explode', name: '狂暴血爆 · 逆转永夜', badge: '自爆技能', desc: '白天自爆撕裂白昼，吞食警徽立即入夜', type: 'wolfking_explode', data: { actor: 1, target: 0 } },
    { id: 'wolfking_shoot', name: '狼王死契 · 决死穿心', badge: '亡语开枪', desc: '非毒出局时决死反扑，血月魔枪贯穿带走目标', type: 'wolfking_shoot', data: { actor: 1, target: 4 } },
  ],
  whitewolfking: [
    { id: 'whitewolf_explode', name: '苍白死神 · 双生殉爆', badge: '自爆带人', desc: '白天自爆引动苍白雷霆，拉取目标一同出局入夜', type: 'whitewolf_explode', data: { actor: 2, target: 5 } },
    { id: 'whitewolf_kill', name: '白夜狂袭 · 猩红夜戮', badge: '狼队夜袭', desc: '夜幕降临银鬃狂化，与狼群共同撕裂目标席位', type: 'wolf_kill', data: { actor: 2, target: 6 } },
  ],
  wolf: [
    { id: 'wolf_kill', name: '血夜暗杀 · 利爪撕裂', badge: '夜间袭击', desc: '猩红血月狂暴收缩，利爪破空撕裂目标席位', type: 'wolf_kill', data: { actor: 3, target: 7 } },
    { id: 'wolf_explode', name: '狂暴自爆 · 吞食白昼', badge: '白天自爆', desc: '撕碎当前发言阶段，强制吞食白昼立即入夜', type: 'explode', data: { actor: 3, target: 0 } },
  ],
  wolfbeauty: [
    { id: 'wolfbeauty_charm', name: '摄魂曼陀罗 · 荆棘死契', badge: '夜间魅惑', desc: '妖异曼陀罗红花盛开，荆棘红线系心摄魂锁定', type: 'wolfbeauty_charm', data: { actor: 4, target: 2 } },
    { id: 'wolfbeauty_double_death', name: '绝望凋零 · 殉情血誓', badge: '连带殉情', desc: '狼美人被毒/投出局，荆棘绞碎目标灵魂一同陪葬', type: 'wolfbeauty_double_death', data: { actor: 4, target: 2 } },
  ],
  hiddenwolf: [
    { id: 'hiddenwolf_disguise', name: '幽影匿踪 · 虚妄善意', badge: '潜伏伪装', desc: '隐匿于好人席位，预言家真视之眼查验恒为好人', type: 'hiddenwolf_disguise', data: { actor: 5, target: 5 } },
    { id: 'hiddenwolf_awake', name: '狼裔觉醒 · 继承凶刃', badge: '绝境接刀', desc: '群狼俱灭残魂觉醒，独自于暗夜执掌猩红凶刃', type: 'hiddenwolf_awake', data: { actor: 5, target: 8 } },
  ],
  gargoyle: [
    { id: 'gargoyle_check', name: '石化魔眼 · 恶魔凝视', badge: '夜间验神', desc: '大教堂蝠翼蔽空，恶魔血瞳洞悉具体真实身份', type: 'gargoyle_check', data: { actor: 6, target: 1, role: 'seer' } },
    { id: 'gargoyle_awaken', name: '破石而出 · 极恶血袭', badge: '独狼觉醒', desc: '石肤剥落魔翼遮天，孤身屠戮黑夜席位', type: 'gargoyle_awaken', data: { actor: 6, target: 3 } },
  ],
  witch: [
    { id: 'witch_heal', name: '救赎圣露 · 生命复苏', badge: '神圣解药', desc: '翡翠圣露挥洒，驱散夜间死气复苏倒牌之人', type: 'witch_heal', data: { target: 1 } },
    { id: 'witch_poison', name: '冥河剧毒 · 蚀骨消亡', badge: '冥府毒药', desc: '紫黑骷髅毒雾缭绕，无情剥夺目标生命之火', type: 'witch_poison', data: { target: 6 } },
  ],
  seer: [
    { id: 'seer_good', name: '真视之眼 · 破晓金水', badge: '查验好人', desc: '神圣法阵金色圣光，照彻目标纯洁好人灵魂', type: 'seer_good', data: { target: 2 } },
    { id: 'seer_wolf', name: '破妄见恶 · 猩红狼痕', badge: '查验狼人', desc: '血月邪眼看破伪装，席位烙印猩红恶狼魔影', type: 'seer_wolf', data: { target: 9 } },
  ],
  hunter: [
    { id: 'hunter_shoot', name: '决死枪火 · 穿心狙杀', badge: '出局开枪', desc: '翻牌怒火出鞘，圣银子弹破空贯穿目标带走出局', type: 'shoot', data: { actor: 7, target: 3 } },
    { id: 'hunter_hold', name: '枪口低垂 · 仁者封枪', badge: '隐忍压枪', desc: '大局未明审慎压枪，猎人敛芒弃射平静退场', type: 'hunter_hold', data: { actor: 7 } },
  ],
  guard: [
    { id: 'guard_shield', name: '圣殿巨盾 · 绝对壁障', badge: '守护壁障', desc: '神圣大盾轰鸣插地，金色坚壁庇护免遭狼袭', type: 'guard', data: { target: 1 } },
    { id: 'guard_clash', name: '圣盾过载 · 同守破壁', badge: '同守同救', desc: '守护圣光与解药圣露剧烈冲突，能量过载圣盾破碎', type: 'guard_clash', data: { target: 1 } },
  ],
  knight: [
    { id: 'knight_win', name: '圣堂裁决 · 破晓圣剑', badge: '决斗胜利', desc: '翻牌圣剑天降神罚，狼人当场伏诛直接入夜', type: 'duel_win', data: { target: 8 } },
    { id: 'knight_fail', name: '孤勇断剑 · 毅然谢幕', badge: '决斗谢罪', desc: '误决好人圣剑崩碎，骑士孤勇以死谢罪', type: 'duel_fail', data: { target: 5 } },
  ],
  dreamer: [
    { id: 'dreamer_safe', name: '梦境深渊 · 安魂幻泡', badge: '安魂幻梦', desc: '捕梦星轨编织静谧梦泡，目标今夜免疫夜袭与毒药', type: 'dream_safe', data: { target: 4 } },
    { id: 'dreamer_consecutive', name: '梦境坍塌 · 梦魇暴毙', badge: '连续两梦', desc: '连续两夜涉梦引动深渊坍塌，梦泡爆裂梦魇噬魂', type: 'dream_consecutive', data: { target: 4 } },
  ],
  gravedigger: [
    { id: 'gravedigger_good', name: '引魂青灯 · 白花圣墓', badge: '验明好人', desc: '青白魂灯幽明照墓，昨夜被放逐者为纯洁好人', type: 'gravedigger_good', data: { count: 0 } },
    { id: 'gravedigger_wolf', name: '枯骨裂棺 · 恶狼伏诛', badge: '验明狼人', desc: '魂灯升起暗红血焰，昨夜被放逐者确系恶狼出局', type: 'gravedigger_wolf', data: { count: 1 } },
  ],
  idiot: [
    { id: 'idiot_save', name: '愚者冠冕 · 命运戏谑', badge: '翻牌免死', desc: '放逐时翻牌亮明冠冕，绞索崩断留场继续发言', type: 'idiot_save', data: { actor: 9 } },
  ],
  crow: [
    { id: 'crow_curse', name: '暗鸦飞掠 · 厄运诅咒', badge: '夜间诅咒', desc: '夜幕群鸦尖啸盘旋，次日放逐投票为目标追加恶票', type: 'crow_curse', data: { target: 3 } },
  ],
  admirer: [
    { id: 'admirer_crush', name: '羁绊之契 · 双生同心', badge: '暗选同心', desc: '星辉锁链悄然绑定暗恋之人，共享阵营终身不离', type: 'admirer_crush', data: { target: 2 } },
  ],
  villager: [
    { id: 'villager_vote', name: '凡人之光 · 审判天平', badge: '群众意志', desc: '平民微光汇聚成河，天平倾斜断罪驱逐恶狼', type: 'villager_vote', data: {} },
  ],
};

function triggerSkillVFX(type, data = {}) {
  if (window.WWPresentation && window.WWPresentation.reducedMotion && window.WWPresentation.reducedMotion()) return;
  const existing = document.querySelector('.skill-vfx-stage');
  if (existing) existing.remove();

  const shake = ['explode', 'wolfking_explode', 'wolfking_shoot', 'whitewolf_explode', 'shoot', 'duel_win', 'guard_clash'].includes(type);
  const stage = el('div', `skill-vfx-stage vfx-${type}${shake ? ' screen-shake' : ''}`);
  let content = '';
  let title = '';
  let sub = '';
  let duration = 1800;

  switch (type) {
    case 'wolfking_explode':
    case 'explode': {
      const isWhiteWolf = (data.target && Number(data.target) > 0);
      const isWolfKing = type === 'wolfking_explode' || (data.actor && data.role === 'wolfking');
      title = isWolfKing ? '🩸 狂暴血爆 · 逆转永夜' : (isWhiteWolf ? '⚡ 白狼王自爆 · 双生殉爆' : '🩸 狼人自爆 · 逆转永夜');
      sub = isWolfKing
        ? `${data.actor || 1}号 狼王狂暴自爆 · 撕裂白昼吞食警徽 · 全场入夜`
        : (isWhiteWolf ? `${data.actor || ''}号 自爆拉取 ${data.target}号 陪葬入夜` : '白昼撕裂 · 狂暴血月升起 · 全场入夜');
      content = '<div class="vfx-rift-glow"></div><div class="vfx-blood-nova"></div><div class="vfx-blood-moon-rise"></div><div class="vfx-claw-slash wolfking-slash"></div>' + (isWhiteWolf ? '<div class="vfx-thunder-chains"></div>' : '');
      duration = 2000;
      break;
    }
    case 'wolfking_shoot': {
      title = '👑 狼王死契 · 决死穿心';
      sub = `${data.actor || 1}号 狼王决死反扑 · 血月魔枪破空贯穿 ${data.target || 4}号`;
      content = '<div class="vfx-rift-glow wolfking-gun"></div><div class="vfx-blood-nova"></div><div class="vfx-sniper-crosshair crimson"></div><div class="vfx-bullet-trail crimson"></div>';
      duration = 2000;
      break;
    }
    case 'whitewolf_explode': {
      title = '⚡ 苍白死神 · 双生殉爆';
      sub = `${data.actor || 2}号 白狼王自爆 · 苍白雷霆锁链拉取 ${data.target || 5}号 同归于尽入夜`;
      content = '<div class="vfx-thunder-chains"></div><div class="vfx-blood-nova white-nova"></div><div class="vfx-rift-glow thunder-rift"></div>';
      duration = 2000;
      break;
    }
    case 'duel_win': {
      title = '⚔️ 圣堂裁决 · 破晓圣剑';
      sub = `${data.target ? data.target + '号 ' : ''}狼人出局 · 圣光涤罪 · 胜利入夜`;
      content = '<div class="vfx-holy-pillar"></div><div class="vfx-duel-win-sword"></div><div class="vfx-golden-feathers"></div>';
      duration = 2000;
      break;
    }
    case 'duel_fail': {
      title = '💔 孤勇断剑 · 毅然谢幕';
      sub = '决斗好人 · 圣剑悲鸣崩碎 · 骑士以死谢罪';
      content = '<div class="vfx-sorrow-dust"></div><div class="vfx-duel-fail-blade"></div><div class="vfx-shattered-shards"></div>';
      duration = 2000;
      break;
    }
    case 'seer_good': {
      title = '🔮 真视之眼 · 破晓金水';
      sub = `${data.target ? data.target + '号 ' : ''}目标灵魂纯洁 · 圣印护佑好人`;
      content = '<div class="vfx-eye-ring good"></div><div class="vfx-eye-pupil good"></div><div class="vfx-eye-beam good"></div>';
      break;
    }
    case 'seer_wolf': {
      title = '👁️ 破妄见恶 · 猩红狼痕';
      sub = `${data.target ? data.target + '号 ' : ''}妖魔遁形 · 席位烙印血狼魔影`;
      content = '<div class="vfx-eye-ring wolf"></div><div class="vfx-eye-pupil wolf"></div><div class="vfx-eye-beam wolf"></div>';
      break;
    }
    case 'witch_heal': {
      title = '🧪 救赎圣露 · 生命复苏';
      sub = `${data.target ? data.target + '号 ' : ''}翡翠圣露洒落 · 驱散夜间死气`;
      content = '<div class="vfx-witch-flask heal"></div><div class="vfx-witch-mist heal"></div>';
      break;
    }
    case 'witch_poison': {
      title = '☠️ 冥河剧毒 · 蚀骨消亡';
      sub = `${data.target ? data.target + '号 ' : ''}骷髅毒雾缠绕 · 剥夺生命之火`;
      content = '<div class="vfx-witch-flask poison"></div><div class="vfx-witch-mist poison"></div>';
      break;
    }
    case 'guard':
    case 'guard_shield': {
      title = '🛡️ 圣殿巨盾 · 绝对壁障';
      sub = `${data.target ? data.target + '号 ' : ''}神圣大盾插地 · 庇护免受狼袭`;
      content = '<div class="vfx-holy-shield"></div><div class="vfx-shield-dome"></div>';
      break;
    }
    case 'guard_clash': {
      title = '⚡ 圣盾过载 · 同守破壁';
      sub = `${data.target ? data.target + '号 ' : ''}解药圣露与守护金壁剧烈反噬 · 能量爆裂双重失效`;
      content = '<div class="vfx-holy-shield clash"></div><div class="vfx-shattered-shards golden"></div><div class="vfx-witch-mist heal"></div>';
      duration = 2000;
      break;
    }
    case 'shoot': {
      title = '🎯 决死枪火 · 穿心狙杀';
      sub = `${data.actor ? data.actor + '号 ' : ''}绝境反击 · 圣银子弹破空贯穿 ${data.target ? data.target + '号' : ''}`;
      content = '<div class="vfx-sniper-crosshair"></div><div class="vfx-bullet-trail"></div>';
      duration = 1900;
      break;
    }
    case 'hunter_hold': {
      title = '🕊️ 枪口低垂 · 仁者封枪';
      sub = `${data.actor ? data.actor + '号 ' : ''}猎人敛起锋芒 · 枪口低垂隐忍不发 · 审慎谢幕`;
      content = '<div class="vfx-sniper-crosshair fade"></div><div class="vfx-sorrow-dust white"></div>';
      break;
    }
    case 'idiot_save': {
      title = '🃏 愚者冠冕 · 命运戏谑';
      sub = `${data.actor ? data.actor + '号 ' : ''}绞索崩断 · 翻牌免死继续发言`;
      content = '<div class="vfx-idiot-noose-break"></div><div class="vfx-jester-cards"></div>';
      break;
    }
    case 'dream_safe': {
      title = '🌙 梦境深渊 · 安魂幻泡';
      sub = `${data.target ? data.target + '号 ' : ''}捕梦星轨织就 · 今夜免袭免毒`;
      content = '<div class="vfx-dream-bubble"></div>';
      break;
    }
    case 'dream_consecutive': {
      title = '🌪️ 梦境坍塌 · 梦魇暴毙';
      sub = `${data.target ? data.target + '号 ' : ''}两度涉梦 · 梦泡碎裂触手噬魂`;
      content = '<div class="vfx-dream-bubble shatter"></div><div class="vfx-nightmare-claws"></div>';
      break;
    }
    case 'wolfbeauty_charm': {
      title = '💃 摄魂曼陀罗 · 荆棘死契';
      sub = `${data.target ? data.target + '号 ' : ''}曼陀罗红花绽放 · 荆棘红线系心`;
      content = '<div class="vfx-charm-mandala"></div><div class="vfx-charm-threads"></div>';
      break;
    }
    case 'wolfbeauty_double_death': {
      title = '🥀 绝望凋零 · 殉情血誓';
      sub = `${data.actor ? data.actor + '号 ' : ''}狼美人出局 · 荆棘死契绞碎心脉 · ${data.target ? data.target + '号 ' : ''}一同暴毙`;
      content = '<div class="vfx-charm-mandala wither"></div><div class="vfx-charm-threads blood"></div><div class="vfx-blood-nova small"></div>';
      duration = 2000;
      break;
    }
    case 'hiddenwolf_disguise': {
      title = '🌫️ 幽影匿踪 · 虚妄善意';
      sub = '幽影迷雾遮掩狼魂 · 真视金水浮现 · 潜伏于光影之间';
      content = '<div class="vfx-eye-ring good shadow-ring"></div><div class="vfx-sorrow-dust purple"></div>';
      break;
    }
    case 'hiddenwolf_awake': {
      title = '🗡️ 狼裔觉醒 · 继承凶刃';
      sub = '狼群覆灭残魂归一 · 幽影出鞘执掌黑夜凶刃';
      content = '<div class="vfx-claw-slash hidden-slash"></div><div class="vfx-blood-nova small"></div>';
      break;
    }
    case 'crow_curse': {
      title = '🐦 暗鸦飞掠 · 厄运诅咒';
      sub = `${data.target ? data.target + '号 ' : ''}群鸦盘旋呼啸 · 次日追加放逐恶票`;
      content = '<div class="vfx-crow-flock"></div><div class="vfx-crow-feather"></div>';
      break;
    }
    case 'admirer_crush': {
      title = '💗 羁绊之契 · 双生同心';
      sub = `${data.target ? data.target + '号 ' : ''}命运星辉锁链交融 · 终身绑定胜负`;
      content = '<div class="vfx-bond-chain"></div><div class="vfx-bond-hearts"></div>';
      break;
    }
    case 'gargoyle_check': {
      title = '🗿 石化魔眼 · 恶魔凝视';
      sub = `${data.target ? data.target + '号 ' : ''}大教堂蝠翼蔽空 · 洞悉具体神格`;
      content = '<div class="vfx-gargoyle-wings"></div><div class="vfx-petrify-glare"></div>';
      break;
    }
    case 'gargoyle_awaken': {
      title = '🦇 破石而出 · 极恶血袭';
      sub = '石肤崩解碎裂 · 恶魔骨翼展翅袭杀夜空';
      content = '<div class="vfx-shattered-shards stone"></div><div class="vfx-gargoyle-wings awaken"></div><div class="vfx-claw-slash"></div>';
      duration = 2000;
      break;
    }
    case 'gravedigger_good': {
      title = '⚰️ 引魂青灯 · 白花圣墓';
      sub = '魂灯幽明照墓 · 昨夜逝者安息（好人阵营）';
      content = '<div class="vfx-grave-lantern good"></div><div class="vfx-tombstone-flower"></div>';
      break;
    }
    case 'gravedigger_wolf': {
      title = '🩸 枯骨裂棺 · 恶狼伏诛';
      sub = '提灯燃起血焰 · 昨夜逝者含恨（狼人出局）';
      content = '<div class="vfx-grave-lantern wolf"></div><div class="vfx-tombstone-blood"></div>';
      break;
    }
    case 'wolf_kill': {
      title = '🐺 血夜暗杀 · 利爪撕裂';
      sub = '猩红血月狂暴收缩 · 狼群突袭撕裂席位';
      content = '<div class="vfx-wolf-claws"></div><div class="vfx-claw-slash"></div>';
      break;
    }
    case 'villager_vote': {
      title = '🌾 凡人之光 · 审判天平';
      sub = '众志成城 · 麦穗微光汇聚审判意志';
      content = '<div class="vfx-wheat-crest"></div><div class="vfx-scales-glow"></div>';
      break;
    }
    default:
      return;
  }

  stage.innerHTML = '<div class="vfx-ambient-backdrop"></div><div class="vfx-core-anim">' + content + '</div><div class="vfx-banner-wrap"><div class="vfx-banner-title">' + escapeHtml(title) + '</div><div class="vfx-banner-sub">' + escapeHtml(sub) + '</div></div>';
  document.body.appendChild(stage);

  setTimeout(() => {
    stage.style.transition = 'opacity .35s ease-out';
    stage.style.opacity = '0';
    setTimeout(() => stage.remove(), 360);
  }, duration);
}

function openSkillPickerSheet(rid) {
  const existing = document.querySelector('.vfx-picker-sheet');
  if (existing) existing.remove();

  const r = roleInfo(rid);
  const skills = ROLE_SKILLS[rid] || [];
  if (!skills.length) return;

  const sheet = el('div', 'vfx-picker-sheet');
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-label', `${r.name} 技能特效选择`);

  const backdrop = el('div', 'vfx-picker-backdrop');
  backdrop.addEventListener('click', () => sheet.remove());
  sheet.appendChild(backdrop);

  const panel = el('div', 'vfx-picker-panel');
  const head = el('div', 'vfx-picker-head');
  head.innerHTML = `<span class="vfx-picker-title"><span class="role-coin" data-ww-role="${rid}"></span><span>${escapeHtml(r.name)} · 专属技能</span></span>`;
  const closeBtn = el('button', 'vfx-picker-close', '✕');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', I18N.t('common.close') || '关闭');
  closeBtn.addEventListener('click', () => sheet.remove());
  head.appendChild(closeBtn);
  panel.appendChild(head);

  const sub = el('div', 'vfx-picker-sub', '选择要检视的高燃技能分支');
  panel.appendChild(sub);

  const list = el('div', 'vfx-picker-list');
  for (const sk of skills) {
    const btn = el('button', 'vfx-picker-item');
    btn.type = 'button';
    btn.innerHTML = `<div class="vfx-item-top"><span class="vfx-item-name">${escapeHtml(sk.name)}</span><span class="vfx-item-badge">${escapeHtml(sk.badge)}</span></div><div class="vfx-item-desc">${escapeHtml(sk.desc)}</div>`;
    btn.addEventListener('click', () => {
      sheet.remove();
      triggerSkillVFX(sk.type, sk.data);
    });
    list.appendChild(btn);
  }
  panel.appendChild(list);
  sheet.appendChild(panel);
  document.body.appendChild(sheet);
}

function playRoleSkillDemo(rid) {
  const skills = ROLE_SKILLS[rid] || [];
  if (skills.length > 1) {
    openSkillPickerSheet(rid);
  } else if (skills.length === 1) {
    triggerSkillVFX(skills[0].type, skills[0].data);
  } else {
    triggerSkillVFX('villager_vote', {});
  }
}

function openInspect(rid, replace) {
  if (document.querySelector('.inspect-stage')) return;
  const r = roleInfo(rid);
  const stage = el('div', 'inspect-stage mobile-inspect-v2');
  stage.dataset.roleId = rid;
  stage.setAttribute('aria-label', I18N.t('game.inspectAria', { name: r.name }));

  const topBar = el('div', 'inspect-v2-top');
  const titleEl = el('div', 'inspect-v2-title');
  titleEl.innerHTML = `<span class="role-coin" data-ww-role="${rid}"></span><span>${escapeHtml(r.name)}</span>`;
  const closeBtn = el('button', 'inspect-v2-close', '✕');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', I18N.t('common.close') || '关闭');
  topBar.append(titleEl, closeBtn);
  stage.appendChild(topBar);

  const stage3d = el('div', 'inspect-v2-stage-3d');
  const flipper = el('div', 'inspect-v2-flipper');
  const fit = window.CardFrame.fitSize(window.CardFrame.SIZES.inspect, {
    width: Math.min(window.innerWidth - 48, 290),
    height: Math.min(window.innerHeight - 230, 440),
  });
  flipper.style.width = `${fit.width}px`;

  const card = el('div', 'inspect-v2-card-face inspect-v2-card-front inspect-card');
  window.CardFrame.mount(card, { roleId: rid, revealed: true, name: r.name, locale: I18N.getLocale(), width: fit.width });
  const foilSheen = el('div', 'inspect-foil-sheen');
  card.appendChild(foilSheen);

  const backFace = el('div', 'inspect-v2-card-face inspect-v2-card-back');
  window.CardFrame.mount(backFace, { revealed: false, locale: I18N.getLocale(), width: fit.width });

  flipper.append(card, backFace);
  stage3d.appendChild(flipper);
  stage.appendChild(stage3d);

  const controls = el('div', 'inspect-v2-controls');
  const descEl = el('div', 'inspect-v2-desc', escapeHtml(r.short));
  const actionsEl = el('div', 'inspect-v2-actions');
  const flipBtn = el('button', 'inspect-v2-flip-btn', '🔄 翻转卡牌 · 检视印记');
  flipBtn.type = 'button';
  const vfxBtn = el('button', 'inspect-v2-preview-btn', '✨ 技能特效');
  vfxBtn.type = 'button';
  vfxBtn.addEventListener('click', (e) => { e.stopPropagation(); playRoleSkillDemo(rid); });
  actionsEl.append(flipBtn, vfxBtn);
  const hintEl = el('div', 'inspect-v2-gesture-hint', '👆 滑动倾斜 · 点击翻转 · 下滑关闭');
  controls.append(descEl, actionsEl, hintEl);
  stage.appendChild(controls);

  let isFlipped = false;
  let startX = 0, startY = 0, currentY = 0, isDragging = false;
  let rotX = 0, rotY = 0;

  function setCardTransform(rx, ry, ty = 0) {
    const baseFlip = isFlipped ? 180 : 0;
    flipper.style.transform = `translateY(${ty}px) rotateY(${baseFlip + ry}deg) rotateX(${rx}deg)`;
  }

  function doFlip() {
    isFlipped = !isFlipped;
    flipper.classList.add('flipping');
    setCardTransform(0, 0, 0);
    setTimeout(() => flipper.classList.remove('flipping'), 500);
  }

  flipBtn.addEventListener('click', (e) => { e.stopPropagation(); doFlip(); });
  stage3d.addEventListener('click', () => {
    if (Math.abs(currentY - startY) < 12) doFlip();
  });

  stage.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    currentY = startY;
    isDragging = true;
    flipper.classList.remove('flipping');
  }, { passive: true });

  stage.addEventListener('touchmove', (e) => {
    if (!isDragging || e.touches.length !== 1) return;
    const cx = e.touches[0].clientX;
    const cy = e.touches[0].clientY;
    currentY = cy;
    const dx = cx - startX;
    const dy = cy - startY;

    rotY = Math.max(-24, Math.min(24, dx * 0.18));
    rotX = Math.max(-20, Math.min(20, -dy * 0.16));
    const pullY = dy > 0 ? dy * 0.6 : 0;

    setCardTransform(rotX, rotY, pullY);

    const rect = flipper.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const sx = ((cx - rect.left) / rect.width) * 100;
      const sy = ((cy - rect.top) / rect.height) * 100;
      flipper.style.setProperty('--sheen-x', `${sx}%`);
      flipper.style.setProperty('--sheen-y', `${sy}%`);
    }
  }, { passive: true });

  const dismissInspector = () => {
    const top = backStack[backStack.length - 1];
    if (top && top.kind === 'inspect') dismissTop();
    else closeInspect();
  };

  stage.addEventListener('touchend', () => {
    if (!isDragging) return;
    isDragging = false;
    const dy = currentY - startY;
    if (dy > 90) {
      flipper.style.transition = 'transform .2s ease-out, opacity .2s ease-out';
      flipper.style.transform = `translateY(${dy + 150}px) scale(.8)`;
      flipper.style.opacity = '0';
      setTimeout(dismissInspector, 180);
      return;
    }
    flipper.style.transition = 'transform .35s cubic-bezier(0.18, 0.9, 0.25, 1)';
    setCardTransform(0, 0, 0);
    setTimeout(() => { flipper.style.transition = ''; }, 360);
  });

  let handleOrientation = null;
  if (typeof window !== 'undefined' && window.DeviceOrientationEvent && !window.WWPresentation?.reducedMotion?.()) {
    handleOrientation = (e) => {
      if (isDragging) return;
      const gamma = Math.max(-20, Math.min(20, (e.gamma || 0) * 0.6));
      const beta = Math.max(-18, Math.min(18, ((e.beta || 0) - 45) * 0.5));
      rotY = rotY * 0.8 + gamma * 0.2;
      rotX = rotX * 0.8 - beta * 0.2;
      setCardTransform(rotX, rotY, 0);
    };
    try { window.addEventListener('deviceorientation', handleOrientation); } catch (_) {}
  }

  stage.addEventListener('mousemove', (e) => {
    if (window.WWPresentation?.reducedMotion?.() || isDragging) return;
    const rect = flipper.getBoundingClientRect();
    const dx = (e.clientX - rect.left - rect.width / 2) / rect.width;
    const dy = (e.clientY - rect.top - rect.height / 2) / rect.height;
    rotY = dx * 16;
    rotX = -dy * 14;
    setCardTransform(rotX, rotY, 0);
  });

  document.body.appendChild(stage);
  const restore = window.WWPresentation.beginInspection(stage);
  const closeInspect = () => {
    if (handleOrientation) window.removeEventListener('deviceorientation', handleOrientation);
    stage.remove();
    restore();
    syncLayerScrollLock();
  };

  closeBtn.addEventListener('click', (e) => { e.stopPropagation(); dismissInspector(); });
  stage.addEventListener('click', (e) => {
    if (e.target === stage || e.target === topBar) dismissInspector();
  });

  if (replace) overlayReplaceNext = true; // 从齿轮/设置里进来：替换那一层，返回深度不加深
  trackOverlay('inspect', closeInspect);
}
let roleRevealController = null;
/** Revealing expands the action area: keep the pre-layout reading intention, not a post-layout distance. */
function revealGameRoleM() {
  if (state.roleRevealed) return; // Reopening an already known card must not remount the reading segment.
  const flow = $('#m-flow');
  const anchor = window.WWPublicHistoryUI.timelineAnchor(flow);
  anchor.pinned = flowPinned && (!state.timelineReader || state.timelineReader.atLatest());
  state.roleRevealed = true;
  updateHeader(state.view);
  renderMyCard(state.view);
  updateActionbar(state.view);
  rerenderGameFlowM();
  window.WWPublicHistoryUI.restoreTimelineAnchor(flow, anchor);
  flowPinned = anchor.pinned;
  state.timelineReader?.setFollowing(flowPinned);
  updateToBottomBtn();
  state.timelineViewport?.remember();
}
function maybeShowRole(v, reopen = false) {
  if (!v.me || !v.me.role || (!reopen && (state.roleShown || v.finished || (v.day === 0 && !v.events.length)))) return;
  state.roleShown = true;
  const overlay = $('#m-flip');
  const wasOpen = !overlay.classList.contains('hidden');
  roleRevealController = window.WWPresentation.roleReveal({
    overlay, card: $('#m-flip-card'), front: $('#m-flip-front'), caption: $('#m-flip-caption'),
    hint: $('#m-flip-hint'), tools: overlay.querySelector('.flip-tools'), done: $('#m-flip-done'), inspect: $('#m-inspect-btn'),
    renderFront(front) { front.innerHTML = roleArtHtml(); mountRoleArt(front, v.me.role); },
    renderCaption(caption) {
      const r = roleInfo(v.me.role);
      caption.innerHTML = `<div class="r-desc">${escapeHtml(r.short)}</div>
        ${v.me.teammates?.length ? `<div class="r-desc tm">${escapeHtml(I18N.t('game.teamList', { seats: v.me.teammates.join(', ') }))}</div>` : ''}`;
    },
    onReveal: revealGameRoleM,
    onDone() { dismissFlip(); $('#m-mycard').focus({ preventScroll: true }); },
    onInspect() { openInspect(v.me.role); },
    initiallyRevealed: reopen && (state.roleRevealed || v.finished),
  });
  trackOverlay('flip', hideFlipDom, { swapIfOpen: wasOpen, veto: () => !overlay.classList.contains('revealed') });
}
/**
 * 规则书：内容与渲染器都在 web/rulebook.js（桌面端同一份）。
 * 这里只加"本局实际开关"一节 —— 玩家最关心的"我这局和默认有什么不同"。
 */
function openRulebook(options = {}) {
  const wrap = el('div');
  const head = el('div', 'mhead'); head.appendChild(ln('h2', null, 'reference.title'));
  const close = lb('btn ghost small', options.returnRole ? 'reference.back' : 'common.close');
  close.addEventListener('click', closeModalTop);
  head.appendChild(close);
  const body = el('div', 'mbody rulebook');
  const reader = window.Rulebook && window.Rulebook.render ? window.Rulebook.render(body, { mode: 'paged', effective: { active: !!(state.game && state.view), rules: state.view?.rules || state.rules,
    meta: state.meta.ruleMeta, roles: state.meta.roles, version: state.view?.rulesetVersion } }) : null;
  if (!reader) body.appendChild(ln('p', 'hint', 'reference.missing'));
  wrap.append(head, body);
  const modal = options.returnRole && $('#m-modal .modal');
  const top = backStack[backStack.length - 1];
  if (modal && top?.kind === 'modal') {
    // A read-only child view, not a destroyed role dialog. Back/Esc/mask restore the same nodes and scroll.
    const previous = [...modal.childNodes], veto = top.veto;
    modal.replaceChildren(...wrap.childNodes);
    const heading = head.querySelector('h2'); heading.id = 'm-modal-title'; heading.tabIndex = -1;
    top.veto = () => {
      reader?.dispose(); modal.replaceChildren(...previous); top.veto = veto;
      options.onReturn?.(); modal.querySelector('.cdx-act-rule')?.focus({ preventScroll: true }); return true;
    };
    heading.focus({ preventScroll: true });
  } else openModal(wrap, { onTeardown: () => reader?.dispose() });
}
function getPath(obj, path) { return path.split('.').reduce((o, k) => (o ? o[k] : undefined), obj); }
function setPath(obj, path, val) { const ks = path.split('.'); const last = ks.pop(); ks.reduce((o, k) => o[k], obj)[last] = val; }

async function terminateGame(confirmed = false) {
  if (confirmed !== true && !confirm(I18N.t('game.endConfirm'))) return;
  if (!state.game) return;
  try {
    await api('POST', `/api/games/${state.game.gameId}/terminate`, { token: state.game.playerToken || state.game.godToken });
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 350));
      try { await poll(); } catch (_) {}
      if (state.view && state.view.finished) break;
    }
    hint(I18N.t('game.endDone'));
  } catch (e) { hint(`✗ ${e.message}`); }
}

/** 未揭示牌背：所有真实角色共用同一中性素材和朗读名称。 */
function ensureCardBacks() {
  for (const node of document.querySelectorAll('.flip-back')) {
    let host = node.querySelector('.flip-back-frame');
    if (!host) { host = el('div', 'flip-back-frame'); node.insertBefore(host, node.firstChild); }
    window.CardFrame.mount(host, { revealed: false, locale: I18N.getLocale() });
  }
}
ensureCardBacks();

/**
 * 导航/操作图标（计划书 §3 第 78 行）的注入点，与桌面 app.js 同一套两步走：
 *   ① 立刻注入 shared 的 `<symbol>` 定义（之后 JS 拼的按钮直接 `<use>` 引用）；
 *   ② 等 `DOMContentLoaded` 再画 `[data-ww-icon]` —— **必须晚于 i18n.js 的挂载**
 *      （i18n.js 先加载、先注册），否则 applyI18n 会把徽记连同 textContent 一起抹掉。
 *      切语言时同理（见 toggleLang）。
 */
window.WWIcons.ensureDefs(document);
function mountNavIcons() { window.WWIcons.mount(document); }
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountNavIcons);
else mountNavIcons();

document.addEventListener('ww:languagechange', event => {
  ensureCardBacks();
  void getProfileLocaleController().changed(event.detail.locale, event.detail.source);
  renderHomeProfile();
  syncMobileSetupName();
  if (mobileSetupWizard && state.setupAiRosterProfileId === state.profileId) renderMobileAiSummary();
  if (state.view && state.game) refreshGameLanguageM();
});

/** Repaint authorized display data, not game state: no phase flashes, request replay or night-queue restart. */
function rerenderGameFlowM() {
  const flow = $('#m-flow');
  if (!flow || !state.displayedEvents) return;
  if (state.timelineReader) { state.timelineReader.repaint(); updateLive(state.view); updateToBottomBtn(); state.timelineViewport?.remember(); return; }
  const top = flow.getBoundingClientRect().top;
  const anchor = [...flow.querySelectorAll('[data-event-seq]')].find(n => n.getBoundingClientRect().bottom > top);
  const seq = anchor?.dataset.eventSeq, offset = anchor ? anchor.getBoundingClientRect().top - top : 0;
  const oldScroll = flow.scrollTop, wait = !!$('#m-night-wait');
  const fragment = document.createDocumentFragment();
  for (const e of [...state.displayedEvents.values()].sort((a, b) => a.seq - b.seq)) {
    const node = renderEventNode(e);
    if (node) {
      decorateEventReferenceM(node, e);
      if (state.view?.publicDisplays?.[e.seq] || state.view?.privateDisplays?.[e.seq]) window.WWPublicHistoryUI.decorateGameEvent(e, node, gameDisplayEnvM());
      fragment.appendChild(node);
    }
  }
  flow.replaceChildren(fragment);
  showRecoveredInput();
  if (wait) showNightWaitM();
  updateLive(state.view);
  if (flowPinned) scrollFlow(false);
  else {
    const replacement = seq && flow.querySelector(`[data-event-seq="${seq}"]`);
    flowSelfScroll = true;
    flow.scrollTop = replacement ? flow.scrollTop + replacement.getBoundingClientRect().top - top - offset : oldScroll;
    flowSelfScroll = false;
  }
}
function relocalizeActionbarM() {
  const v = state.view;
  if (!v) return;
  if (state.submitting) { state.gameLanguageRefreshPending = true; return; }
  const old = { ...actionState }, textarea = $('#m-dialog textarea');
  const draft = textarea ? { text: textarea.value, start: textarea.selectionStart, end: textarea.selectionEnd, focused: textarea === document.activeElement } : null;
  $('#m-keys').dataset.task = '';
  updateActionbar(v);
  actionState.explode = old.explode; actionState.withdraw = old.withdraw;
  if (old.target === 0 || actionState.candidates.includes(old.target)) setTarget(old.target);
  const next = $('#m-dialog textarea');
  if (next && draft) {
    next.value = draft.text; next.dispatchEvent(new Event('input', { bubbles: true }));
    if (draft.focused) { next.focus({ preventScroll: true }); next.setSelectionRange(draft.start, draft.end); }
  }
  const withdraw = $('#m-keys [data-action="withdraw"]');
  if (withdraw) withdraw.classList.toggle('on', old.withdraw);
  refreshCanvas(v);
}
function refreshGameLanguageM() {
  updateHeader(state.view); updateSeats(state.view); renderMyCard(state.view);
  updatePausedBanner(state.view); updateMemoryChip(state.view); updateToBottomBtn();
  relocalizeActionbarM(); rerenderGameFlowM();
  const overlay = $('#m-flip'), me = state.view.me;
  if (me?.role && !overlay.classList.contains('hidden') && $('#m-flip-front').childElementCount > 0) {
    const front = $('#m-flip-front'); front.innerHTML = roleArtHtml(); mountRoleArt(front, me.role);
    const r = roleInfo(me.role);
    $('#m-flip-caption').innerHTML = `<div class="r-desc">${escapeHtml(r.short)}</div>${me.teammates?.length ? `<div class="r-desc tm">${escapeHtml(I18N.t('game.teamList', { seats: me.teammates.join(', ') }))}</div>` : ''}`;
  }
  const inspection = document.querySelector('.inspect-stage');
  if (inspection?.dataset.roleId) {
    const id = inspection.dataset.roleId, r = roleInfo(id), card = inspection.querySelector('.inspect-card');
    window.CardFrame.mount(card, { roleId: id, revealed: true, name: r.name, locale: I18N.getLocale(), width: card.getBoundingClientRect().width });
    inspection.querySelector('.inspect-desc').textContent = r.short;
    inspection.setAttribute('aria-label', I18N.t('game.inspectAria', { name: r.name }));
  }
}

init().catch((e) => { document.body.innerHTML = `<div style="padding:40px;color:#e89ba4">初始化失败：${escapeHtml(e.message)}</div>`; });

/**
 * R04（审核 P2）：把一局历史**按服务端游标分页读完**（手机端；与桌面端同源实现）。
 * 追加在文件末尾，是为了不动 m.js 那条行号钉点（emoji-preserve 的 1788±25）—— 判据一字未改。
 * 续读用 nextAfter、以 seq 去重、迟到响应丢弃、失败不清空已读内容，逐条对应 §R04。
 */
async function openHistoryTranslationM(options) {
  const parent = document.querySelector?.('#m-sheet .m-sheet-body');
  const anchor = parent?.querySelector('#m-pc-history-list') ? window.WWPublicHistoryUI.timelineAnchor(parent) : null;
  const openEditorModal = (inner, modalOptions = {}) => openModal(inner, { ...modalOptions, onTeardown() {
    modalOptions.onTeardown?.();
    if (anchor && parent.isConnected && state.profileId === options.pid && options.isAlive()) window.WWPublicHistoryUI.restoreTimelineAnchor(parent, anchor);
  } });
  return window.WWPublicHistoryUI.openEditor(options, { state, getRequestGuard, I18N, el, elText, ln, lb, api, closeModalTop, openModal: openEditorModal,
    sessionStorage, document, confirm, WWIcons: window.WWIcons, DraftStore: window.WWDraftStore });
}

function gameDisplayEnvM() {
  return { state, I18N, el, ln, lb, renderEventNode, openEditor: openHistoryTranslationM,
    getPrivateToken: scope => scope === 'player:' + state.view?.me?.seat ? state.game?.playerToken : null,
    getEventNode: seq => $('#m-flow').querySelector('[data-event-seq="' + seq + '"]'),
    isGameVisible: () => !$('#m-game').classList.contains('hidden'),
    eventText: e => window.WWGameLocale.event({ ...state.view, roles: state.meta.roles }, e, I18N.getLocale()) };
}

async function historyPager(options, extra) {
  return window.WWPublicHistoryUI.paginate({ ...options, moreId: 'm-pc-history-more' }, { state, getRequestGuard, I18N, el, elText, ln, lb, api, closeModalTop, openModal,
    sessionStorage, document, confirm, WWIcons: window.WWIcons, DraftStore: window.WWDraftStore, ...(extra || {}) });
}

/* ============================================================
   移动端开屏与登录起航主界面 (#m-splash Title Screen)
   ============================================================ */

const RANDOM_NICKNAMES = [
  '纯白信徒', '银烛学者', '守夜修女', '赤誓游侠', '荒原行者',
  '冷月先知', '孤塔隐士', '鸦羽密探', '旧神侍僧', '黑曜猎手',
  '薄雾旅人', '圣血卫士', '无面戏者', '断剑骑士'
];
const PORTAL_AVATAR_IDS = ['scholar', 'hunter', 'seer', 'wolf', 'witch', 'night', 'candle', 'mask'];

let portalSelectedAvatar = 'scholar';
let selectedPortalProfileId = null;
let splashTimer = null;
let splashCompleted = false;

function getLatestUsedProfile() {
  const usable = (state.profiles || []).filter(p => !p.archivedAt);
  if (!usable.length) return null;
  const sorted = usable.slice().sort((a, b) => {
    const ta = (a.lastUsedAt ? Date.parse(a.lastUsedAt) : 0) || (a.createdAt ? Date.parse(a.createdAt) : 0) || 0;
    const tb = (b.lastUsedAt ? Date.parse(b.lastUsedAt) : 0) || (b.createdAt ? Date.parse(b.createdAt) : 0) || 0;
    return tb - ta;
  });
  return sorted[0];
}

function initMobileSplashAndPortal() {
  const splashEl = $('#m-splash');
  if (!splashEl) return;

  const isHeadless = /HeadlessChrome/i.test(navigator.userAgent) || !!navigator.webdriver || new URLSearchParams(location.search).has('skip_splash');

  // 绑定标题起航主屏事件
  $('#m-splash-lang-btn')?.addEventListener('click', toggleSplashLanguage);
  $('#m-splash-btn-select')?.addEventListener('click', openPortalProfilesModal);
  $('#m-splash-btn-enter')?.addEventListener('click', handleSplashEnterClick);

  // 绑定档案选择弹窗与新建表单弹窗事件
  $('#m-portal-profiles-close')?.addEventListener('click', closePortalProfilesModal);
  $('#m-portal-open-create-btn')?.addEventListener('click', () => {
    closePortalProfilesModal();
    openPortalCreateModal();
  });
  $('#m-portal-cancel-create')?.addEventListener('click', closePortalCreateModal);
  $('#m-portal-cancel-create-icon')?.addEventListener('click', closePortalCreateModal);
  $('#m-portal-dice-btn')?.addEventListener('click', rollRandomNickname);
  $('#m-portal-submit-create')?.addEventListener('click', submitCreatePortalProfile);

  // 选填项标签选择组
  document.querySelectorAll('#m-portal-camp-group .m-portal-tag').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#m-portal-camp-group .m-portal-tag').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
  document.querySelectorAll('#m-portal-style-group .m-portal-tag').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#m-portal-style-group .m-portal-tag').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
    });
  });

  wireSplashEvents();

  // 自动化测试环境或显式跳过参数：保持隐藏，不遮挡大厅自动化探针
  if (isHeadless) {
    splashEl.classList.add('hidden');
    splashCompleted = true;
    return;
  }

  startMobileSplash();
}

function wireSplashEvents() {
  const splashEl = $('#m-splash');
  if (!splashEl) return;
  const skipBtn = $('#m-splash-skip');
  const loadingBlock = $('#m-splash-loading-block');

  const fastForward = (e) => {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    if (splashCompleted) return;
    completeSplash();
  };

  if (skipBtn) skipBtn.addEventListener('click', fastForward);
  if (loadingBlock) loadingBlock.addEventListener('click', fastForward);
}

function startMobileSplash() {
  const splashEl = $('#m-splash');
  if (!splashEl) return;
  splashCompleted = false;
  splashEl.classList.remove('hidden', 'm-splash-fadeout');

  const fillEl = $('#m-splash-fill');
  const pctEl = $('#m-splash-percent');
  const stageEl = $('#m-splash-stage');
  const loadingBlock = $('#m-splash-loading-block');
  const readyBlock = $('#m-splash-ready-block');

  if (loadingBlock) loadingBlock.classList.remove('hidden');
  if (readyBlock) readyBlock.classList.add('hidden');

  let currentPct = 0;
  const stages = [
    { target: 28, text: '点燃烛火 · 凝聚微光', dur: 320 },
    { target: 65, text: '星界共鸣 · 灵魂契约', dur: 420 },
    { target: 92, text: '暗夜议会 · 结界展开', dur: 380 },
    { target: 100, text: '议会就绪 · 请入席', dur: 220 }
  ];

  let stepIdx = 0;
  function runStep() {
    if (splashCompleted) return;
    if (stepIdx >= stages.length) {
      completeSplash();
      return;
    }
    const step = stages[stepIdx];
    stepIdx++;
    if (stageEl) stageEl.textContent = step.text;
    const startVal = currentPct;
    const diff = step.target - startVal;
    const t0 = performance.now();

    function frame(t) {
      if (splashCompleted) return;
      const progress = Math.min(1, (t - t0) / step.dur);
      currentPct = Math.round(startVal + diff * progress);
      if (fillEl) fillEl.style.width = currentPct + '%';
      if (pctEl) pctEl.textContent = currentPct + '%';
      if (progress < 1) {
        requestAnimationFrame(frame);
      } else {
        splashTimer = setTimeout(runStep, 40);
      }
    }
    requestAnimationFrame(frame);
  }
  runStep();
}

function completeSplash() {
  if (splashCompleted) return;
  splashCompleted = true;
  clearTimeout(splashTimer);
  const fillEl = $('#m-splash-fill');
  const pctEl = $('#m-splash-percent');
  const stageEl = $('#m-splash-stage');

  if (fillEl) fillEl.style.width = '100%';
  if (pctEl) pctEl.textContent = '100%';
  if (stageEl) stageEl.textContent = '议会就绪 · 请入席';

  // 背景图绝不撤掉！在当前页面直接切换展示操作区
  setTimeout(() => {
    const loadingBlock = $('#m-splash-loading-block');
    if (loadingBlock) loadingBlock.classList.add('hidden');
    showSplashReadyBlock();
  }, 220);
}

function updateSplashLanguageButton() {
  const langBtn = $('#m-splash-lang-btn');
  if (!langBtn) return;
  const isZh = I18N.getLocale() === 'zh-CN';
  langBtn.textContent = isZh ? '🌐 简体中文' : '🌐 English';

  const selectBtn = $('#m-splash-btn-select');
  if (selectBtn) selectBtn.textContent = isZh ? '选择档案' : 'Select Profile';

  const enterBtn = $('#m-splash-btn-enter');
  if (enterBtn) enterBtn.textContent = isZh ? '进入游戏' : 'Enter Game';

  const subEl = $('#m-splash-sub');
  if (subEl) subEl.textContent = isZh ? '月夜议会 · 逻辑与伪装的博弈' : 'The Moonlit Council · Logic & Deception';
}

function toggleSplashLanguage() {
  const cur = I18N.getLocale();
  const next = cur === 'zh-CN' ? 'en-US' : 'zh-CN';
  I18N.setLang(next);
  if (window.WWIcons) window.WWIcons.mount(document);
  updateSplashLanguageButton();
  renderSplashProfileCard();
}

function showSplashReadyBlock() {
  const readyBlock = $('#m-splash-ready-block');
  if (!readyBlock) return;

  const usable = (state.profiles || []).filter(p => !p.archivedAt);
  if (usable.length > 0) {
    const latest = getLatestUsedProfile();
    if (selectedPortalProfileId && usable.some(p => p.id === selectedPortalProfileId)) {
      // 保留当前选中的档案
    } else {
      selectedPortalProfileId = (state.profileId && usable.some(p => p.id === state.profileId)) ? state.profileId : (latest ? latest.id : usable[0].id);
    }
  } else {
    selectedPortalProfileId = null;
  }

  updateSplashLanguageButton();
  renderSplashProfileCard();
  syncSplashEnterButtonState();
  renderPortalAvatarPicker();
  readyBlock.classList.remove('hidden');
}

function syncSplashEnterButtonState() {
  const enterBtn = $('#m-splash-btn-enter');
  if (!enterBtn) return;
  const usable = (state.profiles || []).filter(p => !p.archivedAt);
  const hasValidProfile = !!(selectedPortalProfileId && usable.some(p => p.id === selectedPortalProfileId));

  if (hasValidProfile) {
    enterBtn.removeAttribute('aria-disabled');
    enterBtn.classList.remove('m-portal-btn-dimmed');
  } else {
    enterBtn.setAttribute('aria-disabled', 'true');
    enterBtn.classList.add('m-portal-btn-dimmed');
  }
}

function renderSplashProfileCard() {
  const wrap = $('#m-splash-profile-card-wrap');
  if (!wrap) return;
  wrap.innerHTML = '';

  const usable = (state.profiles || []).filter(p => !p.archivedAt);
  const isZh = I18N.getLocale() === 'zh-CN';
  const currentProfile = usable.find(p => p.id === selectedPortalProfileId);

  if (currentProfile) {
    const card = el('div', 'm-splash-profile-card');
    card.setAttribute('role', 'button');
    card.setAttribute('tabindex', '0');

    const avWrap = el('div', 'm-splash-profile-avatar');
    renderAvatarInto(avWrap, currentProfile);
    card.appendChild(avWrap);

    const info = el('div', 'm-splash-profile-info');
    const nick = el('div', 'm-splash-profile-nick', I18N.profileName(currentProfile) || currentProfile.nickname);
    info.appendChild(nick);

    const meta = el('div', 'm-splash-profile-meta');
    const isLatest = currentProfile.id === getLatestUsedProfile()?.id;
    const badgeText = isLatest ? (isZh ? '最新使用' : 'Recently Used') : (isZh ? '当前席位' : 'Current Profile');
    const badge = el('span', 'm-splash-profile-badge', badgeText);
    meta.appendChild(badge);

    const bioText = (currentProfile.bio || '').trim();
    if (bioText) {
      const desc = el('span', 'm-splash-profile-desc', bioText);
      meta.appendChild(desc);
    }
    info.appendChild(meta);
    card.appendChild(info);

    const hint = el('div', 'm-splash-profile-hint', isZh ? '▾ 切换档案' : '▾ Switch');
    card.appendChild(hint);

    card.addEventListener('click', openPortalProfilesModal);
    wrap.appendChild(card);
  } else {
    // 暂无可用档案状态卡片
    const empty = el('div', 'm-splash-profile-card');
    empty.setAttribute('role', 'button');
    empty.setAttribute('tabindex', '0');

    const icon = el('div', 'm-splash-profile-avatar', '👤');
    const info = el('div', 'm-splash-profile-info');
    const title = el('div', 'm-splash-profile-nick', isZh ? '尚未创建旅人档案' : 'No Profile Found');
    const desc = el('div', 'm-splash-profile-desc', isZh ? '点击创建档案入席 AI 狼人杀' : 'Click to create profile');
    info.append(title, desc);

    const hint = el('div', 'm-splash-profile-hint', isZh ? '＋ 创建档案' : '＋ Create');
    empty.append(icon, info, hint);
    empty.addEventListener('click', openPortalCreateModal);
    wrap.appendChild(empty);
  }
}

function handleSplashEnterClick() {
  const enterBtn = $('#m-splash-btn-enter');
  const usable = (state.profiles || []).filter(p => !p.archivedAt);
  if (!selectedPortalProfileId || !usable.some(p => p.id === selectedPortalProfileId) || enterBtn?.disabled) {
    flash(I18N.getLocale() === 'zh-CN' ? '请先创建档案才能进入游戏' : 'Please create a profile before entering');
    openPortalCreateModal();
    return;
  }
  enterGameFromSplash();
}

function enterGameFromSplash() {
  if (!selectedPortalProfileId) return;
  onSelectProfile(selectedPortalProfileId);
  const splashEl = $('#m-splash');
  if (splashEl) {
    splashEl.classList.add('m-splash-fadeout');
    setTimeout(() => {
      splashEl.classList.add('hidden');
    }, 380);
  }
  showScreen('m-boards');
  const playBtn = $('#m-play-new');
  if (playBtn) playBtn.focus();
}

function openPortalProfilesModal() {
  const modal = $('#m-portal-profiles-modal');
  if (!modal) return;
  renderPortalProfiles();
  modal.classList.remove('hidden');
}

function closePortalProfilesModal() {
  const modal = $('#m-portal-profiles-modal');
  if (modal) modal.classList.add('hidden');
}

function renderPortalProfiles() {
  const listEl = $('#m-portal-profiles-list');
  if (!listEl) return;
  listEl.innerHTML = '';

  const usable = (state.profiles || []).filter(p => !p.archivedAt);
  const isZh = I18N.getLocale() === 'zh-CN';

  usable.forEach(p => {
    const isSelected = p.id === selectedPortalProfileId;
    const card = el('div', 'm-portal-card' + (isSelected ? ' selected' : ''));
    card.dataset.pid = p.id;

    const avWrap = el('div', 'm-portal-card-avatar');
    renderAvatarInto(avWrap, p);
    card.appendChild(avWrap);

    const info = el('div', 'm-portal-card-info');
    const nick = el('div', 'm-portal-card-nick', I18N.profileName(p) || p.nickname);
    info.appendChild(nick);

    const isLatest = p.id === getLatestUsedProfile()?.id;
    const badgeText = isLatest ? (isZh ? '最新使用' : 'Recently Used') : (isZh ? '本机档案' : 'Saved Profile');
    const badge = el('div', 'm-portal-card-badge', badgeText);
    info.appendChild(badge);
    card.appendChild(info);

    if (isSelected) {
      const check = el('div', 'm-portal-card-check', '✓');
      card.appendChild(check);
    }

    card.addEventListener('click', () => {
      selectedPortalProfileId = p.id;
      closePortalProfilesModal();
      renderSplashProfileCard();
      syncSplashEnterButtonState();
    });

    listEl.appendChild(card);
  });
}

function renderPortalAvatarPicker() {
  const pickerEl = $('#m-portal-avatar-picker');
  if (!pickerEl || pickerEl.childElementCount > 0) return;
  pickerEl.innerHTML = '';

  PORTAL_AVATAR_IDS.forEach(id => {
    const btn = el('button', 'm-portal-avatar-item' + (id === portalSelectedAvatar ? ' selected' : ''));
    btn.type = 'button';
    btn.dataset.avatarId = id;
    const symbolId = window.WWAvatarBadge ? window.WWAvatarBadge.symbolId(id) : ('wwAv' + id.charAt(0).toUpperCase() + id.slice(1));
    btn.innerHTML = `<svg class="ww-avatar-badge" viewBox="0 0 24 24" width="28" height="28" focusable="false"><use href="#${symbolId}" xlink:href="#${symbolId}"/></svg>`;

    btn.addEventListener('click', () => {
      portalSelectedAvatar = id;
      pickerEl.querySelectorAll('.m-portal-avatar-item').forEach(b => {
        b.classList.toggle('selected', b.dataset.avatarId === id);
      });
    });

    pickerEl.appendChild(btn);
  });
}

function openPortalCreateModal() {
  const modal = $('#m-portal-create-modal');
  if (!modal) return;
  modal.classList.remove('hidden');

  const nickInput = $('#m-portal-nick-input');
  if (nickInput) {
    nickInput.value = '';
    nickInput.focus();
  }
  const enInput = $('#m-portal-en-name');
  if (enInput) enInput.value = '';
  const bioInput = $('#m-portal-bio-input');
  if (bioInput) bioInput.value = '';

  portalSelectedAvatar = 'scholar';
  const pickerEl = $('#m-portal-avatar-picker');
  if (pickerEl) {
    pickerEl.querySelectorAll('.m-portal-avatar-item').forEach(b => {
      b.classList.toggle('selected', b.dataset.avatarId === 'scholar');
    });
  }
}

function closePortalCreateModal() {
  const modal = $('#m-portal-create-modal');
  if (modal) modal.classList.add('hidden');
}

function rollRandomNickname() {
  const input = $('#m-portal-nick-input');
  if (!input) return;
  const rand = RANDOM_NICKNAMES[Math.floor(Math.random() * RANDOM_NICKNAMES.length)];
  input.value = rand;
}

async function submitCreatePortalProfile() {
  const input = $('#m-portal-nick-input');
  const enInput = $('#m-portal-en-name');
  const bioInput = $('#m-portal-bio-input');
  const btn = $('#m-portal-submit-create');

  let nick = (input?.value || '').trim();
  if (!nick) {
    flash('请输入玩家昵称或点击随机代号');
    if (input) input.focus();
    return;
  }

  const englishName = (enInput?.value || '').trim();
  let rawBio = (bioInput?.value || '').trim();

  // 获取选中的阵营与风格标签
  const activeCampEl = document.querySelector('#m-portal-camp-group .m-portal-tag.active');
  const activeStyleEl = document.querySelector('#m-portal-style-group .m-portal-tag.active');
  const campText = activeCampEl ? activeCampEl.textContent.trim() : '';
  const styleText = activeStyleEl ? activeStyleEl.textContent.trim() : '';

  let finalBio = rawBio;
  if (campText && styleText) {
    const tagPrefix = `[${campText} · ${styleText}]`;
    finalBio = rawBio ? `${tagPrefix} ${rawBio}` : tagPrefix;
  }
  if (window.WWProfileState && typeof window.WWProfileState.clampProfileText === 'function') {
    finalBio = window.WWProfileState.clampProfileText(finalBio, window.WWProfileState.BIO_MAX);
  }

  const audioEnabled = $('#m-portal-audio-enable')?.checked ?? true;
  const reducedMotion = $('#m-portal-reduced-motion')?.checked ?? false;

  const payload = {
    nickname: nick,
    avatarId: portalSelectedAvatar || 'scholar',
    bio: finalBio,
    preferences: {
      uiLocale: I18N.getLocale(),
      audioLocale: I18N.getLocale(),
      audioEnabled: !!audioEnabled,
      reducedMotion: !!reducedMotion
    }
  };
  if (englishName) {
    payload.englishName = englishName;
  }

  if (btn) btn.disabled = true;
  try {
    const res = await api('POST', '/api/profiles', payload);
    if (res?.profile) {
      await loadProfiles();
      selectedPortalProfileId = res.profile.id;
      closePortalCreateModal();
      renderSplashProfileCard();
      syncSplashEnterButtonState();
      flash('已成功创建新档案：' + nick);
    }
  } catch (err) {
    flash('创建档案失败：' + (err.message || '未知错误'));
  } finally {
    if (btn) btn.disabled = false;
  }
}

window.openSplashPortal = () => {
  startMobileSplash();
};

/**
 * 玩家等级与经验进阶体系
 * 根据对局与胜局累积经验值，驱动等级与经验条提升
 */
const PLAYER_LEVEL_TIERS = [
  { lvl: 1, max: 150, title: '新手旅人', titleEn: 'Novice Traveler' },
  { lvl: 2, max: 350, title: '见习推理家', titleEn: 'Apprentice Detective' },
  { lvl: 3, max: 650, title: '暗夜执灯人', titleEn: 'Lantern Bearer' },
  { lvl: 4, max: 1050, title: '真理追寻者', titleEn: 'Truth Seeker' },
  { lvl: 5, max: 1600, title: '月下密语者', titleEn: 'Moonlit Whisperer' },
  { lvl: 6, max: 2300, title: '议会智囊', titleEn: 'Council Mastermind' },
  { lvl: 7, max: 3200, title: '潜影巡夜使', titleEn: 'Shadow Inquisitor' },
  { lvl: 8, max: 4300, title: '心渊洞察者', titleEn: 'Abyss Seer' },
  { lvl: 9, max: 5600, title: '月下大博弈家', titleEn: 'Grand Strategist' },
  { lvl: 10, max: 999999, title: '月夜大议长', titleEn: 'Supreme Speaker' }
];

function getProfileLevelInfo(p) {
  if (!p) {
    return {
      level: 1,
      title: '新手旅人',
      titleEn: 'Novice Traveler',
      totalExp: 50,
      expInLevel: 50,
      expNeeded: 150,
      progressPct: 33,
      isMax: false,
      wins: 0,
      totalGames: 0,
      winRateText: '暂无'
    };
  }

  const st = state.profileStatsCache?.[p.id] || null;
  const wins = Number(st?.wins || 0);
  const losses = Number(st?.losses || 0);
  const totalGames = Number(st?.total || 0);
  const mockGames = Number(st?.byBucket?.mock || 0);
  const decided = wins + losses;
  const rate = decided > 0 ? Math.round((wins / decided) * 100) + '%' : (I18N.getLocale() === 'en-US' ? 'N/A' : '暂无');

  const exp = Math.max(50, 50 + wins * 120 + losses * 50 + mockGames * 30);

  let currentTier = PLAYER_LEVEL_TIERS[0];
  let prevMax = 0;
  for (let i = 0; i < PLAYER_LEVEL_TIERS.length; i++) {
    if (exp < PLAYER_LEVEL_TIERS[i].max || i === PLAYER_LEVEL_TIERS.length - 1) {
      currentTier = PLAYER_LEVEL_TIERS[i];
      break;
    }
    prevMax = PLAYER_LEVEL_TIERS[i].max;
  }

  const lvl = currentTier.lvl;
  const isMax = lvl >= 10;
  const expInLevel = Math.max(0, exp - prevMax);
  const expNeeded = isMax ? 1 : (currentTier.max - prevMax);
  const progressPct = isMax ? 100 : Math.min(100, Math.floor((expInLevel / expNeeded) * 100));

  return {
    level: lvl,
    title: currentTier.title,
    titleEn: currentTier.titleEn,
    totalExp: exp,
    expInLevel,
    expNeeded,
    progressPct,
    isMax,
    wins,
    totalGames,
    winRateText: rate
  };
}

function updateHomeProfileHeaderLevel(p) {
  const lvlBadge = $('#m-profile-hero-lvl');
  const titleTag = $('#m-profile-hero-title-tag');
  const expFill = $('#m-profile-hero-exp-fill');
  const expNum = $('#m-profile-hero-exp-num');
  if (!lvlBadge) return;

  const isEn = I18N.getLocale() === 'en-US';
  const info = getProfileLevelInfo(p);

  lvlBadge.textContent = 'Lv.' + info.level;
  if (titleTag) titleTag.textContent = isEn ? info.titleEn : info.title;
  if (expFill) expFill.style.width = info.progressPct + '%';
  if (expNum) expNum.textContent = `${info.expInLevel} / ${info.expNeeded} EXP`;

  if (p && (!state.profileStatsCache || !state.profileStatsCache[p.id])) {
    api('GET', `/api/profiles/${p.id}/stats`).then(st => {
      state.profileStatsCache = state.profileStatsCache || {};
      state.profileStatsCache[p.id] = st;
      if (state.profileId === p.id) {
        updateHomeProfileHeaderLevel(p);
      }
    }).catch(() => {});
  }
}

function renderPcLevelExpCard(p) {
  const isEn = I18N.getLocale() === 'en-US';
  const info = getProfileLevelInfo(p);

  const container = el('div', 'pc-level-wrap');

  const card = el('div', 'pc-level-card');
  const head = el('div', 'pc-level-head');
  const badge = el('div', 'pc-level-badge');
  badge.innerHTML = `<span>Lv.${info.level}</span><span class="tag">${isEn ? info.titleEn : info.title}</span>`;
  const meta = el('div', 'pc-level-exp-meta', `${info.expInLevel} / ${info.expNeeded} EXP (${info.progressPct}%)`);
  head.append(badge, meta);

  const track = el('div', 'pc-level-bar-track');
  const fill = el('div', 'pc-level-bar-fill');
  fill.style.width = info.progressPct + '%';
  track.appendChild(fill);

  const hint = el('p', 'pc-level-sub-hint');
  const needNext = Math.max(0, info.expNeeded - info.expInLevel);
  hint.textContent = isEn
    ? (info.isMax ? 'Maximum Level reached · Honorable Speaker' : `Needs ${needNext} EXP for next level · Play matches to level up`)
    : (info.isMax ? '已达到最高等级 · 尊贵的大议长' : `距离下一级还需 ${needNext} EXP · 完成对局可积累经验与威望`);

  card.append(head, track, hint);
  container.appendChild(card);

  const grid = el('div', 'pc-quick-stats');
  const statList = isEn ? [
    { val: info.winRateText, lbl: 'Win Rate' },
    { val: String(info.totalGames), lbl: 'Matches' },
    { val: String(info.wins), lbl: 'Victories' },
    { val: String(info.totalExp), lbl: 'Total EXP' },
  ] : [
    { val: info.winRateText, lbl: '胜率' },
    { val: String(info.totalGames), lbl: '总对局' },
    { val: String(info.wins), lbl: '胜场' },
    { val: String(info.totalExp), lbl: '总经验' },
  ];

  for (const s of statList) {
    const item = el('div', 'pc-stat-item');
    const v = el('div', 'pc-stat-val', s.val);
    const l = el('div', 'pc-stat-lbl', s.lbl);
    item.append(v, l);
    grid.appendChild(item);
  }
  container.appendChild(grid);

  return container;
}

// ---------------- 资料中心三模块系统与首页继续按钮状态同步 ----------------
state.codexModule = 'hub';

function enterCodexHubState() {
  state.codexModule = 'hub';
  const hub = $('#m-codex-hub');
  const cards = $('#m-codex-cards');
  const rb = $('#m-codex-rulebook');
  const title = $('#m-codex-title');
  if (hub) hub.classList.remove('hidden');
  if (cards) cards.classList.add('hidden');
  if (rb) rb.classList.add('hidden');
  if (title) I18N.bind(title, 'm.navReference');
}

function openCodexCardsModule() {
  state.codexModule = 'cards';
  const hub = $('#m-codex-hub');
  const cards = $('#m-codex-cards');
  const rb = $('#m-codex-rulebook');
  const title = $('#m-codex-title');
  if (hub) hub.classList.add('hidden');
  if (rb) rb.classList.add('hidden');
  if (cards) cards.classList.remove('hidden');
  if (title) I18N.bind(title, 'codex.title');
  window.Codex.mount({
    meta: state.meta,
    mode: 'pages',
    artBase: '../assets/roles/',
    counts: () => (state.view && state.view.board && state.view.board.roles) || state.boardCounts || {},
    onPick: showCodexDetail,
    onInspect: (rid) => { if (rid) openInspect(rid); },
    onRulebook: openRulebook,
  });
}

function openCodexRulebookModule() {
  state.codexModule = 'rulebook';
  const hub = $('#m-codex-hub');
  const cards = $('#m-codex-cards');
  const rb = $('#m-codex-rulebook');
  const title = $('#m-codex-title');
  if (hub) hub.classList.add('hidden');
  if (cards) cards.classList.add('hidden');
  if (rb) rb.classList.remove('hidden');
  if (title) I18N.bind(title, 'reference.title');
  const container = $('#m-rulebook-container');
  if (container && window.Rulebook && window.Rulebook.render) {
    container.innerHTML = '';
    window.Rulebook.render(container, {
      mode: 'paged',
      effective: {
        active: !!(state.game && state.view),
        rules: state.view?.rules || state.rules,
        meta: state.meta?.ruleMeta,
        roles: state.meta?.roles,
        version: state.view?.rulesetVersion,
      },
    });
  }
}

function handleCodexBackNavigation() {
  if (state.codexModule === 'cards' || state.codexModule === 'rulebook') {
    enterCodexHubState();
    return true;
  }
  return false;
}

function initReferenceHubSystem() {
  const rulebookBtn = $('#m-hub-rulebook');
  if (rulebookBtn) rulebookBtn.addEventListener('click', openCodexRulebookModule);

  const resumeGo = $('#m-resume-go');
  if (resumeGo) {
    const syncResumeBtnState = () => {
      const hasResume = !!state.resume;
      resumeGo.disabled = !hasResume;
      resumeGo.classList.toggle('disabled', !hasResume);
      resumeGo.title = hasResume
        ? (I18N.t('resume.continue') || '继续对局')
        : (I18N.t('home.emptyResumeHint') || '暂无进行中对局');
    };
    const origResumeCard = loadResumeCard;
    if (typeof origResumeCard === 'function') {
      loadResumeCard = async function () {
        const res = await origResumeCard.apply(this, arguments);
        syncResumeBtnState();
        return res;
      };
    }
    syncResumeBtnState();
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initReferenceHubSystem);
} else {
  initReferenceHubSystem();
}
