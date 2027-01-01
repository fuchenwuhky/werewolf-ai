/**
 * app.js — AI 狼人杀前端（原生 JS，无依赖）
 */
'use strict';

// ---------------- 全局状态 ----------------
const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, html) => { const d = document.createElement(tag); if (cls) d.className = cls; if (html != null) d.innerHTML = html; return d; };
// 整改（计划 §2.1 / 审核 P1-5）：不可信内容（模型输出、昵称、服务端消息）专用 —— 永远 textContent
const elText = (tag, cls, text) => { const d = document.createElement(tag); if (cls) d.className = cls; if (text != null) d.textContent = String(text); return d; };
const ln = (tag, cls, key, vars) => I18N.bind(elText(tag, cls, ''), key, vars);
function lb(cls, key, icon, vars) {
  const button = ln('button', cls, key, vars);
  I18N.bind(button, key, vars, 'aria-label');
  if (icon) { button.setAttribute('data-ww-icon', icon); window.WWIcons.mount(button); }
  return button;
}

/**
 * 推送看门狗阈值：服务端心跳约 16s（src/api.js 的 STREAM_TICK_MS × STREAM_PING_TICKS），
 * 这里取 36s = 2 个心跳周期 + 余量，容忍丢一次心跳。绝不能小于心跳周期，否则正常空闲会误杀连接。
 */
const STREAM_DEAD_MS = 36000;

const state = {
  meta: null,            // {roles, boards, ruleMeta, defaultRules}
  setup: { boardCounts: null, boardId: 'adv12', rules: null, mode: 'play', mySeat: 'random' },
  game: null,            // {gameId, playerToken, godToken, mock}
  view: null,            // 最近一次 view 响应
  afterSeq: 0,
  pollTimer: null,
  // SSE 推送（P2-2）：两条流 + 各自最近一帧 + 看门狗时间戳
  stream: null, godStream: null, streamWatchdog: null, lastStreamAt: 0,
  playerView: null, godView: null,
  coachSig: null, // 教练面板的重绘签名（内容没变就不重建 DOM）
  ready: false,   // 初始化（拉取 meta/config 并绑定事件）是否完成：没完成时点击要明说，不能毫无反应
  godMode: false,
  godToolsOpen: false,
  godLogAfter: 0,
  roleShown: false, roleRevealed: false,
  displayedEvents: new Map(), // Only events delivered to the currently selected viewer and already broadcast.
  seatNames: {},
  tags: {},              // 身份标记（仅玩家自己的笔记）：{seat: roleId}（旧格式，仅迁移期兼容读取）
  profileId: null,       // 当前选中的玩家档案 UUID（PROF-01）；null = 尚未加载完成
  profiles: [],          // GET /api/profiles 缓存（含已归档）
  anno: { rev: 0, seats: {}, loaded: false, gameId: null }, // 本局私人标注（NOTE-02/03）：{seat: V2标注}
  lastView: null,        // 最近一次玩家视图：圆桌要从"选目标"里重绘，必须留一份
  voteTally: {},         // 最近一次亮票的票数（画在圆桌圆心与座位角标上），阶段切换即清空
  // ---- FIN-05/10：局中布局与增量渲染状态 ----
  seatNodes: new Map(),  // 圆桌座位节点（以 seat 为 key 复用，发言字块更新不清空重建）
  seatListNodes: new Map(), // 列表视图座位行节点（与圆桌共用同一份选择状态）
  seatStructKey: '',     // 座位结构签名（人数/我的座位/视角）：变化才全量重建，否则逐座位补丁
  seatView: 'ring',      // 座位视图：'ring' 圆桌 | 'list' 列表（记住选择，切换不清草稿）
  notesCollapsed: true,
  notesChoice: false, // Empty notes start closed; an explicit toggle wins over later loads.
  newMsgCount: 0,        // 用户上翻历史期间累计的新发言条数（新消息胶囊）
  modalReturnFocus: null,// 最上层模态的焦点来源（关闭后焦点回来源）
  gameMeta: null,        // 懒加载的当前局元数据（mock 等，视图负载里没有；结算标识用）
  lastErrSig: null,      // 上一条已提示的对局异常（避免每帧重复追加）
  notesModeBound: false, // 笔记右栏的媒体查询监听只注册一次
  // ---- M2-d §5.2/§8.2：切档守卫要读的两个"未保存"信号（判据留在各自的弹层里，这里只存引用）----
  noteDirty: null,        // 笔记弹层的 dirty()（弹层关闭即清空，避免关闭后仍报"有草稿"）
  profileFormOpen: false, // 资料编辑弹层是否还开着
  profileFormDirty: null, // 资料编辑弹层的 dirty()（同上）
  setupDraftProfileId: null, // 当前 state.setup 的**归属档案**（切档不继承上一档案草稿的判定依据）
  setupAiRoster: null, // Setup-only source text and English copies; replaced before another profile is painted.
};

/**
 * M2-d（计划书 §5.2/§5.3/§8.2）五条共享纯逻辑模块的**薄接线**。
 * 判断与状态机全部在 `web/shared/` 里（Node 单测直接覆盖），这里只做"谁触发、画哪块 DOM"：
 *   · prefs-queue.js   —— 偏好写入串行 + 合并 + 409 恢复；
 *   · request-guard.js —— 异步请求的档案绑定与代次（迟到响应不得覆盖新档案页面）；
 *   · switch-guard.js  —— 切档确认/延后、归档阻止原因、返回首页≠终止；
 *   · draft-store.js   —— 草稿按档案隔离 / 按 owner+gameId+seat 归属 / 不含密钥；
 *   · stats-bucket.js  —— 战绩分桶与胜率（分母为零显示"暂无"）。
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
    context: () => !$('#screen-game').classList.contains('hidden') && state.game?.gameId
      ? { gameId: state.game.gameId, viewer: `${state.godMode ? 'god' : 'player'}:${state.view?.me?.seat || 0}` } : { gameId: 'preview', viewer: 'preview' },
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
    onFailure: out => {
      const status = $('#pref-status');
      if (status) status.textContent = I18N.t(out?.status === 'conflict' ? 'preferences.conflict' : 'preferences.failed');
    },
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

/** §5.2 本窗口是否有未保存的**资料或笔记**（切档先确认；别的窗口切档只提示、不销毁） */
function hasUnsavedDraft() {
  if (typeof state.reviewDisplayDirty === 'function' && state.reviewDisplayDirty()) return true;
  try {
    if (typeof state.noteDirty === 'function' && state.noteDirty()) return true;
    if (state.profileFormOpen && typeof state.profileFormDirty === 'function' && state.profileFormDirty()) return true;
  } catch (_) { /* 守卫自身不许把切档弄卡 */ }
  return false;
}

// ---------------- B1c 开局草稿：按档案持久化，切档不继承 ----------------
/** 把设置屏当前的值落到"它所属档案"的草稿键上（事件委托统一调它，见 init） */
function persistSetupDraft() {
  if (!state.setupDraftProfileId || !state.meta) return;
  syncWizardFromSetup();
}

/**
 * 把某份草稿画到设置屏上（draft 为 null ⇒ 回到该档案的默认值）。
 * 顺序与 init 里的初始渲染一致：先落 state，再按既有渲染函数重画 ——
 * 不新增第二套渲染路径（否则"草稿恢复后的界面"和"正常界面"会长成两个样子）。
 */
function applySetupDraft(draft) {
  if (!state.meta) return;
  // Only called at initial load or a profile change, never while editing the current form.
  const d = draft || {};
  $('#ai-names').replaceChildren(); $('#ai-personas').replaceChildren();
  state.setupAiRoster = window.AICast.createSetupRoster(state.meta, d.aiRoster || d.players);
  const restored = window.WWSetupWizard.restoreBoardRules(d, state.meta);
  state.setup.rules = restored.rules;
  state.setup.mySeat = 'random';
  // ⚠ Participation (play/watch) and billing/model mode (mock/real) are separate axes.
  state.setup.mode = (d.participation === 'play' || d.participation === 'watch') ? d.participation
    : ((d.mode === 'play' || d.mode === 'watch') ? d.mode : 'play');
  const owner = state.profiles.find(p => p.id === state.profileId);
  $('#my-name').value = typeof d.nickname === 'string' ? d.nickname : owner?.nickname || '';
  $('#my-name').dataset.touched = typeof d.nickname === 'string' ? '1' : '';
  const mockChoice = $('#use-mock');
  if ($('#content-locale')) $('#content-locale').value = window.WWLocaleState.normalizeLocale(d.contentLocale, I18N.getLocale());
  if (mockChoice) mockChoice.checked = d.mode === 'real' ? false : (d.mode === 'mock' || !draft ? true : mockChoice.checked);
  state.setup.boardId = restored.boardId; state.setup.boardCounts = restored.boardCounts;
  const restoredSeat = d.mySeat || 'random';
  state.setup.mySeat = restoredSeat;
  renderBoardTemplateSelect();
  renderBoardEditor();
  renderRulesEditor();
  renderSeatsSelect(restoredSeat);
  const radio = document.querySelector(`input[name=mode][value="${state.setup.mode}"]`);
  if (radio) radio.checked = true;
  const playOptions = $('#play-options');
  if (playOptions) playOptions.classList.toggle('hidden', state.setup.mode !== 'play');
  const seatSel = $('#my-seat');
  if (seatSel) seatSel.value = state.setup.mySeat;
  renderAiNames(true);
  renderPersonas(false);
  renderSetupDigest();
  if (restored.repaired) setSetupError(I18N.t('setup.draftRepaired'));
}

/** 切档/首次加载统一入口：换草稿归属 + 画该档案自己的草稿（没有则回默认值） */
function loadSetupDraftFor(profileId) {
  state.setupDraftProfileId = profileId || null;
  setupWiz = newWizard();
  applySetupDraft(setupWiz.snapshot());
}

/**
 * 阶段值 → 中文名：**唯一真值在 web/shared/phase-label.js**（与手机端 m.js 引用的是同一个文件、
 * 同一个对象，不是两份拷贝）。两端原来各写一张逐字相同的表，单边改一个文案不会有任何测试发现；
 * 现在改成引用，键集合与文案由 test/phase-label.test.js 的冻结台账逐字钉住。
 * 这里只保留这个名字，是为了不动下面 4 处使用点（`PHASE_LABEL[phase] || phase` 的兜底语义不变）。
 */
const PHASE_LABEL = window.WWPhaseLabel.PHASE_LABEL;

// 座位视图偏好（FIN-05）：圆桌 / 列表记住上一次选择
// AC-10：左栏 240px 塞 12 人圆桌（座位 56px/姓名 10px）不可读——默认用列表视图；
// 圆桌作为可切换的展示模式保留，用户显式选过就记住（含 ring）。
try {
  const savedSeatView = localStorage.getItem('ww_seat_view');
  state.seatView = savedSeatView === 'ring' ? 'ring' : 'list';
} catch (_) { state.seatView = 'list'; }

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
    err.status = res.status; // 409 并发冲突等按状态码精确判定（错误文案不可靠）
    err.errorCode = data.errorCode; err.params = data.params || {}; err.response = data;
    throw err;
  }
  return data;
}

/**
 * 头像三接口（§4.3）的请求体是**原始 PNG 字节**，而 api() 只发 JSON、只会带
 * `Content-Type: application/json` —— 服务端对头像上传要求 Content-Type 精确等于 `image/png`
 * （带参数即 415），所以这里必须另走一次 fetch。错误口径与 api() 对齐：
 * 401 仍然弹局域网配对门（LAN 模式下未配对），其余按状态码抛给调用方。
 */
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

/**
 * 核心导航/操作图标的接线（计划书 §3 第 78 行前半句）。
 *
 * 图标本身只有一份定义：`web/shared/icons.js` 里的 39 个 `<symbol>`（每个使用点一行 `<use>`）。
 * 这里两个函数只负责"把徽记和文案拼到一起"：
 *   · ico(id)             → 一枚徽记（currentColor，不写死色值）
 *   · icoLabel(id, text)  → 徽记 + **去掉前导图标字形**的文案（`⚙ 设置` → 徽记 + `设置`）
 * 去掉的只是**标签开头那个图标位**，文案内部与之后的 emoji 一律不动 —— 聊天内容、
 * 玩家姓名、角色/状态语义字形都不经过这两个函数（见 icons.js 文件头的位置判据）。
 */
function ico(id) { return window.WWIcons.iconMarkup(id); }
function icoLabel(id, text) { return window.WWIcons.labelMarkup(id, text); }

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
  // 中文输入法 composing 期间 Enter 不触发（FIN-03）：数字键盘下罕见，但守卫必须一致
  wrap.querySelector('#pair-code').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !isComposing(e)) go(); });
  wrap.querySelector('#pair-code').focus();
}

// ---------------- 设置页 ----------------
const lobbyScrollPositions = new Map();
let replayingNavigation = false;
function rememberLobbyRoute(view, step) {
  if (replayingNavigation) return;
  const current = history.state || {};
  const route = { wwPage: view, wwStep: step };
  if (current.wwPage === view && current.wwStep === step) return;
  try { history[current.wwPage ? 'pushState' : 'replaceState'](route, ''); } catch (_) { /* restricted browser history */ }
}
window.addEventListener('popstate', (event) => {
  const route = event.state;
  if (!route?.wwPage) return;
  if (!desktopConfigBeforeLeave()) {
    history.pushState({ wwPage: $('#screen-setup').dataset.view, wwStep: Number($('#setup-section').dataset.step || 0) }, '');
    return;
  }
  if (!$('#screen-game').classList.contains('hidden') && state.game) {
    if (confirm('返回大厅？对局会保留，可稍后继续。')) backHome();
    else history.pushState({ wwPage: 'game' }, '');
    return;
  }
  if ($('#modal-root').children.length) {
    (state.modalDismiss || closeModal)();
    history.pushState({ wwPage: $('#screen-setup').dataset.view }, '');
    return;
  }
  replayingNavigation = true;
  showScreen('screen-setup');
  if (route.wwPage === 'player') void openPlayerCenter();
  else if (route.wwPage === 'history') void openHistoryPage();
  else if (route.wwPage === 'rulebook') openRulebookPage();
  else if (route.wwPage === 'settings') openSettingsPage();
  else if (route.wwPage === 'wizard') openSetupWizard(route.wwStep || 0);
  else setLobbyView('lobby');
  replayingNavigation = false;
});

function setLobbyView(view) {
  const screen = $('#screen-setup');
  const setup = $('#setup-section');
  if (!screen || !setup) return;
  const scroll = $('#screen-setup .setup-scroll');
  if (screen.dataset.view && screen.dataset.view !== view) lobbyScrollPositions.set(screen.dataset.view, scroll.scrollTop);
  const changed = screen.dataset.view !== view;
  if (changed && !desktopConfigBeforeLeave()) return false;
  if (changed) state.pageEpoch = (state.pageEpoch || 0) + 1;
  if (view !== 'settings') {
    desktopSettingsReturn = null; $('#settings-return').hidden = true; $('#btn-save-return').hidden = true;
  }
  screen.dataset.view = view;
  if (view !== 'wizard') rememberLobbyRoute(view);
  setup.hidden = view !== 'settings' && view !== 'wizard';
  $('#history-page').hidden = view !== 'history';
  $('#rulebook-page').hidden = view !== 'rulebook';
  $('#player-page').hidden = view !== 'player';
  window.WWPresentation.closeNavigation();
  if (view === 'settings') {
    setup.dataset.page = 'settings';
    delete setup.dataset.step;
  } else if (view === 'wizard') {
    setup.dataset.page = 'wizard';
  }
  const active = { lobby: 'entry-lobby', history: 'entry-history', rulebook: 'entry-rulebook', settings: 'entry-settings', wizard: 'entry-lobby' }[view];
  for (const id of ['entry-lobby', 'entry-history', 'entry-rulebook', 'entry-settings']) {
    const node = $(`#${id}`);
    if (node) { if (id === active) node.setAttribute('aria-current', 'page'); else node.removeAttribute('aria-current'); }
  }
  const titleKey = { lobby: 'app.title', player: 'home.playerCenter', history: 'home.history', rulebook: 'home.rulebook', settings: 'home.settingsPage', wizard: 'home.wizardPage' }[view];
  const title = $('#app-title');
  if (title && titleKey) I18N.bind(title, titleKey);
  if (view === 'player') {
    I18N.bind($('#player-page-title'), 'home.playerCenter');
    I18N.bind($('#player-page .setup-page-head > p:not(.ng-inscription)'), 'profile.pageHint');
    I18N.bind($('#player-page-back'), 'm.back');
  }
  if (scroll) scroll.scrollTop = lobbyScrollPositions.get(view) || 0;
  const heading = view === 'lobby' ? $('#app-title') : view === 'player' ? $('#player-page-title') : view === 'history' ? $('#history-page-title') : view === 'rulebook' ? $('#rulebook-page-title') : $('#setup-page-title');
  if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  if (changed) window.WWPresentation.enter(view === 'lobby' ? $('.home-main') : view === 'player' ? $('#player-page') : setup.hidden ? heading?.parentElement : setup);
  return true;
}

function openSettingsPage(target, returnContext) {
  if (setLobbyView('settings') === false) return false;
  desktopSettingsReturn = returnContext || null;
  $('#settings-return').hidden = !desktopSettingsReturn;
  $('#btn-save-return').hidden = !desktopSettingsReturn;
  void ensureDesktopConfigSession();
  $('#setup-page-kicker').textContent = 'SETTINGS';
  $('#setup-page-title').textContent = I18N.t('home.settingsPage') || '设置';
  $('#setup-page-description').textContent = I18N.t('home.settingsDescription') || '';
  window.WWPresentation.selectSettings(target === '#card-appearance' ? 'appearance' : 'model');
  if (target) requestAnimationFrame(() => { const node = $(target); if (node) node.scrollIntoView({ block: 'start' }); });
  return true;
}

function openDesktopModelRepair() {
  syncWizardFromSetup();
  const context = { wizard: wizardOf(), step: Number($('#setup-section').dataset.step || 0),
    profileId: state.profileId, ticket: getRequestGuard().begin(state.profileId) };
  return openSettingsPage('#card-api', context);
}

function returnDesktopSettings() {
  const context = desktopSettingsReturn;
  if (!context || !desktopConfigBeforeLeave()) return false;
  desktopSettingsReturn = null; $('#settings-return').hidden = true; $('#btn-save-return').hidden = true;
  if (context.profileId !== state.profileId || !getRequestGuard().isCurrent(context.ticket) || context.wizard !== wizardOf()) {
    setLobbyView('lobby'); alert(I18N.t('settings.returnExpired')); return false;
  }
  openSetupWizard(context.step); return true;
}

async function saveDesktopAndReturn() {
  const context = desktopSettingsReturn;
  if (!context || !await saveConfig() || desktopSettingsReturn !== context) return false;
  return returnDesktopSettings();
}

async function openHistoryPage() {
  if (setLobbyView('history') === false) return;
  const box = $('#history-page-body');
  const pid = state.profileId;
  const ticket = getRequestGuard().begin(pid);
  box.textContent = '加载中…';
  const [stats, un, fin] = await Promise.all([
    pcFetch(pid ? `/api/profiles/${pid}/stats` : null),
    pcFetch(pid ? `/api/profiles/${pid}/games?status=unfinished&limit=5` : null),
    pcFetch(pid ? `/api/profiles/${pid}/games?status=finished&limit=5` : null),
  ]);
  if (!getRequestGuard().isCurrent(ticket) || $('#screen-setup').dataset.view !== 'history') return;
  box.innerHTML = '';
  fillPcGames(box, { stats, un, fin });
}

function openRulebookPage() {
  if (setLobbyView('rulebook') === false) return;
  const box = $('#rulebook-page-body');
  box.innerHTML = '';
  if (window.Rulebook && window.Rulebook.render) window.Rulebook.render(box);
  else I18N.bind(box, 'reference.missing');
}

async function initSetup() {
  window.WWPresentation.desktop({
    onProfiles: openPlayerCenter,
    onPlayerBack: () => {
      if (state.playerReturn === 'screen-game' && state.game) showScreen('screen-game');
      else setLobbyView('lobby');
    },
  });
  state.meta = await api('GET', '/api/meta');
  const cfg = await api('GET', '/api/config');
  state.cfg = cfg; // 供输入时的通道数预览使用（与磁盘一致的最近一次读数）
  $('#cfg-baseurl').value = cfg.baseUrl || '';
  $('#cfg-model').value = cfg.model || '';
  $('#cfg-modelfast').value = cfg.modelFast || '';
  $('#cfg-temp').value = cfg.temperature;
  $('#cfg-maxtokens').value = cfg.maxTokens;
  $('#cfg-effort').value = cfg.reasoningEffort || 'low';
  $('#cfg-fasteffort').value = cfg.fastEffort || 'low';
  $('#cfg-budget').value = cfg.contextBudget || 12000;
  $('#cfg-cachecontrol').checked = !!cfg.cacheControl;
  $('#cfg-keepalive').checked = cfg.keepAlive !== false; // 默认开
  renderPaceSelect(cfg.pace);
  if (cfg.hasKey) $('#cfg-key').placeholder = I18N.getLang() === 'en' ? `Saved (${cfg.apiKeyMasked}); leave blank to keep` : `已保存（${cfg.apiKeyMasked}），留空则不修改`;
  renderKeyChannels(cfg);

  // LAN 模式下，本机设置页展示当前配对码（整改 SEC-01：手机等设备要用它配对）
  // 「设备与数据」分组里的状态行也来自这同一个真实接口，不做假状态。
  api('GET', '/api/auth/pairing').then((p) => {
    const pairStatus = $('#pairing-status');
    if (pairStatus) {
      pairStatus.textContent = p && p.needed && p.code
        ? (I18N.getLang() === 'en' ? `LAN pairing code ${p.code} (valid for ${Math.ceil((p.expiresInMs || 0) / 1000)}s; enter it on the phone)` : `🌐 局域网配对进行中：配对码 ${p.code}（${Math.ceil((p.expiresInMs || 0) / 1000)}s 内有效，手机打开本页需输入）`)
        : (I18N.getLang() === 'en' ? 'LAN pairing is not required. Open this server address on your phone.' : '局域网配对：当前无需配对，手机直接访问本服务地址即可。');
    }
    if (!p || !p.needed || !p.code) return;
    const card = document.querySelector('#cfg-key') && document.querySelector('#cfg-key').closest('div');
    const tip = document.createElement('p');
    tip.className = 'hint';
    tip.style.color = '#e8c56a';
    tip.textContent = `🌐 局域网配对码：${p.code}（${Math.ceil((p.expiresInMs || 0) / 1000)}s 内有效；手机打开本页会要求输入它）`;
    if (card && card.parentElement) card.parentElement.insertBefore(tip, card.nextSibling);
    else document.body.insertBefore(tip, document.body.firstChild);
  }).catch(() => {});

  state.setup.rules = JSON.parse(JSON.stringify(state.meta.defaultRules));
  state.setup.mySeat = savedSeatChoice(); // 恢复上次的座位偏好（含 'random'），默认随机
  applyBoardTemplate('adv12');
  renderBoardTemplateSelect();
  renderBoardEditor();
  renderRulesEditor();
  renderSeatsSelect();
  document.querySelectorAll('input[name=mode]').forEach((r) => r.addEventListener('change', () => {
    state.setup.mode = document.querySelector('input[name=mode]:checked').value;
    $('#play-options').classList.toggle('hidden', state.setup.mode !== 'play');
    renderAiNames(true); renderPersonas();
    renderSetupDigest();
  }));
  $('#my-seat').addEventListener('change', () => {
    state.setup.mySeat = $('#my-seat').value;
    persistSeatChoice(state.setup.mySeat);
    renderAiNames(true); renderPersonas();
  });
  // 模型 / Mock / 节奏 任一变化都要刷新顶部的"这一局是什么"信息条（它存在的意义就是给人做最后确认）
  ['#cfg-model', '#cfg-pace', '#content-locale'].forEach((sel) => {
    const node = $(sel);
    if (!node) return;
    node.addEventListener('change', renderSetupDigest);
    if (node.tagName === 'INPUT') node.addEventListener('input', renderSetupDigest);
  });
  renderSetupDigest();
  $('#btn-rand-names').addEventListener('click', randomizeAiNames);
  // 角色图鉴：这一屏的渲染在 web/codex.js（桌面与手机同一份），这里只接开关与返回。
  // 搜索框、筛选项、牌面点击、细节栏里的检视/规则书按钮，都由 Codex.mount() 自己接线。
  const codexBtn = $('#btn-codex');
  if (codexBtn) codexBtn.addEventListener('click', openCodex);
  const castCodexBtn = $('#ng-cast-codex');
  if (castCodexBtn) castCodexBtn.addEventListener('click', openCodex);
  const codexBack = $('#btn-codex-back');
  if (codexBack) codexBack.addEventListener('click', closeCodex);
  const codexRulebook = $('#btn-codex-rulebook');
  if (codexRulebook) codexRulebook.addEventListener('click', openRulebook);
  // ---- 首页次级入口与分组（FIN-04 §8.1/8.3）：都是真实存在的能力，不做假开关 ----
  const entryRulebook = $('#entry-rulebook');
  if (entryRulebook) entryRulebook.addEventListener('click', openRulebookPage);
  const entrySettings = $('#entry-settings');
  if (entrySettings) entrySettings.addEventListener('click', () => openSettingsPage());
  const lobbyEntry = $('#entry-lobby');
  if (lobbyEntry) lobbyEntry.addEventListener('click', () => setLobbyView('lobby'));
  const appearanceEntry = $('#entry-appearance');
  if (appearanceEntry) appearanceEntry.addEventListener('click', () => openSettingsPage('#card-appearance'));
  // 历史是独立页面，复用玩家中心的同一套统计/对局行渲染，不复制业务判断。
  const entryHistory = $('#entry-history');
  if (entryHistory) entryHistory.addEventListener('click', openHistoryPage);
  const profilesEntry = $('#btn-profiles-entry');
  if (profilesEntry) profilesEntry.addEventListener('click', openPlayerCenter);
  const switchEntry = $('#ng-switch-profile');
  if (switchEntry) switchEntry.addEventListener('click', openNocturneProfileEntry);
  const deviceProfiles = $('#btn-device-profiles');
  if (deviceProfiles) deviceProfiles.addEventListener('click', openPlayerCenter);
  // 局中顶栏入口（§5「桌面首页与顶栏提供一致入口」）：与首页/设备与数据卡是同一个玩家中心
  const topbarPlayer = $('#btn-player-center');
  if (topbarPlayer) topbarPlayer.addEventListener('click', openPlayerCenter);
  renderAbout();
  $('#btn-discard').addEventListener('click', () => {
    if (confirm('确定放弃当前进行中的对局？该对局将无法继续。')) {
      window.WWGameDraft.clearHandle(localStorage, 'ww_current');
      // ww_resumable 是**历史遗留的清理**，不是死代码 —— 不要删这两行（见 :953 处的完整说明）：
      // 老版本在 localStorage 里留下的这个键，只有这两处 removeItem 负责清掉。
      localStorage.removeItem('ww_resumable');
      $('#resume-box').classList.add('hidden');
    }
  });
  renderAiNames(true);
  renderPersonas(false);

  $('#btn-save-config').addEventListener('click', saveConfig);
  $('#btn-save-return').addEventListener('click', saveDesktopAndReturn);
  $('#settings-return').addEventListener('click', returnDesktopSettings);
  $('#btn-test-config').addEventListener('click', testConfig);
  // 清空额外 Key 必须是显式动作：输入框留空的语义是"不修改"（否则改个温度就把多 Key 清空了）
  const clearKeys = $('#btn-clear-keys');
  if (clearKeys) clearKeys.addEventListener('click', clearDesktopExtraKeys);
  const keysBox = $('#cfg-keys');
  if (keysBox) keysBox.addEventListener('input', () => renderKeyChannels(state.cfg || {}));
  // 主动探测每把 Key 的实际并发额度（会花几次极短请求，所以必须是用户点出来的）
  const probeBtn = $('#btn-probe');
  if (probeBtn) probeBtn.addEventListener('click', probeChannels);
  $('#btn-reload-config').addEventListener('click', reloadDesktopConfig);
  for (const type of ['input', 'change']) $('#card-api').addEventListener(type, (event) => {
    if (!event.target.matches('input, textarea, select')) return;
    if (['cfg-effort', 'cfg-fasteffort', 'cfg-budget'].includes(event.target.id)) { $('#cfg-pace').value = 'custom'; renderPaceHint('custom'); }
    desktopModelSession?.edit();
  });
  $('#btn-god-close').addEventListener('click', toggleGod);
  $('#board-template').addEventListener('change', (e) => {
    state.setup.boardId = e.target.value;
    if (e.target.value !== 'custom') { applyBoardTemplate(e.target.value); renderRulesEditor(); }
    renderBoardEditor();
  });
  $('#btn-start').addEventListener('click', () => openSetupWizard());
  // 玩家档案（PROF-01）：加载列表 + 绑定选择/管理入口；失败不阻塞开局（服务端会归默认档案）
  $('#profile-select').addEventListener('change', (e) => onSelectProfile(e.target.value));
  $('#btn-profile-manage').addEventListener('click', openProfileManager);
  // 外观与操作（档案级偏好）：即时生效 + 落档案（失败回退）
  // AC-08：待清理恢复记录的可见入口（列出 / 重试，不泄露绝对路径）
  const rcBtn = document.querySelector('#btn-recovery-check');
  if (rcBtn) rcBtn.addEventListener('click', () => {
    const list = $('#recovery-list'), status = $('#recovery-status');
    I18N.clear(status); list.style.display = '';
    list.replaceChildren(getProfileDataUI().recoveryBlock());
  });
  const usageBtn = document.querySelector('#btn-device-usage');
  if (usageBtn) {
    const refreshUsage = async () => {
      const summary = $('#device-usage-summary'), details = $('#device-usage-details');
      if (!summary || !details) return;
      summary.textContent = I18N.t('common.loading');
      try {
        const res = await fetch('/api/device/usage');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const costStr = data.cost?.known ? data.cost.displayCost : I18N.t('usage.unknownCost');
        summary.textContent = I18N.t('usage.summary', {
          requests: data.totalRequests || 0,
          succeeded: data.succeeded || 0,
          failed: data.failed || 0,
          cost: costStr,
        });
        const lines = [];
        if (data.cost?.known) {
          lines.push(I18N.t('usage.priceInfo', {
            model: data.cost.model,
            currency: data.cost.currency,
            source: data.cost.source,
            date: data.cost.effectiveDate,
          }));
        } else if (data.cost?.reason) {
          lines.push(I18N.getLang() === 'zh' ? (data.cost.reasonZh || data.cost.reason) : (data.cost.reasonEn || data.cost.reason));
        }
        if (data.cost?.hasUnknownUsage) {
          lines.push(I18N.t('usage.unknownWarning', { count: data.cost.unknownUsageRequests }));
        }
        lines.push(I18N.t('usage.tokens', {
          prompt: data.reported?.promptTokens || 0,
          completion: data.reported?.completionTokens || 0,
          cached: data.reported?.cachedTokens || 0,
        }));
        details.style.display = '';
        details.innerHTML = lines.map(l => escapeHtml(l)).join('<br>');
      } catch (err) {
        summary.textContent = String(err.message || err);
      }
    };
    usageBtn.addEventListener('click', refreshUsage);
  }
  ['#pref-font', '#pref-layout', '#pref-motion'].forEach((sel) => {
    const c = document.querySelector(sel);
    if (c) c.addEventListener('change', onPrefControlChange);
  });
  getAudioUI().mount($('#card-appearance'));
  // B1c：开局草稿按档案持久化到 localStorage，刷新或重新打开时保留；不含密钥。
  // 用**事件委托**挂在设置屏上，而不是给几十个控件逐个挂：逐个挂必然漏一个，
  // 漏掉的那个字段在切档时就会串到下一个档案的草稿上。各控件自己的监听器先跑（冒泡到屏上时
  // state.setup 已经改完），所以这里直接读 state.setup 就拿到最新值。
  const setupScreen = $('#screen-setup');
  if (setupScreen) {
    for (const ev of ['change', 'input', 'click']) setupScreen.addEventListener(ev, () => { persistSetupDraft(); });
  }
  // 用户手改过昵称后就不再用档案昵称覆盖
  $('#my-name').addEventListener('input', () => {
    $('#my-name').dataset.touched = '1';
    // R06：与档案昵称同一把尺子（20 码点）。index.html 的 maxlength 只是宽松的码元上限。
    const c = window.WWProfileState.clampProfileText($('#my-name').value, window.WWProfileState.NICKNAME_MAX);
    if (c !== $('#my-name').value) $('#my-name').value = c;
  });
  await loadProfiles(); // 里面会按"档案归属"恢复该档案自己的开局草稿（§8.2 :263 切档不继承）
  $('#btn-resume').addEventListener('click', resumeGame);
  await checkResume();
  // 到这里才有 meta/config、事件也才绑上。此前点击按钮什么都不会发生 ——
  // 冷启动较慢时用户会以为"点了没反应"。所以：开始按钮在 HTML 里就是 disabled，
  // 这里显式启用；整个加载窗口内的拦截由 index.html 最先执行的那段守卫负责（见 index.html 顶部）。
  const startBtn = $('#btn-start');
  if (startBtn) { startBtn.disabled = false; startBtn.removeAttribute('title'); } // 禁用原因（加载中）已解除
  // 顺手擦掉守卫写下的"正在加载配置"：按钮已经可用了，这行字留着会自相矛盾（截图里就挂着过）
  const errBox = $('#setup-error');
  if (errBox && /正在加载配置/.test(errBox.textContent || '')) errBox.textContent = '';
  state.ready = true;
  window.__wwReady = true; // 告诉顶部守卫可以放行了
  setLobbyView('lobby');
  if (new URLSearchParams(location.search).has('choose')) openNocturneProfileEntry();
}

function openNocturneProfileEntry() {
  window.WWEntryPortal.open({
    profiles: state.profiles,
    currentId: state.profileId,
    renderAvatar: renderAvatarInto,
    onSelect: onSelectProfile,
    onManage: openProfileManager,
  });
}

function applyBoardTemplate(id) {
  const tpl = state.meta.boards[id];
  state.setup.boardCounts = { ...tpl.roles };
  // 板子内置板规（如狼美人局女巫不可自救）预填进规则表单，仍可手动调整
  if (tpl.rules && state.setup.rules) Object.assign(state.setup.rules, JSON.parse(JSON.stringify(tpl.rules)));
  state.setup.boardId = id;
}

function renderBoardTemplateSelect() {
  const sel = $('#board-template');
  sel.innerHTML = '';
  for (const b of Object.values(state.meta.boards)) {
    sel.appendChild(elText('option', null, window.WWContentLocale.board(b.id, b, I18N.getLocale()).name)).value = b.id;
  }
  sel.appendChild(el('option', null, I18N.getLang() === 'en' ? 'Custom board' : '自定义')).value = 'custom';
  sel.value = state.setup.boardId;
}

function renderBoardEditor() {
  const box = $('#board-editor');
  box.hidden = state.setup.boardId !== 'custom';
  const summary = $('#board-summary');
  summary.hidden = !box.hidden;
  summary.textContent = window.WWContentLocale.composition(state.setup.boardCounts, state.meta.roles, I18N.getLocale());
  box.innerHTML = '';
  const roles = state.meta.roles;
  for (const [rid, meta] of Object.entries(roles)) {
    const row = el('div', 'role-row');
    row.appendChild(elText('span', 'rname', `${meta.emoji} ${window.WWContentLocale.roleName(rid, meta, I18N.getLocale())}`));
    const cnt = el('span', 'cnt');
    const minus = el('button', null, '−');
    const num = el('b', null, String(state.setup.boardCounts[rid] || 0));
    const plus = el('button', null, '+');
    minus.addEventListener('click', () => { state.setup.boardCounts[rid] = Math.max(0, (state.setup.boardCounts[rid] || 0) - 1); num.textContent = state.setup.boardCounts[rid]; updateBoardTotal(); if (state.setup.boardId !== 'custom') { state.setup.boardId = 'custom'; $('#board-template').value = 'custom'; } });
    plus.addEventListener('click', () => { state.setup.boardCounts[rid] = (state.setup.boardCounts[rid] || 0) + 1; num.textContent = state.setup.boardCounts[rid]; updateBoardTotal(); if (state.setup.boardId !== 'custom') { state.setup.boardId = 'custom'; $('#board-template').value = 'custom'; } });
    cnt.append(minus, num, plus);
    row.appendChild(cnt);
    box.appendChild(row);
  }
  updateBoardTotal();
  renderSeatsSelect();
}

function boardTotal() {
  // boardCounts 在初始状态里是 null（:27），并且模板选择是异步把 roles 拷进来的（:492）。
  // 直接 Object.values(null) 会抛错，被上层 catch 吞掉后表现为"向导永远拿不到板子与人数" —— 这里先补齐再求和。
  if (!state.setup.boardCounts) {
    const tpl = boardRecordOf(state.setup.boardId);
    const seed = (tpl && tpl.roles) || {};
    state.setup.boardCounts = Object.keys(seed).length ? { ...seed } : {};
  }
  return Object.values(state.setup.boardCounts).reduce((a, b) => a + (b || 0), 0);
}

function updateBoardTotal() {
  const total = boardTotal();
  const wolves = Object.entries(state.setup.boardCounts).filter(([r]) => state.meta.roles[r].team === 'wolf').reduce((a, [, n]) => a + n, 0);
  const msgs = [];
  const en = I18N.getLang() === 'en';
  if (total < 4) msgs.push(en ? 'at least 4 players' : '总人数至少 4');
  if (wolves < 1) msgs.push(en ? 'at least 1 wolf' : '至少 1 狼');
  if (wolves >= total - wolves) msgs.push(en ? 'wolves must be fewer than good players' : '狼不能多于好人');
  $('#board-total').textContent = en
    ? `Total ${total} (wolves ${wolves} / good ${total - wolves})${msgs.length ? ' ⚠ ' + msgs.join('; ') : ' ✓'}`
    : `总人数：${total}（狼 ${wolves} / 好 ${total - wolves}）${msgs.length ? ' ⚠️ ' + msgs.join('；') : ' ✓'}`;
  renderSeatsSelect();
  renderAiNames(false);
  renderSetupDigest();
}

/**
 * 设置页顶部的"这一局是什么"信息条 + 底部操作条上的摘要。
 *
 * 为什么值得做：这张设置页有 4 张卡、几十个控件，"我到底要开一局什么"这件事在按下开始之前
 * 完全看不出来。把 板子 / 人数 / 阵营配比 / 模式 / 模型 / 节奏 收成一行，读一眼就能确认，
 * 也顺便让"改完忘记保存"这类问题暴露得更早（模型来自服务端返回的已保存配置）。
 */
function renderSetupDigest() {
  // 本页新增的文案全部走 i18n：写死中文会让"英文模式"里突然冒出一条中文（本轮就漏过一次）。
  // 板子名/节奏名来自服务端 meta（引擎数据，按既定范围不翻译），只翻译包着它们的标签。
  const T = (k, v) => ((typeof I18N !== 'undefined' && I18N.t && I18N.t(k, v)) || k);
  const boardSel = $('#board-template');
  const boardName = boardSel && boardSel.selectedOptions[0] ? boardSel.selectedOptions[0].textContent : '';
  const total = boardTotal();
  const wolves = Object.entries(state.setup.boardCounts || {}).filter(([r]) => state.meta && state.meta.roles[r] && state.meta.roles[r].team === 'wolf').reduce((a, [, n]) => a + n, 0);
  const mode = document.querySelector('input[name=mode]:checked');
  const isWatch = mode && mode.value === 'watch';
  const model = ($('#cfg-model') && $('#cfg-model').value.trim()) || T('digest.noModel');
  const mock = $('#use-mock') && $('#use-mock').checked;
    // 整改：开头的「12人」剥干净（人数已单列「12 人局」），否则留下孤字「人」读不通。
  const cleanBoard = escapeHtml(window.WWContentLocale.boardCaption(boardName || T('digest.unknownBoard')));
  const facts = [
    `<li>${T('digest.board')} <b>${cleanBoard}</b></li>`,
    `<li><b>${T('digest.players', { n: total })}</b> · ${T('digest.wolves', { w: wolves })} / ${T('digest.good', { g: total - wolves })}</li>`,
    `<li>${isWatch ? T('digest.watch') : T('digest.play')}</li>`,
    mock ? `<li>${T('digest.mock')}</li>` : `<li>${T('digest.model', { m: escapeHtml(model.replace(/^.*\//, '')) })}</li>`,
  ];
  // The lobby only needs board, size and mode. Detailed settings belong to confirmation.
  // 本局归属档案（M3 §8.2 :247「当前档案」是第一屏四件事之一）：上方档案卡说的是"现在选中的是谁"，
  // 这里说的是"这一局会归到谁名下" —— 两句话不同，不是把同一份内容渲染两遍。
  const profile = (state.profiles || []).find((p) => p.id === state.profileId);
  if (profile) $('#home-nick').title = I18N.profileName(profile);
  syncWizardFromSetup();
  const box = $('#hero-facts');
  if (box) box.innerHTML = [facts[0], `<li>${T('digest.players', { n: total })}</li>`, facts[3]].join('');
  // 真实模式缺 Key 的显式警示（不阻止浏览，但按下开始时会被拦截并引导 —— 见 startGame）
  const warn = $('#setup-warn');
  if (warn) {
    const hasKey = !!(state.cfg && state.cfg.hasKey);
    warn.textContent = (!mock && !hasKey) ? T('home.keyWarning') : '';
  }
}

/**
 * 我的座位下拉：**默认"🎲 随机"**，也可以明确指定某一号。
 *
 * 为什么默认随机：老是坐 1 号会很难受 —— 发言顺序固定、首夜被刀/被查的概率体感失衡，
 * 而且 1 号在很多板子里是"第一个发言"的固定角色。随机之后每局的位置都不一样。
 *
 * "随机"的取值是字符串 'random'，由**服务端**抽签（见 api.js createGame）：手机端/桌面端/直连 API
 * 三条路径行为一致，且显式 seed 时座位也能一起复现。这里只负责把选择记下来。
 */
function renderSeatsSelect(restoredSeat) {
  const sel = $('#my-seat');
  const total = boardTotal();
  const cur = restoredSeat === undefined ? sel.value || state.setup.mySeat : restoredSeat;
  sel.innerHTML = '';
  const en = I18N.getLang() === 'en';
  sel.appendChild(el('option', null, en ? '🎲 Random (recommended)' : '🎲 随机（推荐）')).value = 'random';
  for (let i = 1; i <= total; i++) sel.appendChild(el('option', null, en ? `Seat ${i}` : `${i} 号座位`)).value = i;
  const wanted = String(cur);
  sel.value = [...sel.options].some((o) => o.value === wanted) ? wanted : 'random';
  state.setup.mySeat = sel.value;
  // 选"随机"时要说明座位号开局才定 —— 否则用户会奇怪"我给某座位填的昵称怎么不见了"
  const hint = $('#seat-hint');
  if (hint) {
    hint.textContent = sel.value === 'random'
      ? tr('players.seatRandomHint', '🎲 座位开局时随机分配（每局都不一样）。下面每个座位的昵称/人格都会保留，抽到你的那个座位会换成你的昵称。')
      : '';
  }
}

/** 取词：有 i18n.js 就用它，否则退回中文原文案 */
function tr(key, zh) {
  const fn = window.I18N && window.I18N.t;
  const v = fn ? fn(key) : null;
  return v == null ? zh : v;
}

function renderRulesEditor() {
  const box = $('#rules-editor');
  box.innerHTML = '';
  for (const m of state.meta.ruleMeta) {
    const copy = window.WWContentLocale.rule(m, I18N.getLocale());
    const item = el('div', 'rule-item');
    const label = el('span', 'rlabel'); label.append(elText('b', null, copy.label), elText('span', 'hint', copy.desc || ''));
    item.appendChild(label);
    if (m.type === 'bool') {
      const path = m.path || m.key;
      const cb = el('input'); cb.type = 'checkbox';
      cb.setAttribute('aria-label', copy.label);
      cb.checked = getPath(state.setup.rules, path);
      cb.addEventListener('change', () => setPath(state.setup.rules, path, cb.checked));
      item.appendChild(cb);
    } else if (m.type === 'enum') {
      const sel = el('select');
      sel.setAttribute('aria-label', copy.label);
      for (const o of copy.options) sel.appendChild(elText('option', null, o.label)).value = o.value;
      sel.value = String(getPath(state.setup.rules, m.key));
      sel.addEventListener('change', () => {
        const v = typeof getPath(state.meta.defaultRules, m.key) === 'number' ? Number(sel.value) : sel.value;
        setPath(state.setup.rules, m.key, v);
      });
      item.appendChild(sel);
    } else if (m.type === 'nightOrder') {
      const wrap = el('div', 'rule-order');
      const render = () => {
        wrap.innerHTML = '';
        state.setup.rules.nightOrder.forEach((step, i) => {
          const rowEl = el('div', 'ord');
          rowEl.appendChild(elText('span', null, `${i + 1}. ${window.WWContentLocale.roleName(step, state.meta.roles[step], I18N.getLocale())}`));
          const up = el('button', 'btn small ghost', '↑');
          const down = el('button', 'btn small ghost', '↓');
          up.disabled = i === 0; down.disabled = i === state.setup.rules.nightOrder.length - 1;
          up.addEventListener('click', () => { const a = state.setup.rules.nightOrder; [a[i - 1], a[i]] = [a[i], a[i - 1]]; render(); });
          down.addEventListener('click', () => { const a = state.setup.rules.nightOrder; [a[i + 1], a[i]] = [a[i], a[i + 1]]; render(); });
          rowEl.append(up, down);
          wrap.appendChild(rowEl);
        });
      };
      render();
      /* 夜晚行动顺序：8 行编辑器，占 ~390px，把规则卡撑得很高（设置页 2×2 布局里右下会空出一大块）。
         收进默认折叠的 details：改它的人本来就少，展开后仍占整行宽度。 */
      const det = el('details', 'rule-order-details');
      det.innerHTML = `<summary class="rlabel"><b>${tr('rules.nightOrder', '夜晚行动顺序')}</b><span class="hint">${tr('rules.nightOrderHint', '（使用本项目默认顺序；可展开调整，未在场的身份自动跳过）')}</span></summary>`;
      det.appendChild(wrap);
      item.innerHTML = '';
      item.appendChild(det);
      item.style.gridColumn = '1 / -1'; // 跨两列，别把顺序列表挤进右侧窄列
    }
    box.appendChild(item);
  }
}

function getPath(obj, path) { return path.split('.').reduce((o, k) => (o ? o[k] : undefined), obj); }
function setPath(obj, path, val) { const ks = path.split('.'); const last = ks.pop(); const t = ks.reduce((o, k) => o[k], obj); t[last] = val; }

/** 可能会是 AI 的座位。选"随机"时座位尚未确定，所以全部座位都要能填昵称/人格。 */
function aiSeats() {
  const total = boardTotal();
  const sel = $('#my-seat');
  const raw = state.setup.mode === 'play' ? String(sel.value || state.setup.mySeat) : '';
  const mySeat = raw === 'random' ? 0 : Number(raw || 0);
  const seats = [];
  for (let i = 1; i <= total; i++) if (i !== mySeat) seats.push(i);
  return seats;
}

function setupAiRoster() {
  if (!state.setupAiRoster) state.setupAiRoster = window.AICast.createSetupRoster(state.meta);
  return state.setupAiRoster;
}

/** Capture edits in their painted language, not the new global language during a repaint. */
function captureSetupAiInputs() {
  const roster = setupAiRoster();
  for (const [selector, field] of [['#ai-names', 'name'], ['#ai-personas', 'personality']]) {
    $(selector).querySelectorAll('input').forEach(input => {
      if (input.dataset.paintValue !== input.value) {
        roster.edit(Number(input.dataset.seat), field, input.value, input.dataset.locale || I18N.getLocale());
        input.dataset.paintValue = input.value;
      }
    });
  }
  return roster;
}

function renderSetupAiFields(selector, field) {
  const roster = captureSetupAiInputs(), locale = I18N.getLocale(), box = $(selector);
  const seats = aiSeats();
  if (field === 'name') roster.ensure(seats);
  box.replaceChildren();
  const locked = setupWiz && setupWiz.submissionPhase !== 'editing';
  for (const seat of seats) {
    const copy = roster.display(seat, field, locale), wrap = el('div', 'ai-config-field');
    const id = `setup-ai-${field}-${seat}`, hintId = `${id}-hint`;
    const label = ln('label', 'ai-config-label', field === 'name' ? 'players.aiNameLabel' : 'players.aiPersonaLabel', { seat });
    label.htmlFor = id; wrap.appendChild(label);
    const input = el('input'); input.id = id; input.dataset.seat = seat; input.dataset.locale = locale;
    input.dataset.paintValue = copy.value; input.value = copy.value; input.maxLength = field === 'name' ? 40 : 400;
    input.disabled = !!locked;
    I18N.bind(input, field === 'name' ? 'players.aiNameLabel' : 'players.aiPersonaLabel', { seat }, 'aria-label');
    I18N.bind(input, copy.originalKept && !copy.hasEnglish
      ? (field === 'name' ? 'players.keptNamePlaceholder' : 'players.keptPersonaPlaceholder')
      : (field === 'name' ? 'players.aiNamePlaceholder' : 'players.aiPersonaPlaceholder'), { seat }, 'placeholder');
    if (field === 'personality') input.setAttribute('list', 'persona-list');
    input.addEventListener('input', () => {
      const next = [...input.value].slice(0, field === 'name' ? 20 : 200).join('');
      if (next !== input.value) input.value = next;
      roster.edit(seat, field, next, locale); input.dataset.paintValue = input.value;
    });
    wrap.appendChild(input);
    if (copy.originalKept) {
      const note = ln('span', 'hint ai-original-hint', 'players.aiOriginalKept'); note.id = hintId;
      input.setAttribute('aria-describedby', hintId); wrap.appendChild(note);
      const clear = lb('btn ghost small', 'players.clearAiOriginal', null, { seat }); clear.disabled = !!locked;
      clear.addEventListener('click', () => {
        if (locked || state.setupAiRoster !== roster) return;
        captureSetupAiInputs(); roster.clear(seat, field);
        // Clearing a source is explicit. Do not re-import the old input before repainting.
        input.dataset.paintValue = input.value;
        renderSetupAiFields(selector, field); persistSetupDraft();
        $(`#${id}`)?.focus();
      });
      wrap.appendChild(clear);
    }
    box.appendChild(wrap);
  }
  const random = $('#btn-rand-names'); if (random) random.disabled = !!locked;
}

function renderAiNames() { renderSetupAiFields('#ai-names', 'name'); }

function renderPersonas() {
  renderSetupAiFields('#ai-personas', 'personality');
  let dl = $('#persona-list');
  if (!dl) { dl = el('datalist'); dl.id = 'persona-list'; document.body.appendChild(dl); }
  dl.replaceChildren();
  for (const p of state.meta.personas || []) {
    const copy = window.AICast.persona(p, I18N.getLocale()), option = elText('option', null, copy.tag);
    option.value = copy.name; dl.appendChild(option);
  }
}

function randomizeAiNames() {
  if (wizardOf().submissionPhase !== 'editing') return;
  const roster = captureSetupAiInputs(), seats = aiSeats();
  if (roster.hasCustomNames(seats) && !confirm(I18N.t('players.randomizeAiConfirm'))) return;
  roster.randomize(seats); renderAiNames(); persistSetupDraft();
  I18N.bind($('#ai-name-status'), 'players.aiNamesRandomized');
}

/**
 * 节奏档位（P2-6）：把"这一局要快 / 要标准 / 要深"做成一个选择器，
 * 而不是把 effortPolicy / digestMinEvents / digestKeep / contextBudget 四个内部参数摆给用户。
 *
 * 两条刻意的设计：
 *  ① 选中档位时**同步把可见的输入框填成该档的值**（思考强度/上下文预算），用户看得见改了什么；
 *     隐藏的两个参数（反思阈值、纪要保留数）在下面用文字如实说明，不做黑箱。
 *  ② 当前参数与任何档位都不完全一致时，显示"自定义"而不是硬贴一个档位名 —— 设置项谎报状态
 *     是 keepAlive 复选框那次的教训，这里不再犯。
 */
function renderPaceSelect(currentPace) {
  const sel = $('#cfg-pace');
  if (!sel) return;
  const paces = (state.meta && state.meta.paces) || [];
  const en = I18N.getLang() === 'en';
  const paceNames = { fast: 'Fast', standard: 'Standard', deep: 'Deep' };
  const options = paces.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(en ? (paceNames[p.id] || p.id) : p.label)}</option>`);
  options.push(`<option value="custom">${en ? 'Custom (current values differ from all presets)' : '自定义（当前参数与任何档位都不完全一致）'}</option>`);
  sel.innerHTML = options.join('');
  sel.value = paces.some((p) => p.id === currentPace) ? currentPace : 'custom';
  sel.onchange = () => applyPaceToForm(sel.value);
  renderPaceHint(sel.value);
}

/** 把档位值填进可见输入框（这样用户能看见"这一档到底改了什么"） */
function applyPaceToForm(paceId) {
  const p = ((state.meta && state.meta.paces) || []).find((x) => x.id === paceId);
  if (p) {
    const v = p.values;
    if (v.reasoningEffort) $('#cfg-effort').value = v.reasoningEffort;
    if (v.fastEffort) $('#cfg-fasteffort').value = v.fastEffort;
    if (v.contextBudget) $('#cfg-budget').value = v.contextBudget;
  }
  renderPaceHint(paceId);
}

function renderPaceHint(paceId) {
  const box = $('#cfg-pace-hint');
  if (!box) return;
  const p = ((state.meta && state.meta.paces) || []).find((x) => x.id === paceId);
  if (!p) {
    I18N.bind(box, 'settings.paceCustomHint');
    return;
  }
  const v = p.values;
  const descriptions = { fast: 'settings.paceFastHint', standard: 'settings.paceStandardHint', deep: 'settings.paceDeepHint' };
  I18N.bind(box, 'settings.paceLimits', () => ({ description: I18N.t(descriptions[p.id] || 'settings.paceCustomHint'), events: v.digestMinEvents, notes: v.digestKeep }));
}

async function saveConfig() {
  if (!await ensureDesktopConfigSession()) return false;
  return desktopModelSession.save(readDesktopConfigDraft());
}

// The static desktop form uses the same serial save/readback/test transaction as mobile.
// Drafts and credentials stay only in these form nodes / memory, never in web storage.
let desktopModelSession = null;
let desktopConfigBaseline = '';
let desktopConfigRetained = null;
let desktopConfigLoading = null;
let desktopSettingsReturn = null;
function readDesktopConfigDraft() {
  const pace = $('#cfg-pace') ? $('#cfg-pace').value : '';
  const body = {
    baseUrl: $('#cfg-baseurl').value.trim(),
    model: $('#cfg-model').value.trim(),
    modelFast: $('#cfg-modelfast').value.trim(),
    temperature: Number($('#cfg-temp').value),
    maxTokens: Number($('#cfg-maxtokens').value),
    reasoningEffort: $('#cfg-effort').value,
    fastEffort: $('#cfg-fasteffort').value,
    contextBudget: Number($('#cfg-budget').value),
    cacheControl: $('#cfg-cachecontrol').checked,
    keepAlive: $('#cfg-keepalive').checked,
  };
  // 档位只在选中具体档时提交；'custom' 表示用户要保留自己调出来的参数，不发 pace（服务端就不会展开档位）
  if (pace && pace !== 'custom') body.pace = pace;
  const key = $('#cfg-key').value.trim();
  if (key) body.apiKey = key;
  // 额外 Key：留空 = 不修改（与服务端 apiKey 同一约定），避免"改个温度就把多 Key 清空"。
  // 想清空请用旁边的「清空额外 Key」按钮 —— 显式操作，不靠猜。
  const extra = ($('#cfg-keys').value || '').split(/[\s,;、]+/).map((s) => s.trim()).filter(Boolean);
  if (extra.length) body.apiKeys = extra;
  return body;
}

function paintDesktopConfig(cfg) {
  for (const [suffix, key] of [['baseurl', 'baseUrl'], ['model', 'model'], ['modelfast', 'modelFast'], ['temp', 'temperature'], ['maxtokens', 'maxTokens'], ['effort', 'reasoningEffort'], ['fasteffort', 'fastEffort'], ['budget', 'contextBudget']]) {
    $(`#cfg-${suffix}`).value = cfg[key] ?? '';
  }
  $('#cfg-cachecontrol').checked = !!cfg.cacheControl;
  $('#cfg-keepalive').checked = cfg.keepAlive !== false;
  renderPaceSelect(cfg.pace);
  I18N.bind($('#cfg-key'), cfg.hasKey ? 'settings.keySaved' : 'settings.keyPlaceholder', { mask: cfg.apiKeyMasked || '…' }, 'placeholder');
  state.cfg = cfg;
  renderKeyChannels(cfg);
  updateWizardMode(); renderSetupDigest();
}

function desktopConfigBeforeLeave() {
  if (!desktopModelSession?.snapshot().busy) {
    const cfg = desktopModelSession?.snapshot().config;
    if (cfg && $('#screen-setup')?.dataset.view === 'settings' && JSON.stringify(readDesktopConfigDraft()) !== desktopConfigBaseline) {
      if (!confirm(I18N.t('settings.leaveDirty'))) return false;
      $('#cfg-key').value = ''; $('#cfg-keys').value = ''; paintDesktopConfig(cfg);
      desktopConfigBaseline = JSON.stringify(readDesktopConfigDraft());
    }
    return true;
  }
  if (!confirm(I18N.t('settings.leaveBusy'))) return false;
  desktopConfigRetained = { ...readDesktopConfigDraft(), pace: $('#cfg-pace').value };
  desktopModelSession.close(); desktopModelSession = null; desktopConfigLoading = null;
  return true;
}

async function ensureDesktopConfigSession() {
  if (desktopConfigLoading) return desktopConfigLoading;
  if (desktopModelSession) return !!desktopModelSession.snapshot().config;
  let paintedConfig = null;
  const session = window.WWModelConfigSession.create({ request: api,
    onSaved() {
      $('#cfg-key').value = ''; $('#cfg-keys').value = '';
    },
    onChange(view) {
      const blocked = view.busy || !view.config || ['saveUnknown', 'readbackError'].includes(view.status);
      for (const control of $('#card-api').querySelectorAll('input, textarea, select, button')) control.disabled = blocked;
      const cancel = $('#btn-cancel-diagnostic'), diagnosticControls = $('#cfg-diagnostic-controls');
      const wasDiagnosticHidden = diagnosticControls.hidden;
      diagnosticControls.hidden = !view.cancellable && view.status !== 'cancelling';
      cancel.disabled = !view.cancellable;
      if (view.cancellable && wasDiagnosticHidden) { cancel.focus({ preventScroll: true }); diagnosticControls.scrollIntoView?.({ block: 'nearest' }); }
      if (diagnosticControls.hidden && document.activeElement === cancel) { $('#cfg-test-result').tabIndex = -1; $('#cfg-test-result').focus({ preventScroll: true }); }
      $('#btn-reload-config').disabled = view.busy;
      $('#card-api').setAttribute('aria-busy', String(view.busy));
      const status = $('#cfg-test-result');
      const keys = { loading: 'settings.connectionLoading', ready: 'settings.connectionUnchecked', edited: 'settings.edited', saving: 'settings.saving', saved: 'settings.saved', cleared: 'settings.keysCleared', testing: 'settings.testing', tested: 'settings.tested', probing: 'settings.probing', probed: 'settings.probeDone', cancelling: 'settings.cancelling', cancelled: 'settings.cancelled', saveUnknown: 'settings.saveUnknown', readbackError: 'settings.readbackError', loadError: 'settings.connectionLoadFailed' };
      if (view.config?.connectionStatus?.status === 'verified') {
        keys.ready = 'settings.connectionVerified'; keys.saved = 'settings.savedVerified';
      } else if (view.config?.connectionStatus?.status === 'failed') keys.ready = 'settings.connectionFailed';
      I18N.bind(status, keys[view.status] || 'settings.failed', () => ({
        error: I18N.errorMessage(view.error?.response || { errorCode: view.error?.errorCode, error: view.error?.message }, view.error?.status),
        ms: view.result?.latencyMs ?? view.config?.connectionStatus?.latencyMs ?? '?',
        limits: (view.result?.results || []).map(x => I18N.t('settings.probeLimit', { index: x.index + 1, limit: x.limit })).join('; '),
        n: view.result?.pool?.channels ?? '?',
      }));
      status.dataset.status = view.status;
      if (view.config && (view.config !== paintedConfig || ['ready', 'saved', 'cleared', 'tested', 'probed'].includes(view.status))) {
        paintDesktopConfig(view.config); paintedConfig = view.config; desktopConfigBaseline = JSON.stringify(readDesktopConfigDraft());
      }
    },
  });
  desktopModelSession = session;
  $('#btn-cancel-diagnostic').onclick = () => session.cancel();
  const work = (async () => {
    if (!await session.load() || desktopModelSession !== session) return false;
    if (desktopConfigRetained) {
      const draft = desktopConfigRetained; desktopConfigRetained = null;
      paintDesktopConfig({ ...session.snapshot().config, ...draft });
      $('#cfg-key').value = draft.apiKey || ''; $('#cfg-keys').value = (draft.apiKeys || []).join('\n');
      // state.cfg remains the server readback, not the unsaved retained form.
      state.cfg = session.snapshot().config; session.edit(); renderKeyChannels(state.cfg); updateWizardMode(); renderSetupDigest();
    }
    return true;
  })();
  desktopConfigLoading = work;
  try { return await work; } finally { if (desktopConfigLoading === work) desktopConfigLoading = null; }
}

async function reloadDesktopConfig() {
  if (desktopModelSession?.snapshot().busy) return false;
  if (desktopConfigBaseline && JSON.stringify(readDesktopConfigDraft()) !== desktopConfigBaseline && !confirm(I18N.t('settings.reloadDraft'))) return false;
  desktopModelSession?.close(); desktopModelSession = null; desktopConfigRetained = null;
  $('#cfg-key').value = ''; $('#cfg-keys').value = '';
  return ensureDesktopConfigSession();
}

async function clearDesktopExtraKeys() {
  if (!await ensureDesktopConfigSession() || desktopModelSession.snapshot().busy) return false;
  if (!confirm(I18N.t('settings.clearKeysConfirm'))) return false;
  return desktopModelSession.clearExtraKeys(readDesktopConfigDraft());
}

/**
 * 并发通道提示：既报"池里有几把 Key"，也报**调度器实时允许几条泳道**。
 *
 * 为什么要显示实时值：每把 Key 实际允许几并发只有服务商知道，调度器会按实测反馈
 * 自己加减（撞限流砍半、忙时有排队就加档），设置页那个按钮则是主动探一次。
 * 所以"当前 N 条"必须来自调度器（cfg.pool），不能拿 Key 数反推 —— 否则用户改了配置
 * 却发现并发没变，或者自适应已经涨上去了却仍显示 1，都会让人以为功能没生效。
 */
function renderKeyChannels(cfg) {
  const box = $('#cfg-keys');
  const hint = $('#cfg-channels');
  if (!box || !hint) return;
  const extra = (cfg && cfg.extraKeys) || 0;
  const pool = (cfg && cfg.pool) || null;
  const live = (pool && pool.channels) || (cfg && cfg.channels) || 1;
  const limits = pool && pool.slots ? pool.slots.map((s) => s.limit) : null;
  I18N.bind(box, extra ? 'settings.extraKeysSaved' : 'settings.extraKeysEmpty', { n: extra }, 'placeholder');
  I18N.bind(hint, 'profile.text', () => {
    const local = box.value.split(/[\s,;、]+/).filter(s => s.trim()).length;
    const detail = pool?.adaptive === false ? I18N.t('settings.poolOff') : pool?.ramps > 0 ? I18N.t('settings.poolRamps', { n: pool.ramps }) : I18N.t('settings.poolAdaptive');
    return { text: [local ? I18N.t('settings.keyDraftCount', { n: local }) : '', I18N.t('settings.pool', { n: live, limits: limits?.length > 1 ? I18N.t('settings.poolLimits', { limits: limits.join('/') }) : '', adaptive: detail }), I18N.t('settings.serialSpeech')].filter(Boolean).join(' ') };
  });
}

/** 主动探测每把 Key 的实际并发额度，并直接写进运行中的调度器 */
async function probeChannels() {
  if (!await ensureDesktopConfigSession() || desktopModelSession.snapshot().busy) return false;
  if (!confirm(I18N.t('settings.probeConfirm'))) return false;
  return desktopModelSession.probe(readDesktopConfigDraft());
}

async function testConfig() {
  if (!await ensureDesktopConfigSession()) return false;
  return desktopModelSession.test(readDesktopConfigDraft());
}

/* ======== B1c 四步开局 —— 桌面端接线 ========
   闸门（submitGate）、模式解析（resolveMode）、单次提交锁（createSubmitLock）与冻结快照都在
   web/shared/setup-wizard.js + draft-store.js 里，这里只负责：步进、把当前设置喂给向导、
   以及把"最终提交"交给向导的 commit()。**页面里不再有自己的建局判断**。 */
let setupWiz = null;
/** 惰性接线标志：renderSetupDigest() 每次重算都会跑到同步这一步，监听器只能绑一次 */
let setupWired = false;

/** 按当前档案建实例（`profileId` 决定草稿键与冻结快照里的归属） */
function newWizard() {
  const me = (state.profiles || []).find((p) => p.id === state.profileId);
  // Copy legacy per-tab drafts once. Delete the old copy only after a successful write.
  const D = window.WWDraftStore;
  if (state.profileId && !D.readSetupDraft(localStorage, state.profileId)) {
    const old = D.readSetupDraft(sessionStorage, state.profileId);
    if (old && D.writeSetupDraft(localStorage, state.profileId, old)) D.clearSetupDraft(sessionStorage, state.profileId);
  }
  return window.WWSetupWizard.createWizard({
    storage: localStorage,
    profileId: state.profileId || null,
    ownerNickname: me ? me.nickname : null,
    locale: I18N.getLocale(),
  });
}

/**
 * 向导实例（按档案跟随）。
 *
 * ⚠ 实例必须**跟着 state.profileId 走**：向导第一次被创建的时刻可以早于档案列表加载完成
 * （renderSetupDigest 在 init 里就跑，那时 profileId 还是 null），而实例里的 profileId 是**建实例时
 * 固化**的 —— 不重建的话，`commit()` 的冻结快照里归属永远是 null，确认区也会一直显示「（未命名）」，
 * 与"冻结的是当前档案"这条语义（§8.2 :265）不符。切档同理。
 * 重建时只恢复新档案自己的草稿与步数，不继承上一档案的状态。
 */
function wizardOf() {
  const pid = state.profileId || null;
  if (setupWiz && setupWiz.profileId !== pid) {
    setupWiz = null;
  }
  if (!setupWiz) setupWiz = newWizard();
  return setupWiz;
}

/** 板子记录：`state.meta.boards` 是 **id → 记录** 的映射（不是数组），这里两种形状都能取 */
function boardRecordOf(boardId) {
  const all = state.meta && state.meta.boards;
  if (!all) return null;
  if (Array.isArray(all)) return all.find((x) => x.id === boardId) || null;
  return all[boardId] || null;
}

/** 把当前设置喂给向导（开局草稿按档案落 localStorage；这里只是"当前值同步"） */
function syncWizardFromSetup() {
  // Language activation may synchronously repaint before the new profile's form is hydrated.
  if (!state.profileId || state.setupDraftProfileId !== state.profileId) return;
  const w = wizardOf();
  const seat = $('#my-seat') ? String($('#my-seat').value || '') : '';
  try {
    w.set({
      contentLocale: $('#content-locale')?.value || w.snapshot().contentLocale,
      boardId: state.setup.boardId,
      board: { boardId: state.setup.boardId, boardName: boardNameOf(state.setup.boardId), playerCount: boardTotal(), roles: state.setup.boardCounts },
      boardCounts: state.setup.boardCounts,
      playerCount: boardTotal(),
      rules: state.setup.rules,
      participation: state.setup.mode === 'watch' ? 'watch' : 'play',
      nickname: $('#my-name') ? $('#my-name').value.trim() : '',
      mySeat: state.setup.mode === 'play' ? (seat === 'random' ? 'random' : Number(seat) || null) : null,
      seatStrategy: seat === 'random' ? 'random' : 'fixed',
      mode: ($('#use-mock') && $('#use-mock').checked) ? 'mock' : 'real',
      aiRoster: captureSetupAiInputs().snapshot(),
    });
  } catch (e) { console.warn('[ww] 同步向导草稿失败', e); }
}

function boardNameOf(boardId) {
  const b = boardRecordOf(boardId);
  return b ? (b.name || b.label || boardId) : boardId;
}

/** 板子合法性：与设置屏顶部计数条**同一条判据**（人数 ≥4、狼 ≥1、狼不得过半），不合法要给具体原因 */
function boardLegality() {
  try {
    const total = boardTotal();
    const tpl = boardRecordOf(state.setup.boardId);
    // 权威来源是设置屏当前的计数（选模板时已从模板 roles 拷入；手动加减后 boardId 会变 'custom'），
    // 模板 roles 只作兜底 —— 否则"自定义板子"永远拿不到合法性判断、只会被判成合法。
    const counts = state.setup.boardCounts || {};
    const roles = Object.keys(counts).length ? counts : ((tpl && tpl.roles) || {});
    const roleMeta = state.meta && state.meta.roles;
    const wolves = roleMeta
      ? Object.entries(roles).filter(([r]) => roleMeta[r] && roleMeta[r].team === 'wolf')
        .reduce((a, [, n]) => a + (Number(n) || 0), 0)
      : Number(roles.wolf || roles.wolfking || 0);
    if (!total || total < 4) return { valid: false, reason: `板子人数不合法：当前 ${total || 0} 人（至少 4 人）` };
    if (!wolves) return { valid: false, reason: '板子里没有狼人：请至少加 1 名狼人' };
    if (wolves >= total - wolves) return { valid: false, reason: `狼人 ${wolves} 人不得达到或超过好人数（${total - wolves} 人）` };
    return { valid: true, reason: '' };
  } catch (e) { return { valid: true, reason: '' }; }
}

function openSetupWizard(step) {
  if (!state.profileId) { setSetupError(I18N.t('profiles.loadingFailed')); return; }
  // 惰性接线：模块加载时不绑（那时 #setup-section 还是 hidden 的展开前状态，而且 renderSetupDigest
  // 在初始化里会被调用多次），只在用户第一次真的打开向导时绑一次，重复打开也不会叠监听器。
  if (!setupWired) { setupWired = true; wireSetupWizard(); }
  if (setLobbyView('wizard') === false) return;
  void ensureDesktopConfigSession();
  $('#setup-page-kicker').textContent = 'NEW MATCH';
  $('#setup-page-title').textContent = I18N.t('home.wizardPage') || '创建对局';
  $('#setup-page-description').textContent = I18N.t('home.wizardDescription') || '';
  if (wizardOf().submissionPhase === 'created') setupWiz = newWizard();
  syncWizardFromSetup();
  applySetupStep(step == null ? wizardOf().step - 1 : step, { scroll: true });
  if (wizardOf().submissionPhase === 'unknown') renderDesktopCreateRecovery(wizardOf());
  else $('#setup-create-recovery')?.remove();
}

function applySetupStep(step, opts) {
  const w = wizardOf();
  const sec = $('#setup-section');
  const locked = w.submissionPhase !== 'editing';
  const n = locked ? 3 : Math.max(0, Math.min(w.steps - 1, Math.trunc(Number(step)) || 0));
  const changed = sec && sec.dataset.step !== String(n);
  rememberLobbyRoute('wizard', n);
  w.goTo(n + 1); // DOM indexes are zero-based; shared steps are one-based.
  if (sec) sec.dataset.step = String(n);
  const preflight = $('#wizard-preflight');
  if (preflight) preflight.hidden = n !== 0;
  updateWizardMode();
  document.querySelectorAll('[data-setup-step-btn]').forEach((b) => {
    b.setAttribute('aria-selected', String(Number(b.dataset.setupStepBtn) === n));
    b.disabled = locked;
  });
  const hint = $('#setup-step-hint');
  if (hint) {
    // ⚠ 向导的返回对象**没有** STEPS（web/shared/setup-wizard.js:269 只导出 set/setMode/next/back/goTo/freeze/commit/snapshot
    //   + step/stepId/steps 三个 getter）⇒ 这里只能用 stepId 取标签，写 w.STEPS[i].hint 会抛 TypeError、把后面的
    //   dataset.step 与确认区渲染一起带走（这正是 M3 第二批真页面 --full 全线超时的原因之一）。
    const stepLabels = {
      board: '第 2 步 · 板子与规则（这一步不会建局）',
      participation: '第 3 步 · 参与与座位（这一步不会建局）',
      confirm: '第 4 步 · 确认后才会建局',
    };
    const stepLabelsEn = {
      board: 'Step 2 · Board & rules (no match is created yet)',
      participation: 'Step 3 · Participation & seat (no match is created yet)',
      confirm: 'Step 4 · A match is created only after confirmation',
    };
    hint.textContent = I18N.getLang() === 'en'
      ? (n === 0 ? 'Choose free practice or save a model and API key first' : (stepLabelsEn[w.stepId] || ''))
      : (n === 0 ? '先选择免费试玩或保存模型与 API Key' : (stepLabels[w.stepId] || ''));
  }
  const prev = $('#setup-prev'); if (prev) prev.disabled = locked || n <= 0;
  const next = $('#setup-next'); if (next) { next.disabled = locked || n >= w.steps - 1; next.hidden = n >= w.steps - 1; }
  const confirm = $('#setup-confirm'); if (confirm) confirm.disabled = locked;
  if (n === w.steps - 1) renderSetupConfirm();
  if (changed) window.WWPresentation.enter(sec);
  if (opts && opts.scroll && sec) sec.scrollIntoView({ behavior: window.WWPresentation.reducedMotion() ? 'auto' : 'smooth', block: 'start' });
}

function updateWizardMode() {
  const mock = !!($('#use-mock') && $('#use-mock').checked);
  const sec = $('#setup-section');
  if (sec) sec.dataset.mode = mock ? 'mock' : 'real';
  const mockBtn = $('#wizard-mode-mock');
  const realBtn = $('#wizard-mode-real');
  if (mockBtn) mockBtn.setAttribute('aria-pressed', String(mock));
  if (realBtn) realBtn.setAttribute('aria-pressed', String(!mock));
  const status = $('#wizard-key-status');
  if (status) I18N.bind(status, mock ? 'wizard.mockHint' : !state.cfg?.hasKey ? 'wizard.keyMissing'
    : state.cfg.keyBindingValid === false ? 'setup.bindingInvalid' : state.cfg.connectionStatus?.status === 'verified' ? 'setup.modelVerified'
      : state.cfg.connectionStatus?.status === 'failed' ? 'setup.modelTestFailed' : 'setup.modelSaved', { model: I18N.displayText(state.cfg?.model) });
}

/** 第四步确认区：行文案来自共享 summarize()（两端同一份），不在页面里再拼一套 */
function renderSetupConfirm() {
  const box = $('#setup-confirm-rows');
  if (!box) return;
  const cfg = state.cfg || {};
  state.setupReviewedRevision = cfg.connectionStatus?.revision;
  const rows = window.WWSetupWizard.summarize(wizardOf().snapshot(), {
    locale: I18N.getLocale(), profileName: I18N.profileName(state.profiles.find(p => p.id === wizardOf().profileId)),
    boardName: window.WWContentLocale.board(state.setup.boardId, state.meta.boards[state.setup.boardId], I18N.getLocale()).name,
    hasApiKey: !!cfg.hasKey,
    bindingValid: cfg.keyBindingValid !== false,
    connectionStatus: cfg.connectionStatus,
    model: cfg.model || '',
  });
  const esc = (s) => escapeHtml(String(s));
  box.innerHTML = rows.map((r) => `<div class="setup-confirm-row"><span class="k">${esc(r.label)}</span><span class="v">${esc(r.text)}</span></div>`).join('');
  const fix = $('#setup-fix-settings');
  if (fix) fix.hidden = !rows.some(r => r.key === 'model' && ['missing', 'invalid', 'saved', 'failed'].includes(r.status));
}

function wireSetupWizard() {
  document.querySelectorAll('[data-setup-step-btn]').forEach((b) => {
    b.addEventListener('click', () => applySetupStep(Number(b.dataset.setupStepBtn)));
  });
  const prev = $('#setup-prev'); if (prev) prev.addEventListener('click', () => applySetupStep(Number($('#setup-section').dataset.step || 0) - 1));
  const next = $('#setup-next'); if (next) next.addEventListener('click', () => {
    const now = Number($('#setup-section').dataset.step || 0);
    if (now === 0 && !$('#use-mock').checked && !(state.cfg && state.cfg.hasKey)) {
      updateWizardMode();
      $('#cfg-key').focus();
      return;
    }
    applySetupStep(now + 1);
  });
  const confirm = $('#setup-confirm'); if (confirm) confirm.addEventListener('click', () => startGame());
  const home = $('#setup-home'); if (home) home.addEventListener('click', () => setLobbyView('lobby'));
  const fix = $('#setup-fix-settings');
  if (fix) fix.addEventListener('click', openDesktopModelRepair);
  const chooseMode = (mock) => {
    const cb = $('#use-mock');
    if (cb && cb.checked !== mock) { cb.checked = mock; cb.dispatchEvent(new Event('change', { bubbles: true })); }
    updateWizardMode();
  };
  const mockChoice = $('#wizard-mode-mock'); if (mockChoice) mockChoice.addEventListener('click', () => chooseMode(true));
  const realChoice = $('#wizard-mode-real'); if (realChoice) realChoice.addEventListener('click', () => chooseMode(false));
  const mockCb = $('#use-mock');
  if (mockCb) mockCb.addEventListener('change', () => {
    try {
      const result = wizardOf().setMode(mockCb.checked ? 'mock' : 'real', { explicit: true });
      if (!result.ok) throw new Error(result.reason);
      renderSetupDigest();
    } catch (e) {
      mockCb.checked = wizardOf().modeOf() === 'mock';
      setSetupError(String(e.message || e));
    }
    updateWizardMode();
  });
}

async function startGame() {
  setSetupError('');
  if (!state.profileId) { setSetupError(I18N.t('profiles.loadingFailed')); return; }
  const guard = getRequestGuard(); const ticket = guard.begin(state.profileId);
  const wiz = wizardOf();
  const current = () => guard.isCurrent(ticket) && setupWiz === wiz;
  if (wiz.submissionPhase === 'unknown') { renderDesktopCreateRecovery(wiz); return; }
  try {
    const total = boardTotal();
    const useMock = $('#use-mock').checked;
    // 真实模式缺 Key：客户端先行阻止并引导（服务端门禁保留，这里是更早、更有指向性的失败）
    if (!useMock && state.cfg && !state.cfg.hasKey) {
      setSetupError(I18N.t('wizard.keyMissing'));
      openDesktopModelRepair();
      return;
    }
    // 座位：'random'（默认，由服务端抽签）或明确的号数；纯观战没有人类座位
    const seatChoice = state.setup.mode === 'play' ? String($('#my-seat').value || 'random') : '0';
    const randomSeat = seatChoice === 'random';
    const mySeat = randomSeat ? 0 : Number(seatChoice);
    const humanName = $('#my-name').value.trim() || I18N.t('setup.defaultName');
    const roster = captureSetupAiInputs();
    const contentLocale = wiz.snapshot().contentLocale;
    const players = [];
    for (let i = 1; i <= total; i++) {
      if (i === mySeat) {
        players.push({ name: humanName, isHuman: true, personality: '' });
      } else {
        players.push({ ...roster.player(i, contentLocale), isHuman: false });
      }
    }
    persistSeatChoice(seatChoice);
    // ---- 最终提交（§8.2 :265）：闸门 → 冻结快照 → 单次提交锁 → 建局。
    // create 回调收的是**冻结载荷**（payload），不再读任何"当前"状态 ⇒ 提交那一刻之后切档/改昵称都影响不到这一局。
    wiz.set({ players });
    const legality = boardLegality();
    const outcome = await wiz.commit({
      locale: I18N.getLocale(),
      hasApiKey: !!(state.cfg && state.cfg.hasKey),
      bindingValid: !state.cfg || state.cfg.keyBindingValid !== false,
      boardValid: legality.valid,
      boardReason: legality.reason,
      expectedModelConfigRevision: state.setupReviewedRevision,
      create: async (payload) => {
        // One shared body builder consumes only the persisted confirmation snapshot.
        return api('POST', '/api/games', window.WWSetupWizard.toRequest(payload));
      },
      // §8.2 :266「建局结果不明 ⇒ 先查已有对局」：只查、不自动重建，查到的东西交回给用户判断
      queryExisting: queryDesktopWizardGames,
    });
    if (!current()) return;
    if (!outcome.allowed) {
      setSetupError(`✗ ${outcome.reason}`);
      if (outcome.unknown) renderDesktopCreateRecovery(wiz);
      if (outcome.fix === 'settings') openDesktopModelRepair();
      if (outcome.fix === 'board') { applySetupStep(1); }
      return;
    }
    await finishDesktopCreation(wiz, outcome.created, current);
  } catch (e) {
    if (current()) {
      setSetupError(I18N.errorMessage({ errorCode: e.errorCode || e.response?.errorCode, error: e.message }, e.status));
      if (wiz.submissionPhase === 'unknown') renderDesktopCreateRecovery(wiz);
    }
  }
}

async function finishDesktopCreation(wiz, created, isCurrent) {
  if (!isCurrent()) return;
  const handle = { gameId: created.gameId, playerToken: created.playerToken, godToken: created.godToken,
    mySeat: created.mySeat, mock: wiz.frozen.mode === 'mock', savedAt: Date.now(),
    ownerProfileId: wiz.profileId || null, ownerNickname: wiz.ownerNickname || null, contentLocale: created.contentLocale || wiz.frozen.contentLocale };
  try { window.WWGameDraft.writeHandle(localStorage, 'ww_current', handle); }
  catch (_) { wiz.deferCreated(); throw Object.assign(new Error('Match handle storage failed'), { errorCode: 'CREATE_DRAFT_STORAGE' }); }
  state.game = handle; state.gameMeta = { mock: handle.mock }; wiz.finalizeCreated();
  try { await api('POST', `/api/games/${created.gameId}/start`, { token: created.godToken }); }
  catch (e) {
    if (!isCurrent()) return;
    setSetupError(I18N.t('setup.startFailed', { error: I18N.displayText(e.message) }));
    setLobbyView('lobby'); await checkResume(); return;
  }
  if (isCurrent()) enterGameScreen();
}

function queryDesktopWizardGames(snapshot) {
  return window.WWSetupWizard.queryAttempt(api, snapshot);
}
function renderDesktopCreateRecovery(wizard) {
  const guard = getRequestGuard(); const ticket = guard.begin(wizard.profileId);
  const isCurrent = () => guard.isCurrent(ticket) && setupWiz === wizard;
  if (!isCurrent()) return;
  let box = $('#setup-create-recovery');
  if (!box) { box = el('div'); box.id = 'setup-create-recovery'; $('#setup-confirm-rows').before(box); }
  setSetupError('');
  box.recoveryPanel?.dispose();
  box.recoveryPanel = window.WWSetupRecoveryUI.mount(box, { wizard, I18N, isCurrent, query: queryDesktopWizardGames,
    create: payload => api('POST', '/api/games', window.WWSetupWizard.toRequest(payload)), confirmRetry: message => confirm(message),
    onMatches: openHistoryPage, onCreated: (created, current) => finishDesktopCreation(wizard, created, current),
    onContinue: async (receipt, current) => {
      const next = await window.SessionModel.prepareStart(api, { ...receipt }, wizard.profileId, () => false, {
        isCurrent: current, beforeStart: handle => window.WWGameDraft.writeHandle(localStorage, 'ww_current', handle),
      });
      if (!next || !current()) return;
      window.WWGameDraft.writeHandle(localStorage, 'ww_current', next);
      wizard.acknowledgeRecovered({ explicit: true, gameId: next.gameId, ownerProfileId: next.ownerProfileId });
      wizard.finalizeCreated(); state.game = next; state.gameMeta = { mock: !!next.mock }; enterGameScreen();
    },
  });
  applySetupStep(3); void box.recoveryPanel.initialize();
}

function setSetupError(message) {
  for (const id of ['setup-error', 'wizard-error']) {
    const node = $(`#${id}`);
    if (node) node.textContent = message;
  }
}

/** 记住座位偏好（含 'random'）：否则每次回来都要重新选，默认又会回到 1 号 */
function persistSeatChoice(choice) {
  window.WWGameDraft.writeSeat(localStorage, 'ww_seat', choice);
}

function savedSeatChoice() {
  return window.WWGameDraft.readSeat(localStorage, 'ww_seat');
}

/** 恢复/找回进行中的对局：优先用本地令牌；令牌丢失则从最近未结束存档找回 */
async function checkResume() {
  state.resume = null;
  $('#resume-box').classList.add('hidden');
  const saved = window.WWGameDraft.readHandleRaw(localStorage, 'ww_current');
  if (saved) {
    try {
      const g = window.WWGameDraft.parseHandle(saved);
      const v = await api('GET', `/api/games/${g.gameId}/session?token=${g.playerToken || g.godToken}`);
      // 注意：判断"能否继续"必须用 inMemory（对局是否还在服务端内存里）。
      // 曾经这里用的是 v.live —— 那是流式直播缓冲，没人在打字时就是 null，
      // 于是刷新页面会被误判成"不可恢复"，紧接着把用户令牌删掉（丢档）。
      if (v && !v.finished && (v.started || window.SessionModel.canStart(v))) {
        state.resume = { ...window.SessionModel.withView(g, v), needsStart: !v.started };
        showResumeCard(I18N.t(!v.started ? 'setup.continueCreated' : v.inMemory ? 'resume.activeTitle' : 'resume.diskTitle'), `${v.ownerNickname || (I18N.getLang() === 'en' ? 'Previous player' : '原档案')} · ${await resumeDetail(g.gameId, v)}`);
        return;
      }
      window.WWGameDraft.clearHandle(localStorage, 'ww_current'); // 已结束/从未开局（设置页放弃的创建残留）→ 不恢复
    } catch (_) { /* 网络/权限失败不删除凭证 */ }
  }
  // 令牌丢失（如清了浏览器缓存/误点清除）：从最近未结束的对局找回令牌
  try {
    const { rows } = await api('GET', '/api/games');
    const unfinished = window.SessionModel.findOwned(rows, state.profileId);
    if (unfinished) {
      const tokens = await api('GET', `/api/games/${unfinished.id}/tokens`);
      const g = { gameId: unfinished.id, playerToken: tokens.player, godToken: tokens.god, mock: !!unfinished.mock };
      const v = await api('GET', `/api/games/${g.gameId}/session?token=${g.playerToken || g.godToken}`);
      if (v && !v.finished) {
        window.WWGameDraft.writeHandle(localStorage, 'ww_current', g);
        state.resume = { ...window.SessionModel.withView(g, v), needsStart: !v.started };
        showResumeCard(I18N.t(!v.started ? 'setup.continueCreated' : v.inMemory ? 'resume.activeTitle' : 'resume.diskTitle'), `${v.ownerNickname || (I18N.getLang() === 'en' ? 'Previous player' : '原档案')} · ${await resumeDetail(g.gameId, v)}`);
        return;
      }
    }
  } catch (_) { /* 无可恢复对局 */ }
  // 无可恢复局：给明确空态（FIN-04 §8.1），而不是悄悄什么都不显示
  const empty = $('#resume-empty');
  if (empty) empty.classList.remove('hidden');
}

/** 首页「继续上局」卡：标题 + 模式/阶段/人数/保存时间（详情并入标题行，详情拿不到不影响恢复本身） */
function showResumeCard(title, detail) {
  const box = $('#resume-box');
  if (!box) return;
  box.classList.remove('hidden');
  const empty = $('#resume-empty');
  if (empty) empty.classList.add('hidden');
  const h = box.querySelector('h2');
  if (h) h.textContent = title;
  // meta 独立成行（UI 审查：一行五层括号信息过载，层级混乱）
  const meta = box.querySelector('#resume-meta');
  if (meta) meta.textContent = detail || '';
}

/**
 * 恢复卡片的一行详情（P3-a + FIN-04）：阶段 / 人数 / 试玩还是真局 / 存档多久前。
 * 以前卡片只有一句"发现对局"，玩家不知道要恢复的是哪一局什么状态（实测反馈）。
 * 拿不到详情不影响恢复 —— 详情是锦上添花，恢复本身不能因为它失败。
 */
async function resumeDetail(gameId, v) {
  const en = I18N.getLang() === 'en';
  const phaseEn = { setup: 'Setup', night: 'Night', dawn: 'Dawn', sheriff: 'Sheriff race', speech: 'Day speech', vote: 'Exile vote', pk: 'Tie-break', over: 'Result' };
  const parts = [];
  if (v && v.phase) parts.push(en ? (phaseEn[v.phase] || v.phase) : (PHASE_LABEL[v.phase] || v.phase));
  if (v && v.day != null) parts.push(en ? `Day ${v.day}` : `第 ${v.day} 天`);
  try {
    const { rows } = await api('GET', '/api/games');
    const r = (rows || []).find((x) => x.id === gameId);
    if (r) {
      if (r.seats) parts.push(en ? `${r.seats} players` : `${r.seats} 人局`);
      parts.push(en ? (r.mock ? 'Practice' : 'Real match') : (r.mock ? '试玩局' : '真实对局'));
      if (r.date) {
        const mins = Math.round((Date.now() - new Date(r.date).getTime()) / 60000);
        if (mins >= 1) parts.push(en ? `saved ${mins} min ago` : `存档于 ${mins} 分钟前`);
      }
    }
  } catch (_) { /* 详情拿不到就只显示已知信息 */ }
  return parts.join(' · ');
}

async function resumeGame() {
  if (state.resuming) return;
  state.resuming = true;
  try {
    const handle = state.resume || window.WWGameDraft.readHandle(localStorage, 'ww_current');
    if (!handle) return;
    const next = await window.SessionModel[handle.needsStart ? 'prepareStart' : 'prepare'](api, handle, state.profileId, confirmForeignOwner, {
      beforeStart: candidate => window.WWGameDraft.writeHandle(localStorage, 'ww_current', candidate),
    });
    if (!next) return;
    handle.recoveryWizard?.acknowledgeRecovered({ explicit: true, gameId: next.gameId, ownerProfileId: next.ownerProfileId });
    delete next.recoveryWizard; // UI-only state must not enter the persisted game handle.
    delete next.needsStart;
    state.game = next;
    window.WWGameDraft.writeHandle(localStorage, 'ww_current', next);
    handle.recoveryWizard?.finalizeCreated();
    // ⚠ 下面这行 removeItem（以及上面「放弃并清除」里的那一行）是**向后兼容的清理，不是死代码**：
    // 该键由 37555ae 引入（当时 setItem/getItem 配合 resumeFromAnchor 使用），493ec8f 把恢复机制
    // 整体迁到 SessionModel + ww_current 之后，写/读两侧都不再需要它 —— 全仓库现在只剩这两处 removeItem。
    // 删掉它们不会"清理代码"，反而会让**老用户浏览器里那份残留值永远留在 localStorage**：它既没有
    // 测试覆盖，也没有任何界面读它，于是再没人知道它是什么。保留的成本是两行，收益是老设备升级后不留垃圾键。
    // 另有一条静态守卫（test/ww-resumable.test.js）禁止这个键出现任何 setItem/getItem：
    // 将来若有人重新启用它却没有配套测试，守卫会先判红。
    localStorage.removeItem('ww_resumable');
    enterGameScreen();
  } catch (e) { alert(`恢复失败：${e.message}`); }
  finally { state.resuming = false; }
}

// ---------------- 玩家档案（PROF-01/04，方案 §3） ----------------
// 本机多档案：昵称/头像/简介/战绩/笔记/经验池按档案隔离；API 配置是安装级的，切换档案不动它。
// 唯一身份是 UUID，昵称允许重名。归档替代删除；删除只对已归档档案开放（二次确认）。
//
// M1 §4.1 头像的唯一真值在 web/shared/ 的两个共享模块（手机端 m.js 引用同一份，所以"两端一致"
// 是结构事实而不是"两处碰巧写得一样"——改造前那份九宫格 emoji 表就是这样长成两份的）：
//   · avatar-badge.js —— 八个内置头像的统一线稿徽记（一份 <symbol> 定义 + <use> 引用）与显示回落；
//   · avatar-image.js —— 选图预检 / 居中覆盖裁切 / 只编码一次 / 2MiB 守卫 / §4.3 三接口的请求形状。
// 本节只保留"画在哪块 DOM、由谁触发"。
// ⚠ 纪律：只改**头像**那一行。聊天内容、玩家昵称、战绩/日志文案里的正常 emoji 一个都不动
//    （头像之外没有第二条 emoji 清理路径，也不加任何全局 emoji 正则）。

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
      // M2-d §8.2 :263：切档不继承上一档案草稿 —— 归属档案变了才重画设置屏（没有草稿 ⇒ 回该档案默认值）
      if (state.setupDraftProfileId !== (state.profileId || null)) loadSetupDraftFor(state.profileId);
    },
    onFailed: (msg) => renderProfileStrip(I18N.t('profile.readFailed', { label: I18N.t('profile.listTitle'), error: I18N.displayText(msg, 'common.unknownError') })),
  });
}

/**
 * AC-04：恢复前的归属守卫。本局 owner ≠ 当前浏览档案时弹三选：
 * ① 切回原档案并恢复（推荐）② 仍以当前档案身份进入（顶栏如实标注本局归属）③ 取消留在首页
 */
async function confirmForeignOwner(v) {
  const ownerName = v.ownerNickname || '原档案';
  const cur = (state.profiles || []).find((x) => x.id === state.profileId);
  const curName = cur ? cur.nickname : '当前档案';
  return new Promise((resolve) => {
    const wrap = el('div');
    const head = el('div', 'mhead', '<h2>⚠ 对局归属确认</h2>');
    const body = el('div', 'mbody');
    body.appendChild(elText('p', null, `这局对局属于档案「${ownerName}」，而当前浏览的是「${curName}」。笔记与战绩始终记入本局归属档案。`));
    const br = el('div', 'btnrow');
    const sw = el('button', 'btn', `切回「${ownerName}」并恢复`);
    sw.disabled = !(state.profiles || []).some((p) => p.id === v.ownerProfileId && !p.archivedAt);
    sw.addEventListener('click', () => {
      const op = (state.profiles || []).find((x) => x.id === v.ownerProfileId);
      if (op) { onSelectProfile(op.id); }
      closeModal();
      resolve(true);
    });
    const keep = el('button', 'btn ghost', '保持当前档案，进入原档案对局');
    keep.addEventListener('click', () => {
      closeModal();
      resolve(true);
    });
    const cancel = el('button', 'btn ghost', '暂不恢复');
    cancel.addEventListener('click', () => { closeModal(); resolve(false); });
    br.append(sw, keep, cancel);
    body.appendChild(br);
    wrap.append(head, body);
    openModal(wrap, { onDismiss: () => { closeModal(); resolve(false); } });
  });
}

/** 当前档案的偏好（无档案时回落默认值） */
function currentProfilePrefs() {
  return window.WWProfileState.prefsOf(state.profiles, state.profileId);
}

/**
 * 偏好控件（同一套语义在桌面端有**两组**控件：开局设置页 #pref-*、玩家中心 #pc-pref-*）。
 * 回显两组都写 —— 只写一组就会出现"同一份偏好在两个入口显示不同值"。
 * 为什么不共用一组 id：同一文档里 id 必须唯一，第二处只能另起前缀。
 */
const PREF_CONTROL_PAIRS = [['#pref-font', '#pc-pref-font'], ['#pref-layout', '#pc-pref-layout'], ['#pref-motion', '#pc-pref-motion']];

/** 偏好应用：html[data-pref-*] → style.css 共享变量（双端同一套语义） */
function applyProfilePrefs(prefs) {
  audioUI?.refresh();
  const p = prefs || {};
  const root = document.documentElement;
  root.dataset.prefFont = Number(p.fontScale) > 1 ? 'lg' : (Number(p.fontScale) > 0 && Number(p.fontScale) < 1 ? 'sm' : 'std');
  root.dataset.prefLayout = p.layout === 'compact' ? 'compact' : 'reading';
  root.dataset.prefMotion = p.reducedMotion ? '0' : '1';
  // 控件回显（两组界面各自存在时都要写）
  const [fontIds, layoutIds, motionIds] = PREF_CONTROL_PAIRS;
  for (const id of fontIds) { const n = document.querySelector(id); if (n) n.value = root.dataset.prefFont; }
  for (const id of layoutIds) { const n = document.querySelector(id); if (n) n.value = root.dataset.prefLayout; }
  for (const id of motionIds) { const n = document.querySelector(id); if (n) n.checked = !!p.reducedMotion; }
}

/**
 * 偏好保存（计划书 §5.3）：**写入收进串行队列** —— 同一档案串行、合并尚未发送的连续修改，
 * 409 时重读服务端版本、无冲突字段合并后重试一次，同字段冲突保留草稿并说明。
 * 这些判断全在 `web/shared/prefs-queue.js`（Node 单测逐条覆盖），这里只做「谁触发、写哪份缓存、画不画页面」。
 *
 * §5.3 第三条：请求完成时若已切档 ⇒ **只更新原档案缓存，不改变当前页面**。
 * 判据用发起时的代次票据（request-guard），所以 A→B→A 绕一圈也不会把旧结果画上去。
 */
async function saveProfilePrefs(prefs) {
  const status = document.querySelector('#pref-status');
  const payload = {
    fontScale: Number(prefs.fontScale) || 1,
    layout: prefs.layout || 'reading',
    reducedMotion: !!prefs.reducedMotion,
  };
  const pid = state.profileId;
  const prof = state.profiles.find((x) => x.id === pid);
  if (!prof) { applyProfilePrefs(currentProfilePrefs()); if (status) status.textContent = '尚未加载档案，偏好未保存。'; return; }
  const ticket = getRequestGuard().begin(pid);
  const out = await getPrefsQueue().submit(pid, payload);
  if (out.profile) { prof.preferences = out.profile.preferences; prof.revision = out.profile.revision; }
  // 迟到的完成：**只更新原档案缓存**（上面两行已经写了），当前页面一个像素都不动
  if (!getRequestGuard().isCurrent(ticket)) return;
  applyProfilePrefs(prof.preferences); // 成功用服务端值回显；失败/冲突回滚到档案既有值
  if (!status) return;
  if (out.status === 'saved') status.textContent = '已保存到当前档案 ✓';
  else if (out.status === 'conflict') {
    const fields = Object.keys(out.conflict).join('、');
    status.textContent = `保存冲突：另一窗口改了同一字段（${fields}），无冲突的字段已保存；`
      + '你改的内容仍留在控件上（草稿未丢），请重新选择后再保存。';
  } else status.textContent = `保存失败已回退：${(out.error && out.error.message) || '未知错误'}`;
}

/**
 * 偏好控件 → 即时生效 + 落档案（桌面端两组控件共用一份；谁触发的谁把三个控件传进来）。
 * ⚠ 不要把它直接当 change 监听器：形参就是三个控件，事件对象会被当成 f 传进来。
 */
function commitPrefsFromControls(f, l, m) {
  const prefs = {
    fontScale: f && f.value === 'lg' ? 1.2 : (f && f.value === 'sm' ? 0.9 : 1),
    layout: l && l.value === 'compact' ? 'compact' : 'reading',
    reducedMotion: !!(m && m.checked),
  };
  applyProfilePrefs(prefs); // 先即时生效
  saveProfilePrefs(prefs);  // 再落档案（失败自动回退）
}

/** 开局设置页那组控件（#pref-*）的监听器：无参，读数走 id 查询 */
function onPrefControlChange() {
  commitPrefsFromControls(document.querySelector('#pref-font'), document.querySelector('#pref-layout'), document.querySelector('#pref-motion'));
}

/** 玩家中心那组控件（#pc-pref-*）的监听器：与设置页写同一份数据（§5 组③） */
function onPcPrefControlChange() {
  commitPrefsFromControls(document.querySelector('#pc-pref-font'), document.querySelector('#pc-pref-layout'), document.querySelector('#pc-pref-motion'));
}

function profileLabel(p) {
  // <option> 只能承载纯文本，装不下 SVG 徽记 —— 这里用徽记的**可读名**保住"是哪个内置头像"
  // 这条信息（不再需要第二张 emoji 对照表），聊天/昵称里的 emoji 与此无关、照旧。
  return `${window.WWAvatarBadge.textLabel(p.avatarId)} ${I18N.profileName(p)}${p.archivedAt ? I18N.t('profile.archived') : ''}`;
}

function renderProfileStrip(err) {
  const sel = $('#profile-select');
  if (sel) {
    sel.innerHTML = '';
    for (const p of state.profiles.filter((x) => !x.archivedAt)) {
      const o = el('option', null, escapeHtml(profileLabel(p)));
      o.value = p.id;
      sel.appendChild(o);
    }
    if (state.profileId) sel.value = state.profileId;
    sel.disabled = !state.profiles.length;
    if (err) sel.title = err; else sel.removeAttribute('title');
  }
  renderHomeProfile(err);
  renderTopbarIdentity();
}

/** 首页第一屏的当前档案（FIN-04）：头像 + 昵称，与管理入口并存；数据同源 state.profiles */
function renderHomeProfile(err) {
  const av = $('#home-avatar');
  const nick = $('#home-nick');
  const p = (state.profiles || []).find((x) => x.id === state.profileId);
  // 共享模块保证这里永远只有两种结果：自定义图（用服务端给的 avatarUrl），或该档案 avatarId
  // 对应的内置徽记；缺失/脏数据也回落到默认徽记 —— 不存在"什么都不画"的第三种情况。
  renderAvatarInto(av, p);
  if (nick) {
    nick.textContent = p ? I18N.profileName(p) : I18N.t(err ? 'profiles.loadingFailed' : 'profiles.default');
    nick.title = err ? (I18N.getLang() === 'en' ? I18N.t('profiles.loadingFailed') : err) : nick.textContent;
  }
}

/** 局中顶栏：当前档案昵称（对局归属的可见标识，FIN-05） */
function renderTopbarIdentity() {
  const node = $('#topbar-profile');
  if (!node) return;
  // AC-04：对局中显示**本局实际归属**（创建时固化的 owner 快照），不是当前浏览档案
  const owner = state.game && state.game.ownerNickname ? { id: state.game.ownerProfileId, nickname: state.game.ownerNickname, englishName: state.game.ownerEnglishName } : null;
  const p = owner || (state.profiles || []).find((x) => x.id === state.profileId);
  const foreign = owner && state.profileId && state.game.ownerProfileId !== state.profileId;
  node.textContent = p ? owner ? I18N.t('game.owner', { name: I18N.profileName(p) }) : I18N.profileName(p) : I18N.t('game.unowned');
  node.title = owner ? I18N.t(foreign ? 'game.foreignOwner' : 'game.ownerTitle') : '';
}

/** 「关于」分组：版本 + 运行端（不做假信息；能力只有实际接入的才展示） */
function renderAbout() {
  const box = $('#about-version');
  if (!box) return;
  const version = state.meta?.version || I18N.t('common.unavailable');
  box.textContent = I18N.getLang() === 'en' ? `AI Werewolf · v${version} · desktop browser` : `AI 狼人杀 · 版本 v${version} · 桌面浏览器端`;
}

/** 连接/保存状态点（FIN-05 顶栏）：ok=实时推送，warn=轮询降级，off=未连接 */
function setConnDot(kind, text) {
  const dot = $('#conn-dot');
  if (!dot) return;
  dot.classList.remove('conn-ok', 'conn-warn', 'conn-off');
  dot.classList.add(`conn-${kind === 'ok' || kind === 'warn' ? kind : 'off'}`);
  if (text) dot.title = text;
}

function onSelectProfile(pid) {
  // §5.2：本窗口有未保存的资料或笔记 ⇒ 切档先确认（用户取消就停在这里，草稿一个字都不动）
  const decision = window.WWSwitchGuard.decideSwitch({ dirty: hasUnsavedDraft(), source: window.WWSwitchGuard.SELF });
  if (decision.action === 'confirm' && !confirm(I18N.t('profile.switchConfirm', { reason: decision.reason }))) return;
  if (setupWiz?.submissionPhase === 'submitting') { setSetupError(I18N.t('setup.submitting')); return; }
  persistSetupDraft(); // Capture the outgoing profile before selection and language repaint.
  // §5.2 先换代再写存储：切档之前发出的请求回来时一律作废（迟到响应不得覆盖新档案页面）
  getRequestGuard().setCurrent(pid);
  // M1：写选中键 + 昵称预填收在共享模块（两端原本逐字相同），这里只接本端的界面刷新
  window.WWProfileState.selectProfile({ state, storage: localStorage, profileId: pid, nameInput: $('#my-name') });
  void getProfileLocaleController().activate(state.profiles.find(p => p.id === pid));
  applyProfilePrefs(currentProfilePrefs()); // 切档 → 外观偏好跟着档案走
  renderHomeProfile();
  renderTopbarIdentity();
  if (!state.game) checkResume();
  loadSetupDraftFor(pid); // §8.2 :263 切档不继承上一档案草稿（该档案自己的草稿，没有则回默认值）
  if ($('#screen-setup')?.dataset.view === 'wizard') applySetupStep(wizardOf().step - 1);
}

/**
 * 玩家中心（计划书 §5，桌面端）：四组与手机端**同构** —— 组名与顺序逐字一致
 * （①个人资料 ②对局与战绩 ③外观与操作 ④数据管理）。
 * 入口三处共用这一个函数：首页 hero 的「玩家中心」`#btn-profiles-entry`、
 * 设备与数据卡 `#btn-device-profiles`、局中顶栏 `#btn-player-center`。
 *
 * 旧名 `openProfileManager` 保留为别名：openProfileTrash / openProfileEdit / openProfileImport
 * 的"返回档案列表"路径都走它，且 scripts/ui-check.js 整段真路（档案 / 头像 / 回收区）依赖本函数
 * 渲染出的 `#pm-trash-entry` / `#pm-trash-list` / `.pm-row[data-profile-id]` / `.pm-ops` 次序
 * （第 1 个键是「选用」、第 2 个是「编辑」）/ `.btnrow` 按钮族 —— 这些结构不许顺手改。
 */
const PC_GROUPS = [
  { id: 'profile', title: '个人资料' },
  { id: 'games', title: '对局与战绩' },
  { id: 'appearance', title: '外观与操作' },
  { id: 'data', title: '数据管理' },
];

/**
 * 取一份数据，失败与超时都翻成**可渲染的结果**（永不 reject）。
 * 玩家中心要先取数再一次画完，所以任何一个慢接口都不能把弹层拖住：
 * 2.5s 没回来就按"读取失败（超时）"渲染，其余段落照常。
 */
function pcFetch(path) {
  if (!path) return Promise.resolve({ ok: false, err: new Error('尚未加载档案') });
  return Promise.race([
    api('GET', path).then((data) => ({ ok: true, data })).catch((err) => ({ ok: false, err })),
    new Promise((res) => { setTimeout(() => res({ ok: false, err: new Error('读取超时（2.5 秒）') }), 2500); }),
  ]);
}

/**
 * 打开玩家中心。**先取数、再一次画完**，不是"先画骨架再异步填" —— 后者会让弹层在打开后
 * 继续长高，④组（数据管理）的按钮跟着往下位移：玩家/脚本按下的位置已经不是它了
 * （脚本的 realClick 会先在元素几何上做命中测试、再发鼠标事件，几何一变就落到别处，
 *  实测表现为"点回收站没反应"，且只在打开后的几十毫秒内出现，是间歇性红）。
 */
let playerCenterReadSeq = 0, profileDataUI = null;
function getProfileDataUI() {
  if (!profileDataUI) profileDataUI = window.WWProfileDataUI.create({ state, I18N, api, el, ln, lb, getRequestGuard,
    document, confirm, alert, archiveBlockReason: window.WWSwitchGuard.archiveBlockReason,
    pageEpoch: () => state.pageEpoch || 0, reloadProfiles: loadProfiles, afterImport: openPlayerCenter });
  return profileDataUI;
}

async function openPlayerCenter() {
  closeModal();
  if ($('#player-page').hidden) state.playerReturn = $('#screen-game').classList.contains('hidden') ? 'screen-setup' : 'screen-game';
  showScreen('screen-setup');
  if (setLobbyView('player') === false) return;
  const pageBody = $('#player-page-body');
  I18N.bind(pageBody, 'common.loading');
  pageBody.setAttribute('aria-busy', 'true');
  // §5.2：票据绑定**发起时**的档案与代次。取数期间切档（含 A→B→A 绕一圈）都让这张票据作废
  const ticket = getRequestGuard().begin(state.profileId);
  const seq = ++playerCenterReadSeq, pageEpoch = state.pageEpoch;
  const pid = ticket.profileId; // 取数期间的档案：切了就整份作废（落笔前再判一次）
  const [stats, un, fin, trash, rec] = await Promise.all([
    pcFetch(pid ? `/api/profiles/${pid}/stats` : null),
    pcFetch(pid ? `/api/profiles/${pid}/games?status=unfinished&limit=5` : null),
    pcFetch(pid ? `/api/profiles/${pid}/games?status=finished&limit=5` : null),
    pcFetch('/api/profiles/trash'),
    pcFetch('/api/import/recoveries'),
  ]);
  // §5.2：等数据期间切了档（或绕回同一个档案）⇒ 旧票据不再是"当前页面"，不许把旧数据画上去
  if (!getRequestGuard().isCurrent(ticket) || seq !== playerCenterReadSeq || pageEpoch !== state.pageEpoch || $('#screen-setup').dataset.view !== 'player') return;
  const body = el('div', 'ng-player-grid');

  // 四组按 PC_GROUPS 的**固定顺序**先建骨架，再按 id 把内容填进各自的盒子；
  // 页面里的组顺序因此只由 PC_GROUPS 决定（守卫 test/player-center.test.js 钉它，打乱即判红）。
  const boxes = new Map();
  for (const g of PC_GROUPS) {
    const sec = el('section', 'pc-group');
    sec.dataset.wwGroup = g.id;
    const titleKey = { profile: 'm.pc.profile', games: 'm.pc.games', appearance: 'm.pc.appearance', data: 'm.pc.data' }[g.id];
    sec.appendChild(ln('h3', 'pc-group-head', titleKey));
    const box = el('div');
    sec.appendChild(box);
    body.appendChild(sec);
    boxes.set(g.id, box);
  }
  const usableCount = state.profiles.filter((p) => !p.archivedAt).length;
  fillPcProfile(boxes.get('profile'), usableCount);
  fillPcGames(boxes.get('games'), { stats, un, fin });
  fillPcAppearance(boxes.get('appearance'));
  fillPcData(boxes.get('data'), { trash, rec });
  I18N.clear(pageBody); pageBody.replaceChildren(body);
  pageBody.setAttribute('aria-busy', 'false');
}

/** 旧名别名：既有调用点与"返回档案列表"路径继续可用（少一次回归面） */
function openProfileManager() { openPlayerCenter(); }

/** ① 个人资料：头像、昵称、简介、当前档案（列表每一行 = 切档 + 该档案的数据操作） */
function fillPcProfile(box, usableCount) {
  const cur = state.profiles.find(p => p.id === state.profileId && !p.archivedAt);
  const me = el('div', 'ng-profile-identity'), av = el('span', 'pm-name-av'), who = el('span', 'home-who');
  me.appendChild(av); renderAvatarInto(av, cur);
  who.append(ln('b', null, 'profile.name', () => ({ name: I18N.profileName(cur) })),
    ln('div', 'hint', 'profile.text', () => ({ text: I18N.profileBio(cur) })));
  I18N.bind(who, 'profile.name', () => ({ name: I18N.profileName(cur) }), 'title');
  me.appendChild(who);
  const edit = lb('btn ghost small', cur ? 'profile.edit' : 'profile.create');
  edit.id = 'pc-edit-current'; edit.addEventListener('click', () => openProfileEdit(cur || null)); me.appendChild(edit); box.appendChild(me);
  const list = el('div', 'pm-list');
  const rows = [...state.profiles].sort((a, b) => (a.archivedAt ? 1 : 0) - (b.archivedAt ? 1 : 0) || String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')));
  const exportStatus = makeExportStatusLine();
  for (const p of rows) {
    const row = el('div', 'pm-row' + (p.archivedAt ? ' archived' : '') + (p.id === state.profileId ? ' current' : ''));
    row.dataset.profileId = p.id;
    const main = el('div', 'pm-main'), name = el('div', 'pm-name'), avBox = el('span', 'pm-name-av');
    name.append(avBox, ln('span', null, 'profile.name', () => ({ name: I18N.profileName(p)
      + (p.archivedAt ? I18N.t('profile.archived') : '') + (p.id === state.profileId ? I18N.t('profile.current') : '') })));
    I18N.bind(name, 'profile.name', () => ({ name: I18N.profileName(p) }), 'title'); renderAvatarInto(avBox, p);
    main.append(name, ln('div', 'hint', 'profile.text', () => ({ text: I18N.t('profile.created', { date: (p.createdAt || '').slice(0, 10) })
      + (p.archivedAt ? ' · ' + I18N.t('profile.archivedOn', { date: p.archivedAt.slice(0, 10) }) : '') })));
    row.appendChild(main);
    const ops = el('div', 'pm-ops');
    const op = (key, fn, cls = 'btn ghost small') => {
      const b = lb(cls, key); b.addEventListener('click', () => fn(p, b)); ops.appendChild(b); return b;
    };
    if (!p.archivedAt) op('profile.use', pp => {
      onSelectProfile(pp.id); if (state.profileId === pp.id) { renderProfileStrip(); openPlayerCenter(); }
    }, 'btn small');
    op('profile.edit', pp => openProfileEdit(pp));
    if (!p.archivedAt) {
      op('profile.stats', async (pp, button) => {
        const ctx = getProfileDataUI().capture(button); button.disabled = true;
        try {
          const stats = await api('GET', `/api/profiles/${pp.id}/stats`);
          if (ctx.active()) I18N.bind(button, 'profile.text', () => ({ text: statsLine(stats) }), 'title');
        } catch (e) {
          if (ctx.active()) { I18N.bind(button, 'profile.text', () => ({ text: I18N.errorMessage(e, e.status) }), 'title'); button.disabled = false; }
        }
      });
      op('profile.archive', (pp, b) => archiveProfile(pp, usableCount, b));
    } else {
      op('profile.restore', (pp, b) => getProfileDataUI().mutate(pp, 'restore', b, openProfileManager));
      op('profile.delete', (pp, b) => getProfileDataUI().mutate(pp, 'delete', b, openProfileManager), 'btn small danger');
    }
    op('profile.export', pp => exportProfile(`/api/profiles/${pp.id}/export`, exportStatus));
    row.appendChild(ops); list.appendChild(row);
  }
  const manage = el('details', 'ng-profile-manage');
  manage.append(ln('summary', null, 'profile.manageSummary'), exportStatus, list); box.appendChild(manage);
  const btnrow = el('div', 'btnrow'), mk = lb('btn', 'profile.new');
  mk.addEventListener('click', () => openProfileEdit(null)); btnrow.appendChild(mk); manage.appendChild(btnrow);
}

/**
 * 归档一个档案：列表行与④组「归档当前档案」共用。
 * §5.2 两条阻止（顺序与文案由 web/shared/switch-guard.js 决定，可单测）：
 *   ① 该档案还有**未结束的对局** ⇒ 不可归档/删除，返回明确原因，**不得悄悄终止对局**；
 *   ② 最后一个可用档案 ⇒ 挡住（否则设备上会没有档案可用）。
 * 未结束对局数走服务端真实计数（`/games?status=unfinished`），不是猜的。
 */
async function archiveProfile(pp, usableCount, button) {
  return getProfileDataUI().mutate(pp, 'archive', button, openProfileManager);
}

/**
 * 统计概览的一行文案：**唯一真值在 web/shared/stats-bucket.js**（手机端引用同一份）。
 * §5.3 的两条硬口径都收在那里：胜率分母 = 有效胜负局（wins+losses），分母为零显示「暂无」；
 * 平局与"阵营不可判定"单列，绝不混进胜负（旧公式把平局算成好人胜 ⇒ 胜1 负-1）。
 */
function statsLine(s) {
  return window.WWStatsBucket.formatAggregate(s);
}

function pcWinnerText(w) {
  return I18N.t(window.WWStatsBucket.resultKey(w));
}

/**
 * ② 对局与战绩：统计概览 + 进行中 + 最近完成。
 * 数据由 openPlayerCenter 先取好（真实接口 /stats、/games?status=…），这里只负责画 —— 三段各自
 * 失败只影响自己那一段（一段的失败文案不会把整组变空白）。
 */
function fillPcGames(box, res) {
  if (!state.profileId) { box.appendChild(ln('p', 'hint', 'profile.noneSelected')); return; }
  const R = res || {};
  const fail = (label, r) => ln('p', 'hint', 'profile.readFailed', () => ({ label: I18N.t(label), error: I18N.displayText(r?.err?.message, 'common.unknownError') }));
  if (R.stats && R.stats.ok) {
    const stats = window.WWPresentation.stats(R.stats.data);
    I18N.bind(stats, 'profile.text', () => ({ text: statsLine(R.stats.data) }), 'title');
    box.appendChild(stats);
  } else box.appendChild(fail('profile.stats', R.stats));

  const unBox = el('div');
  unBox.appendChild(ln('h4', 'pc-sub', 'profile.unfinished'));
  if (R.un && R.un.ok) {
    const rows = (R.un.data && R.un.data.rows) || [];
    if (!rows.length) unBox.appendChild(ln('p', 'hint', 'profile.noUnfinished'));
    for (const g of rows) unBox.appendChild(pcGameRow(g, true));
  } else {
    unBox.appendChild(fail('profile.unfinished', R.un));
  }
  box.appendChild(unBox);

  const finBox = el('div');
  finBox.appendChild(ln('h4', 'pc-sub', 'profile.finished'));
  if (R.fin && R.fin.ok) {
    const d = R.fin.data || {};
    const rows = d.rows || [];
    if (!rows.length) finBox.appendChild(ln('p', 'hint', 'profile.noFinished'));
    for (const g of rows) finBox.appendChild(pcGameRow(g, false));
    if (d.total > rows.length) finBox.appendChild(ln('p', 'hint', 'profile.recentCount', { total: d.total, shown: rows.length }));
  } else {
    finBox.appendChild(fail('profile.finished', R.fin));
  }
  box.appendChild(finBox);
}

/** 对局行：进行中给「继续对局」，已结束给「历史」（只读事件流） */
function pcGameRow(g, resumable) {
  const row = el('div', 'pc-row' + (resumable ? ' current' : ''));
  const main = el('div', 'pc-main');
  main.appendChild(ln('div', 'pc-name', 'profile.text', () => ({ text: `${g.mock ? '🧪' : '💳'} ${resumable ? g.id : pcWinnerText(g)}` })));
  main.appendChild(ln('div', 'hint', 'profile.text', () => {
    const parts = [I18N.t('profile.day', { day: g.day || 0 })];
    if (g.phase) parts.push(I18N.lookup('phase.' + g.phase, I18N.getLocale()) || I18N.displayText(g.phase));
    if (resumable) parts.push(I18N.t('profile.unfinished'));
    else if (g.savedAt || g.date) parts.push(new Date(g.savedAt || g.date).toLocaleString(I18N.getLocale()));
    return { text: parts.join(' · ') };
  }));
  row.appendChild(main);
  const ops = el('div', 'pm-ops');
  const btn = lb('btn ghost small', resumable && window.SessionModel.canStart(g) ? 'setup.continueCreated' : resumable ? 'profile.continue' : 'profile.history');
  // 稳定定位点（与手机端 m-pc-resume-/m-pc-history- 对齐）：验收与自动化不靠中文文案找按钮
  btn.id = (resumable ? 'pc-resume-' : 'pc-history-') + g.id;
  btn.addEventListener('click', () => { if (resumable) pcResumeFromRow(g, btn); else openPcHistory(g.id); });
  ops.appendChild(btn);
  row.appendChild(ops);
  return row;
}

/** 从玩家中心的一行恢复对局：取令牌后走与首页「继续对局」**同一个** resumeGame() */
async function pcResumeFromRow(g, btn) {
  if (btn) btn.disabled = true;
  try {
    const wizard = setupWiz;
    const recovered = wizard?.submissionPhase === 'unknown' && wizard.profileId === g.ownerProfileId
      && wizard.lastResult?.existing?.rows?.some(row => row.id === g.id) && confirm(I18N.t('setup.recoveredConfirm'));
    const t = await api('GET', `/api/games/${g.id}/tokens`);
    state.resume = { ...window.SessionModel.withView({ gameId: g.id, playerToken: t.player, godToken: t.god, mock: !!g.mock }, g), needsStart: window.SessionModel.canStart(g), recoveryWizard: recovered ? wizard : null };
    closeModal();
    await resumeGame();
  } catch (e) {
    if (btn) btn.disabled = false;
    alert(I18N.t('matches.resumeFailed', { error: I18N.displayText(e.message) }));
  }
}

/** 已结束对局的只读历史（M2-b 接口）：正文一律 textContent —— 事件文案是引擎/模型产出 */
async function openPcHistory(gameId) {
  const pid = state.profileId;
  if (!pid) return;
  let active = true, historyReader;
  const wrap = el('div');
  const head = el('div', 'mhead');
  head.appendChild(ln('h2', null, 'history.heading'));
  const dismiss = () => {
    if (state.reviewDisplayDirty?.() && !confirm(I18N.t('review.displayLeave'))) return;
    closeModal();
    if (!['history', 'player'].includes($('#screen-setup').dataset.view)) openProfileManager();
  };
  const close = lb('btn ghost small', 'common.close', 'close');
  close.addEventListener('click', dismiss);
  head.appendChild(close);
  const body = el('div', 'mbody pc-history-body');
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
  listBox.id = 'pc-history-list'; // R04：给验收一个稳定定位点（按 id 找，不靠文案）
  I18N.bind(listBox, 'common.loading');
  // R04：分页入口单独一个盒子（按钮 + 进度/失败说明）—— 与列表内容分开，失败时列表内容不动
  const moreBox = el('div');
  moreBox.id = 'pc-history-more-box';
  body.append(listBox, moreBox);
  const foot = el('div', 'btnrow pc-history-actions'), done = lb('btn ghost', 'common.close');
  done.addEventListener('click', dismiss); foot.appendChild(done);
  wrap.append(head, body, foot);
  const modal = openModal(wrap, { onDismiss: dismiss, onTeardown: () => { active = false; historyReader?.dispose(); } });
  modal.classList.add('public-history-modal');
  const env = { state, getRequestGuard, I18N, el, ln, lb, api, confirm, rowClass: 'pc-row ', onUsage: showUsage };
  historyReader = await window.WWPublicHistoryUI.reader({ pid, gameId, controlsBox, listBox, moreBox, moreId: 'pc-history-more',
    isAlive: () => active && listBox.isConnected, openEditor: options => openHistoryTranslation(options, modal) },
  { ...env, pager: options => historyPager(options, env) });
  if (!active) historyReader.dispose();
}

/** Change the current modal view, not the archive underneath it. No duplicated paging or refetch on return. */
function historyEditorHost(modal) {
  const parent = [...modal.children].map(node => ({ node, hidden: node.hidden, inert: node.inert, scrollTop: node.scrollTop }));
  const prior = { dismiss: state.modalDismiss, teardown: state.modalTeardown, dirty: state.noteDirty,
    labelledBy: modal.getAttribute('aria-labelledby'), focus: document.activeElement };
  let child = null, alive = true;
  const current = () => alive && modal.isConnected && state.modalTeardown === teardown;
  const teardown = () => { if (!alive) return; alive = false; child?.onTeardown?.(); prior.teardown?.(); };
  const closeModalTop = (force = false) => {
    if (!current() || !child || force !== true && child.vetoClose?.()) return;
    child.onTeardown?.(); alive = false;
    for (const node of [...modal.children]) if (!parent.some(item => item.node === node)) { I18N.clear(node); node.remove(); }
    for (const item of parent) { item.node.hidden = item.hidden; item.node.inert = item.inert; item.node.scrollTop = item.scrollTop; }
    modal.classList.remove('history-editing');
    modal.setAttribute('aria-labelledby', prior.labelledBy);
    state.modalDismiss = prior.dismiss; state.modalTeardown = prior.teardown; state.noteDirty = prior.dirty;
    if (prior.focus?.isConnected) prior.focus.focus({ preventScroll: true });
  };
  const openModal = (inner, options = {}) => {
    child = options;
    for (const item of parent) { item.node.hidden = true; item.node.inert = true; }
    while (inner.firstChild) modal.appendChild(inner.firstChild);
    const title = modal.querySelector('.note-translation-head h2, .note-conflict-title');
    title.id = 'history-editor-title'; modal.setAttribute('aria-labelledby', title.id);
    modal.classList.add('history-editing');
    state.modalDismiss = closeModalTop; state.modalTeardown = teardown;
    state.noteDirty = options.isDirty;
    window.WWIcons.mount(modal);
    modal.querySelector('.note-translation-head button, .note-conflict-actions button')?.focus({ preventScroll: true });
  };
  return { openModal, closeModalTop };
}

async function openHistoryTranslation(options, modal) {
  if (state.profileId !== options.pid || !options.isAlive() || !modal?.isConnected || modal.classList.contains('history-editing')) return;
  const host = historyEditorHost(modal);
  return window.WWPublicHistoryUI.openEditor(options, { state, getRequestGuard, I18N, el, elText, ln, lb, api, ...host,
    sessionStorage, document, confirm, WWIcons: window.WWIcons, DraftStore: window.WWDraftStore });
}

/** ③ 外观与操作：字号 / 阅读布局 / 减少动态效果 —— 与开局设置页 #pref-* 同一份偏好实现 */
function fillPcAppearance(box) {
  const cur = currentProfilePrefs();
  const mkSel = (id, options, value) => {
    const sel = el('select'); sel.id = id;
    for (const [val, key] of options) { const option = ln('option', null, key); option.value = val; sel.appendChild(option); }
    sel.value = value; sel.addEventListener('change', onPcPrefControlChange); return sel;
  };
  const curFont = Number(cur.fontScale) > 1 ? 'lg' : Number(cur.fontScale) > 0 && Number(cur.fontScale) < 1 ? 'sm' : 'std';
  const rowF = el('label', 'pc-field');
  rowF.append(ln('span', null, 'settings.fontScale'), mkSel('pc-pref-font', [['sm', 'settings.small'], ['std', 'settings.standard'], ['lg', 'settings.large']], curFont));
  const rowL = el('label', 'pc-field');
  rowL.append(ln('span', null, 'settings.layout'), mkSel('pc-pref-layout', [['reading', 'settings.reading'], ['compact', 'settings.compact']], cur.layout === 'compact' ? 'compact' : 'reading'));
  const rowM = el('label', 'pc-field'), mchk = el('input');
  mchk.type = 'checkbox'; mchk.id = 'pc-pref-motion'; mchk.checked = !!cur.reducedMotion; mchk.addEventListener('change', onPcPrefControlChange);
  rowM.append(ln('span', null, 'settings.reduceMotion'), mchk);
  box.append(rowF, rowL, rowM, ln('p', 'hint', 'settings.prefStatus'));
  getAudioUI().mount(box);
}

/** ④ 数据管理：导出、导入、归档、回收站和待清理恢复记录（数据由 openPlayerCenter 先取好） */
function fillPcData(box, res) {
  const cur = state.profiles.find(p => p.id === state.profileId && !p.archivedAt), R = res || {};
  const row = el('div', 'btnrow'), exp = lb('btn ghost', 'profile.exportCurrent');
  exp.id = 'pc-export'; exp.disabled = !cur;
  I18N.bind(exp, cur ? 'profile.exportHint' : 'profile.pickFirst', () => ({ name: I18N.profileName(cur) }), 'title');
  const pcExportStatus = makeExportStatusLine(); pcExportStatus.id = 'pc-export-status';
  exp.addEventListener('click', () => { if (cur) exportProfile(`/api/profiles/${cur.id}/export`, pcExportStatus); });
  const imp = lb('btn ghost', 'profile.importPackage', 'import'); imp.addEventListener('click', openProfileImport);
  const trashBtn = lb('btn ghost', R.trash?.ok ? 'trash.count' : 'trash.readFailedLabel', 'trash',
    { n: (R.trash?.data?.items || []).length });
  trashBtn.id = 'pm-trash-entry'; trashBtn.addEventListener('click', openProfileTrash);
  if (!R.trash?.ok) I18N.bind(trashBtn, 'profile.text', () => ({ text: I18N.errorMessage(R.trash?.err, R.trash?.err?.status) }), 'title');
  const arch = lb('btn ghost', 'profile.archiveCurrent'); arch.id = 'pc-archive'; arch.disabled = !cur;
  I18N.bind(arch, cur ? 'profile.archiveConfirm' : 'profile.pickFirst', () => ({ name: I18N.profileName(cur) }), 'title');
  arch.addEventListener('click', () => { if (cur) archiveProfile(cur, state.profiles.filter(p => !p.archivedAt).length, arch); });
  row.append(exp, imp, trashBtn, arch);
  box.append(row, pcExportStatus, ln('p', 'hint', 'profile.recoveryHint'), getProfileDataUI().recoveryBlock(R.rec),
    ln('p', 'hint', 'profile.deviceHint'));
}


/** 表单内联错误行（沿用档案表单原有配色，不再多写一处色值） */
function formErrorLine() {
  const p = el('p', 'hint');
  p.style.color = '#ff8080';
  return p;
}

/**
 * 档案编辑（PATCH/POST）+ 头像（§4.1）。
 *
 * 头像的两条状态轴分开管，互不覆盖：
 *   · `avatarId` —— 内置徽记，同时也是**删掉自定义图之后的回退**（服务端从不动它）；
 *   · `customUrl` / `pendingBlob` —— 自定义图：已保存的用服务端给的 `avatarUrl`，
 *     刚裁好还没保存的用 `pendingBlob`（内存里的 PNG Blob，不上传也画得出来）。
 * 「改成什么样」全部攒到「保存」才落盘；只有「删除自定义头像」是立即生效的显式动作
 * （§4.1 第 6 条要求的两个明确动作，语义不同所以是两个按钮：「改用内置头像」= 保存时生效，
 * 「删除自定义头像」= 现在就把已上传的文件删掉）。
 * `draft` 用于"选图 → 裁切页 → 返回"时把昵称/简介/已选内置头像原样带回，玩家不会白填一遍。
 */
function openProfileEdit(existing, draft) {
  const Badge = window.WWAvatarBadge;
  const Img = window.WWAvatarImage;
  const d = draft || {};
  const local = (tag, cls, key, params) => { const node = el(tag, cls); I18N.bind(node, key, params); return node; };
  const textDraft = I18N.createLocalizedProfileTextDraft(existing, d);
  const wrap = el('div');
  const head = el('div', 'mhead');
  head.appendChild(local('h2', null, existing ? 'profile.editTitle' : 'profile.createTitle'));
  const close = el('button', 'btn ghost small', '✕');
  I18N.bind(close, 'common.close', null, 'aria-label');
  close.addEventListener('click', () => { closeModal(); openProfileManager(); });
  head.appendChild(close);
  const body = el('div', 'mbody');
  const err = formErrorLine();

  // revision 自己拿在手上：删除自定义头像会立即推进它，若继续用外面临时快照里的旧值，
  // 接着点「保存」必然 409（一次"刚被别处修改过"的假警报）。
  let rev = existing ? existing.revision : null;
  let savedProfile = existing || null;
  let editorActive = true, pickSeq = 0;
  let avatarId = d.avatarId !== undefined ? d.avatarId : (existing ? existing.avatarId : Badge.DEFAULT_AVATAR_ID);
  let customUrl = d.customUrl !== undefined ? d.customUrl : (existing ? (existing.avatarUrl || null) : null);
  let pendingBlob = d.pendingBlob || null;
  let removeCustom = !!d.removeCustom;

  const nameL = el('label');
  const nameLabel = local('span', null, 'profile.nickname');
  nameL.appendChild(nameLabel);
  const nameI = el('input');
    // R06：原生 maxlength 按 **UTF-16 码元**计数，直接写 20 会让 10 个 🐺 就被截断（与「20 码点」矛盾）。
    // 原生上限放到 2×（每个码点最多 2 个码元，永不误伤合法值），真正的上限由共享模型按码点钳制。
    const nameMax = window.WWProfileState.NICKNAME_MAX;
    nameI.maxLength = nameMax * 2;
    nameI.addEventListener('input', () => { const c = window.WWProfileState.clampProfileText(nameI.value, nameMax); if (c !== nameI.value) nameI.value = c; textDraft.set('nickname', c); syncTextView(); });
    nameI.id = 'profile-form-nick';
  nameI.value = textDraft.view('nickname').value;
  nameL.appendChild(nameI);
  body.appendChild(nameL);

  const bioL = el('label');
  const bioLabel = local('span', null, 'profile.bio');
  bioL.appendChild(bioLabel);
  const bioI = el('textarea');
    // R06：简介同理（100 码点，原生上限 2×）
    const bioMax = window.WWProfileState.BIO_MAX;
    bioI.maxLength = bioMax * 2;
    bioI.addEventListener('input', () => { const c = window.WWProfileState.clampProfileText(bioI.value, bioMax); if (c !== bioI.value) bioI.value = c; textDraft.set('bio', c); syncTextView(); });
    bioI.rows = 2; bioI.id = 'profile-form-bio';
  bioI.value = textDraft.view('bio').value;
  bioL.appendChild(bioI);
  body.appendChild(bioL);
  const originalHint = local('p', 'hint', 'profile.originalHint');
  const editOriginal = local('button', 'btn ghost', 'profile.editOriginal');
  editOriginal.id = 'profile-edit-original';
  const editEnglish = local('button', 'btn ghost', 'profile.editEnglish');
  editEnglish.id = 'profile-edit-english';
  const staleHint = local('p', 'hint', 'profile.bioStale');
  staleHint.id = 'profile-bio-stale';
  const confirmBio = local('button', 'btn ghost', 'profile.confirmEnglishBio');
  confirmBio.id = 'profile-confirm-english-bio';
  body.append(originalHint, editOriginal, editEnglish, staleHint, confirmBio);
  function syncTextView() {
    const english = I18N.getLang() === 'en';
    nameI.value = textDraft.view('nickname').value;
    bioI.value = textDraft.view('bio').value;
    I18N.bind(nameLabel, english ? 'profile.englishName' : 'profile.nickname');
    I18N.bind(bioLabel, english ? 'profile.englishBio' : 'profile.bio');
    nameI.placeholder = english ? I18N.t('profile.englishNamePlaceholder') : '';
    bioI.placeholder = english ? I18N.t('profile.englishBioPlaceholder') : '';
    editOriginal.hidden = !english; editEnglish.hidden = english;
    staleHint.hidden = confirmBio.hidden = !english || !textDraft.bioStale();
  }
  editOriginal.addEventListener('click', () => { I18N.setLang('zh-CN'); window.WWIcons.mount(document); nameI.focus(); });
  editEnglish.addEventListener('click', () => { I18N.setLang('en-US'); window.WWIcons.mount(document); nameI.focus(); });
  confirmBio.addEventListener('click', () => { textDraft.confirmBio(); syncTextView(); });

  // ---------------- 头像（§4.1 第 1/5/6 条）----------------
  body.appendChild(local('div', 'hint', 'avatar.hint'));

  const curBox = el('div', 'av-current');
  const curAv = el('span', 'av-current-av');
  curAv.id = 'av-current-preview';
  const curTxt = elText('span', 'hint', '');
  curTxt.id = 'av-current-note';
  curBox.append(curAv, curTxt);
  body.appendChild(curBox);

  const avRow = el('div', 'av-row');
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
  const pick = local('button', 'btn', 'avatar.pick');
  pick.id = 'av-pick'; pick.type = 'button';
  const useBuiltin = local('button', 'btn ghost', 'avatar.useBuiltin');
  useBuiltin.id = 'av-use-builtin'; useBuiltin.type = 'button';
  const delCustom = local('button', 'btn ghost small danger', 'avatar.delete');
  delCustom.id = 'av-delete-custom'; delCustom.type = 'button';
  const fileI = document.createElement('input');
  fileI.type = 'file';
  fileI.id = 'av-file';
  fileI.hidden = true;
  fileI.accept = Img.ACCEPT_ATTR;
  customRow.append(pick, useBuiltin, delCustom);
  body.append(avHint, customRow, fileI);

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
    // 与首页/玩家中心同一条渲染路径：这里看到的就是保存后看到的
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
      draft: snap(),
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
      await loadProfiles(); // 首页/顶栏/玩家中心立即跟上（§4.1 第 5 条）
      syncAvatarUi();
    } catch (e) {
      I18N.bind(err, 'avatar.deleteFailed', () => ({ error: I18N.displayText(e.message, 'common.unknownError') }));
    } finally {
      delCustom.disabled = false;
    }
  });

  const go = local('button', 'btn primary', existing ? 'profile.save' : 'profile.create');
  go.id = 'profile-save';
  // §5.2：**保存/创建成功之后，这份表单就不再是"未保存的内容"** —— 必须立刻把 dirty 摘掉。
  // 为什么非摘不可（ui-check 实测抓到的真缺陷）：新建档案成功后下面会紧接着 `onSelectProfile(新档案)`
  // 去"选用"它，而此刻表单仍开着、`nameI.value`（新昵称）≠ `existing.nickname`（空）⇒ dirty 仍为 true
  // ⇒ 切档守卫弹出原生 confirm ⇒ **整个页面被对话框挡住**（CDP 求值直接超时）。
  const markSaved = () => { if (editorActive) state.profileFormDirty = null; };
  go.addEventListener('click', async () => {
    if (go.disabled || !editorActive) return;
    const sourceText = textDraft.payload();
    const nick = sourceText.nickname.trim();
    if (!nick) { I18N.bind(err, 'profile.nameRequired'); return; }
    if (textDraft.invalidEnglish()) { I18N.bind(err, 'profile.englishInvalid'); return; }
    if (I18N.getLang() === 'en' && ['nickname', 'bio'].some(k => /\p{Script=Han}/u.test(sourceText[k]) && sourceText[k] !== (existing?.[k] || ''))) {
      I18N.bind(err, 'profile.editNeedsChinese'); return;
    }
    I18N.clear(err);
    go.disabled = true;
    body.inert = true;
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
      // §4.1 第 7 条：头像只在玩家真的动了它时才发请求。上传用**新** revision，
      // 失败则整个档案回滚到原头像（先保存资料再传图，任何一步失败都不会留下"图没了"的中间态）。
      if (pendingBlob) {
        const resp = await avatarRequest(() => Img.putAvatar(rawFetch, { profileId: prof.id, revision: rev, body: pendingBlob }));
        const merged = Img.mergeAvatarResult(state.profiles, resp);
        if (merged && Number.isInteger(merged.revision)) rev = merged.revision;
      } else if (removeCustom && customUrl) {
        const resp = await avatarRequest(() => Img.deleteAvatar(rawFetch, { profileId: prof.id, revision: rev }));
        const merged = Img.mergeAvatarResult(state.profiles, resp);
        if (merged && Number.isInteger(merged.revision)) rev = merged.revision;
      }
      markSaved(); // 资料与头像都已落库 ⇒ 表单不再是"未保存的内容"（再切档不该弹确认框）
      await loadProfiles();
      if (editorActive) {
        if (isNew || !existing) await onSelectProfile(prof.id);
        closeModal();
        openProfileManager();
      }
    } catch (e) {
      if (e && (e.status === 409 || /已被其他窗口|revision/i.test(e.message || ''))) I18N.bind(err, 'profile.changed');
      else I18N.bind(err, 'profile.text', () => ({ text: I18N.displayText(e.message, 'common.unknownError') }));
      go.disabled = false;
      body.inert = false;
    }
  });
  body.append(go, err);
  wrap.append(head, body);
  const languageChanged = () => { syncTextView(); syncAvatarUi(); };
  const preferencesSaved = event => { if (editorActive) rev = window.WWProfileState.advanceEditorRevision(savedProfile, event.detail.profile, rev); };
  openModal(wrap, { onTeardown: () => { editorActive = false; ++pickSeq; ++paintSeq; document.removeEventListener('ww:languagechange', languageChanged); document.removeEventListener('ww:profilepreferencesaved', preferencesSaved); } });
  document.addEventListener('ww:languagechange', languageChanged);
  document.addEventListener('ww:profilepreferencesaved', preferencesSaved);
  syncTextView();
  syncAvatarUi();
  // §5.2 登记给切档守卫：资料表单被改过（昵称/简介/选了新头像/改用内置图）⇒ 切档先确认。
  // 必须在 openModal **之后**登记 —— openModal 开头会清掉上一个弹层的 dirty 引用；
  // 关闭与保存成功都走 closeModal()，那里会一并清空。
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
 * 为什么是独立一页而不是编辑器里的一块：openModal 全页只允许一个模态（它先清空 #modal-root），
 * 所以裁切页顶替编辑页，取消/返回时用 draft 把编辑页原样重开。
 * 为什么预览全是 <canvas>：CSP 是 `img-src 'self'`（src/static.js），`data:`/`blob:` 图片 URL
 * 会被浏览器直接拦掉 —— 解码走 createImageBitmap（不经过 URL），预览全部画在画布上。
 * 编码复用这张 512×512 展示画布，所以"编码出来的字节"就是"玩家在预览里看到的像素"。
 */
function openAvatarCrop(cfg) {
  const Img = window.WWAvatarImage;
  const S = Img.OUTPUT_SIZE;
  const P = 96; // 预览画布内部分辨率（CSS 展示 64px）
  const source = cfg.source;
  let view = Img.initialView(source.width, source.height, S);
  let released = false;
  let drag = null;

  const local = (tag, cls, key, vars) => I18N.bind(el(tag, cls), key, vars);
  const release = () => {
    if (released) return;
    released = true;
    Img.releaseBitmap(source.bitmap);
  };
  const leave = (fn) => { if (released) return; release(); fn(); };

  const wrap = el('div');
  const head = el('div', 'mhead');
  head.appendChild(local('h2', null, 'avatar.cropTitle'));
  const back = el('button', 'btn ghost small', '✕');
  back.id = 'av-crop-cancel';
  I18N.bind(back, 'common.close', null, 'aria-label');
  back.addEventListener('click', () => leave(cfg.onCancel));
  head.appendChild(back);
  const body = el('div', 'mbody');
  body.appendChild(local('p', 'hint', 'avatar.cropHint', { size: S }));

  const stage = el('canvas', 'av-crop-stage');
  stage.id = 'av-crop-stage';
  stage.width = S; stage.height = S;
  I18N.bind(stage, 'avatar.cropAria', null, 'aria-label');
  body.appendChild(stage);

  const mkPreview = (id, label, round) => {
    const box = el('div', 'av-crop-preview' + (round ? ' round' : ''));
    const c = el('canvas');
    c.id = id; c.width = P; c.height = P;
    box.append(c, local('span', null, label));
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
  const ops = el('div', 'avatar-crop-actions');
  const ok = local('button', 'btn primary', 'avatar.confirmCrop');
  ok.id = 'av-crop-confirm';
  const cancel = local('button', 'btn ghost', 'profile.back');
  cancel.id = 'av-crop-back';
  cancel.addEventListener('click', () => leave(cfg.onCancel));
  const useBuiltin = local('button', 'btn ghost', 'avatar.builtin');
  useBuiltin.id = 'av-crop-builtin';
  useBuiltin.addEventListener('click', () => leave(cfg.onUseBuiltin));
  ops.append(ok, cancel, useBuiltin);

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
  const step = (e, k) => {
    view = Img.dragView(source.width, source.height, S, view, (e.clientX - drag.x) * k, (e.clientY - drag.y) * k);
    drag = { x: e.clientX, y: e.clientY };
    paint();
  };
  stage.addEventListener('pointerdown', (e) => {
    if (typeof e.button === 'number' && e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY };
    try { stage.setPointerCapture(e.pointerId); } catch (_) { /* 不支持捕获时退化为"指针在区域内才能拖" */ }
    if (typeof e.preventDefault === 'function') e.preventDefault();
  });
  stage.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const r = stage.getBoundingClientRect();
    step(e, r.width > 0 ? S / r.width : 1);
  });
  const endDrag = () => { drag = null; };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  stage.addEventListener('lostpointercapture', endDrag);
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    view = Img.zoomView(source.width, source.height, S, view, view.zoom + (e.deltaY < 0 ? Img.ZOOM_STEP : -Img.ZOOM_STEP));
    paint();
  }, { passive: false });
  zOut.addEventListener('click', () => { view = Img.zoomView(source.width, source.height, S, view, view.zoom - Img.ZOOM_STEP); paint(); });
  zIn.addEventListener('click', () => { view = Img.zoomView(source.width, source.height, S, view, view.zoom + Img.ZOOM_STEP); paint(); });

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

  wrap.append(head, body, ops);
  paint();
  // 点遮罩 / Esc 也要释放位图：onDismiss 与 ✕ 走同一条出口
  openModal(wrap, { onDismiss: () => leave(cfg.onCancel), onTeardown: release });
}

/** Electron 桌面壳走原生保存对话框；普通浏览器仍走同源下载。 */
function exportProfile(url, statusEl) {
  const match = /^\/api\/profiles\/([A-Za-z0-9_-]{1,64})\/export$/.exec(String(url || ''));
  if (!match) {
    const outcome = window.WWTransferStatus.failedResult(new Error('导出地址不合法（只允许本机档案导出端点）'));
    const msg = window.WWTransferStatus.formatOutcome(outcome);
    if (statusEl) { statusEl.textContent = msg; statusEl.dataset.exportStatus = outcome.status; }
    alert(msg);
    return outcome;
  }
  if (window.wwExport && typeof window.wwExport.exportProfile === 'function') {
    return desktopExportProfile(match[1], statusEl);
  }
  return browserExportProfile(url, statusEl);
}

async function desktopExportProfile(profileId, statusEl) {
  const S = window.WWTransferStatus;
  if (statusEl) { statusEl.textContent = '请选择保存位置…'; statusEl.dataset.exportStatus = 'pending'; }
  let outcome;
  try { outcome = S.normalizeResult(await window.wwExport.exportProfile(profileId)); }
  catch (e) { outcome = S.failedResult(e); }
  const msg = S.formatOutcome(outcome);
  if (statusEl) { statusEl.textContent = msg; statusEl.dataset.exportStatus = outcome.status; }
  if (outcome.status === 'failed') alert(msg);
  return outcome;
}

/** 导入档案包（PROF-04）：文件 → 预览（不写盘）→ 确认 → 落地为新档案（ID 重映射，绝不覆盖现有局） */
/**
 * 浏览器导出臂（M2-e）：同源下载 + 三态归一化。
 *
 * 为什么不能只说"导出成功"：计划书 `docs/next-stage-implementation-plan.md:237` 明写
 * 「浏览器：同源下载，UI **只提示"已发起下载"**，**未经确认不宣称保存成功**」。
 * 浏览器拿不到落盘证据（不知道用户是否保存、存到哪、有没有中途取消），所以这里只回
 * `{ status: 'started' }`，文案由 web/shared/export-status.js 统一给。
 * 服务端 `/api/profiles/<id>/export` 自带 `Content-Disposition: attachment`（src/api.js:2764），
 * 因此用同源 <a download> 触发即可，不需要把包体读进 JS 内存。
 */
function browserExportProfile(url, statusEl) {
  const S = window.WWTransferStatus;
  let outcome;
  try {
    const a = document.createElement('a');
    const u = String(url || '');
    // 只放行本站的档案导出端点（前缀白名单）——调用方给的是字符串，必须在这里把关
    if (!/^\/api\/profiles\/[^/]+\/export$/.test(u)) {
      throw new Error('导出地址不合法（只允许 /api/profiles/<id>/export）');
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
  if (statusEl) { statusEl.textContent = msg; statusEl.dataset.exportStatus = outcome.status; }
  if (outcome.status === 'failed') alert(msg);
  return outcome;
}

/** 档案管理里那行"已发起下载/失败"提示（role=status，便于 UI 检查读到）。 */
function makeExportStatusLine() {
  const p = el('p', 'hint', '');
  p.id = 'pm-export-status';
  p.setAttribute('role', 'status');
  return p;
}

function openProfileImport() { return getProfileDataUI().importProfile(arguments[0]); }

// ---------------- 回收区（FIX-04）：删除后的恢复入口 ----------------
// 背景：删除是「归档代替删除」——目录搬进回收区、数据不丢，但此前**没有任何恢复入口**，
// 删掉就找不回来。服务端补齐了 GET /api/profiles/trash 与 POST /api/profiles/trash/<id>/restore，
// 这里是最小可用入口（桌面端 / 手机端各一份同源实现，字段与文案保持一致）。
function renderProfileTrash(listEl, msgEl) { return getProfileDataUI().renderTrash(listEl, msgEl); }

/** 回收区面板：列出被删除（进回收区）的档案，每项带「恢复」 */
function openProfileTrash() {
  const wrap = el('div');
  const head = el('div', 'mhead'); head.appendChild(ln('h2', null, 'trash.title'));
  const close = lb('btn ghost small', 'common.close', 'close');
  close.addEventListener('click', () => { closeModal(); openProfileManager(); });
  head.appendChild(close);
  const body = el('div', 'mbody');
  body.appendChild(ln('p', 'hint', 'trash.hint'));
  const msg = el('p', 'hint');
  msg.id = 'pm-trash-msg';
  msg.setAttribute('role', 'status');
  body.appendChild(msg);
  const list = el('div', 'pm-list');
  list.id = 'pm-trash-list';
  list.dataset.state = 'loading';
  body.appendChild(list);
  const backRow = el('div', 'btnrow');
  const back = lb('btn ghost', 'trash.back');
  back.addEventListener('click', () => { closeModal(); openProfileManager(); });
  backRow.appendChild(back);
  body.appendChild(backRow);
  wrap.append(head, body);
  openModal(wrap);
  renderProfileTrash(list, msg);
}

// ---------------- 游戏页 ----------------
function enterGameScreen() {
  getGameViewSync().invalidate();
  state.nightBroadcastEpoch = (state.nightBroadcastEpoch || 0) + 1; state.nightQueue = []; state.nightPlaying = false;
  $('#action-controls').dataset.task = '';
  $('#screen-setup').classList.add('hidden');
  $('#screen-game').classList.remove('hidden');
  state.playerAfter = 0;
  state.godAfter = 0;
  state.playerView = null; state.godView = null; // 清掉上一局的缓存帧，避免切换对局后渲染残留
  state.roleShown = false; state.roleRevealed = false;
  state.displayedEvents = new Map();
  state.timelineReader?.dispose(); state.timelineReader = null;
  state.timelineViewport?.dispose(); state.timelineViewport = null;
  state.godDebug = null; state.godLogRows = [];
  state.gameLanguageRefreshPending = false;
  roleRevealController?.cancel();
  state.anno = { rev: 0, seats: {}, noteDisplays: {}, loaded: false, available: false, gameId: state.game.gameId };
  state.notesCollapsed = true;
  state.notesChoice = false;
  state.annoUndo = null;
  try { state.tags = window.WWGameDraft.readTags(localStorage, 'ww_tags_', state.game.gameId); } catch (_) { state.tags = {}; }
  $('#stream').innerHTML = '';
  // FIN-10：座位结构作废（换局/人数可能变化），首次渲染全量重建，之后逐座位补丁
  state.seatNodes = new Map();
  state.seatListNodes = new Map();
  state.seatStructKey = '';
  state.newMsgCount = 0;
  state.lastErrSig = null;
  hideNewMsgPill();
  bindGameChrome();
  applySeatView();
  applyNotesMode();
  renderTopbarIdentity();
  loadGameMeta(); // 结算层要如实标注试玩/真实（视图负载里没有 mock 字段）
  initAnnotations(); // NOTE-03/05：拉取本局标注 + 旧 ww_tags_ 一次性迁移
  startPolling();
}

/**
 * 顶栏与布局的交互只绑一次：重复 enterGameScreen（恢复/重进）不得叠加监听，
 * 否则一次点击触发多次 toggle（FIN-10「重复进入不叠加提交」的桌面半边）。
 */
function bindGameChrome() {
  const once = (sel, fn) => {
    const n = $(sel);
    if (n && !n.dataset.bound) { n.dataset.bound = '1'; n.addEventListener('click', fn); }
  };
  once('#btn-gear', openGearMenu);
  once('#btn-notes', toggleNotesDrawer);
  once('#btn-notes-close', toggleNotesDrawer);
  once('#btn-god-tools', () => setGodToolsOpen(!state.godToolsOpen));
  once('#btn-god-hide', () => setGodToolsOpen(false));
  once('#seat-view-ring', () => setSeatView('ring'));
  once('#seat-view-list', () => setSeatView('list'));
  const stream = $('#stream');
  if (stream && !stream.dataset.scrollBound) {
    stream.dataset.scrollBound = '1';
    // 历史阅读锚点（FIN-10）：滚回底部即清除"新发言"计数
    stream.addEventListener('scroll', () => {
      const follow = streamNearBottom(stream) && (!state.timelineReader || state.timelineReader.atLatest());
      state.timelineReader?.setFollowing(follow);
      if (follow) hideNewMsgPill();
    }, { passive: true });
  }
  const pill = $('#new-msg-pill');
  if (pill && !pill.dataset.bound) {
    pill.dataset.bound = '1';
    pill.addEventListener('click', () => {
      state.timelineReader?.latest();
      scrollBottomInstant($('#stream'));
      hideNewMsgPill();
    });
  }
  if (!state.notesModeBound) {
    state.notesModeBound = true;
    if (window.matchMedia) {
      try {
        matchMedia('(min-width: 1440px)').addEventListener('change', () => { applyNotesMode(); applySeatsMode(); });
        // 玩家区抽屉与笔记同一断点口径（guidance §3.3 :156：低于 960px 时"玩家和笔记"都改抽屉）
        matchMedia('(min-width: 1024px)').addEventListener('change', applySeatsMode);
      } catch (_) { /* 老 WebView 无 addEventListener 版本：跳过动态切换，刷新后生效 */ }
    }
  }
  applySeatsMode();
  syncGodTools();
}

/**
 * 玩家区模式（guidance §3.3 :156）：≥961px 常驻左栏（什么都不做，行为与改造前一致）；
 * ≤960px 收成左侧抽屉，由顶栏开合按钮加 #screen-game.seats-open 开合。
 * 只切显示层：不重建对局、不动座位数据、不清笔记草稿。
 */
function applySeatsMode() {
  const game = $('#screen-game');
  if (!game) return;
  const wide = !!(window.matchMedia && matchMedia('(min-width: 1024px)').matches)
    && !(state.godMode && state.godToolsOpen && !notesDocked());
  // 控件**无条件先创建**（幂等），再决定可见性。
  // 上一版在宽屏分支提前 return，导致宽屏下这个按钮根本不存在（真页面实测读到 btnHidden=null），
  // 断言与行为都无从对齐；现在宽屏读到 true、抽屉档读到 false，两种档位都可核对。
  let btn = $('#btn-seats-toggle');
  if (!btn) {
    btn = lb('btn ghost small', 'game.seatsAria', 'players');
    btn.id = 'btn-seats-toggle';
    btn.setAttribute('aria-controls', 'left-col');
    btn.setAttribute('aria-expanded', 'false');
    btn.addEventListener('click', () => {
      const open = game.classList.toggle('seats-open');
      btn.setAttribute('aria-expanded', String(open));
      $('#left-col').inert = !open;
      if (open) $('#btn-seats-close').focus(); else btn.focus();
    });
    $('#btn-seats-close').addEventListener('click', () => btn.click());
    const host = $('.game-top .top-actions') || $('#screen-game .game-top') || game;
    host.appendChild(btn);
  }
  if (wide) {
    // 宽屏：左栏常驻，抽屉态必须清掉，否则窄屏留下的 .seats-open 会污染宽屏几何
    game.classList.remove('seats-open');
    btn.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    $('#left-col').inert = false;
    $('#btn-seats-close').hidden = true;
    return;
  }
  btn.hidden = false;
  $('#btn-seats-close').hidden = false;
  $('#left-col').inert = !game.classList.contains('seats-open');
  btn.setAttribute('aria-expanded', String(game.classList.contains('seats-open')));
}

/** 座位视图切换（FIN-05）：纯显示层切换 —— 不清笔记草稿、不改已选目标、不重新建局 */
function applySeatView() {
  const ring = $('#seats');
  const list = $('#seats-list');
  const isList = state.seatView === 'list';
  if (ring) ring.classList.toggle('hidden', isList);
  if (list) list.classList.toggle('hidden', !isList);
  const bRing = $('#seat-view-ring');
  const bList = $('#seat-view-list');
  if (bRing) { bRing.classList.toggle('sel', !isList); bRing.setAttribute('aria-pressed', String(!isList)); }
  if (bList) { bList.classList.toggle('sel', isList); bList.setAttribute('aria-pressed', String(isList)); }
}

function setSeatView(view) {
  if (view !== 'ring' && view !== 'list') return;
  state.seatView = view;
  try { localStorage.setItem('ww_seat_view', view); } catch (_) { /* 隐私模式忽略 */ }
  applySeatView();
  if (state.lastView) updateSeats(state.lastView); // 新视图立刻带上当前目标/票数状态
}

/** 笔记右栏模式（FIN-05）：≥1280px 常驻右栏（.docked），更窄时回到既有抽屉机制 */
function notesDocked() { return !!(window.matchMedia && matchMedia('(min-width: 1440px)').matches); }

function applyNotesMode() {
  const d = $('#notes-drawer');
  if (!d) return;
  if (notesDocked()) {
    d.classList.add('docked');
    const collapsed = !!state.notesCollapsed || !!(state.godMode && state.godToolsOpen);
    $('#screen-game').classList.toggle('notes-collapsed', collapsed);
    d.classList.toggle('hidden', collapsed);
  } else {
    d.classList.remove('docked');
    $('#screen-game').classList.add('notes-collapsed');
    d.classList.add('hidden'); // 抽屉模式默认收起，由顶栏 📝 打开
  }
  if (!d.classList.contains('hidden')) renderNotesList();
  $('#btn-notes').setAttribute('aria-expanded', String(!d.classList.contains('hidden')));
}

function toggleNotesDrawer() {
  state.notesChoice = true;
  if (state.godMode && state.godToolsOpen) setGodToolsOpen(false, false);
  const d = $('#notes-drawer');
  if (notesDocked()) {
    // 常驻右栏模式：📝 按钮 = 收起/展开右栏
    state.notesCollapsed = !state.notesCollapsed;
    applyNotesMode();
    return;
  }
  const opening = d.classList.contains('hidden');
  d.classList.toggle('hidden');
  if (opening) renderNotesList();
  $('#btn-notes').setAttribute('aria-expanded', String(opening));
  if (opening) $('#btn-notes-close').focus(); else $('#btn-notes').focus();
}

/** 当前局的元数据（mock 等）：视图负载里没有，结算层要如实标注，懒加载一次并缓存 */
async function loadGameMeta() {
  if (!state.game) return;
  if (state.gameMeta && state.gameMeta.gameId === state.game.gameId) return;
  try {
    const { rows } = await api('GET', '/api/games');
    const r = (rows || []).find((x) => x.id === state.game.gameId);
    state.gameMeta = r ? { gameId: r.id, mock: !!r.mock, seats: r.seats || null } : { gameId: state.game.gameId, mock: !!state.game.mock };
  } catch (_) {
    state.gameMeta = { gameId: state.game && state.game.gameId, mock: !!(state.game && state.game.mock) };
  }
  if (state.view && state.view.finished) renderCoach(state.view); // 迟到的元数据补一次结算标识
}

/**
 * 齿轮菜单：把顶栏原来那排按钮（规则书 / 上帝 / 结束本局 / APP端 / 首页）收进一处。
 * 与手机端同一套信息架构：设置类入口只有一个齿轮，退出类操作也放在里面。
 */
function openGearMenu() {
  const wrap = el('div');
  const head = el('div', 'mhead'); head.appendChild(ln('h2', null, 'game.menuTitle'));
  const close = lb('btn ghost small', 'common.close', 'close');
  close.addEventListener('click', () => { closeModal(); });
  head.appendChild(close);
  const body = el('div', 'mbody');
  const list = el('div', 'gear-list');
  const v = state.view;
  const items = [
    ['reference.title', 'rulebook', () => openRulebook()],
    ['codex.entry', 'codex', () => openCodex()],
    ['notes.heading', 'notes', () => toggleNotesDrawer()],
    ['game.godSwitch', 'god', () => toggleGod(), () => ({ status: I18N.t(state.godMode ? 'game.on' : 'game.off') })],
    ['common.languageSwitch', 'lang', () => switchLangDesktop()],
    ['game.menuMobile', 'mobile', () => { window.location.href = '/m/'; }],
  ];
  if (v?.me?.role) items.splice(2, 0, ['game.myCardAction', 'card', () => maybeShowRole(state.playerView || v, true)]);
  if (v && !v.finished) items.push(['game.terminate', 'end', () => terminateGame()]);
  items.push(['game.lobby', 'home', () => askLeaveGame()]);
  items.forEach(([label, icon, fn, vars]) => {
    const b = lb('gear-item', label, icon, vars);
    if (icon === 'end') b.classList.add('danger');
    b.addEventListener('click', () => { closeModal(); fn(); });
    list.appendChild(b);
  });
  body.appendChild(list);
  body.appendChild(ln('p', 'hint', 'game.godWarning'));
  getAudioUI().mount(body, false);
  wrap.append(head, body);
  openModal(wrap);
}

function askLeaveGame() {
  if (state.view?.finished || confirm(I18N.t('game.leaveTitle') + '\n\n' + I18N.t('game.leaveHint'))) backHome();
}

function switchLangDesktop() {
  I18N.setLang(I18N.getLang() === 'en' ? 'zh-CN' : 'en');
  // 语言档位换的是 data-i18n 的文案，而 i18n 词典里的导航文案仍带前导图标字形
  // （📖 角色图鉴…）：applyI18n 会整块重写 textContent，把徽记一起抹掉。
  // 所以这里必须**在 setLang 之后**按 data-ww-icon 重画一遍 —— 否则切一次语言，
  // 图标就退回到 emoji（这正是"两端行为一致"最容易被破坏的一步）。
  window.WWIcons.mount(document);
  renderSetupDigest(); // 信息条与摘要是 JS 拼的，不跟着 data-i18n 自动重刷
}

// ---------------- 私人标注 V2（NOTE-03/05，方案 §4） ----------------
// 三层信息各司其职：候选身份（我还不确定）、自称身份（TA 说自己是谁）、倾向+把握（我的综合判断）。
// 合法性判断统一走 web/shared/annotations-model.js（与 Node 侧 normalizeSeatAnnotation 同一套白名单）。
// 持久化在服务端档案目录（/api/games/:id/annotations），带 revision 乐观并发；AI 完全不可见。
const A = () => window.WWAnnotationsModel;

let privateNotesUI = null;
let privateNotesChildHost = null;
function getPrivateNotesUI() {
  if (privateNotesUI) return privateNotesUI;
  const closeTop = (force = false) => {
    if (privateNotesChildHost) {
      privateNotesChildHost.closeModalTop(force);
      if (!$('#modal-root .modal')?.classList.contains('history-editing')) privateNotesChildHost = null;
    } else (state.modalDismiss || closeModal)();
  };
  const showModal = (inner, options = {}) => {
    const parent = $('#modal-root .modal');
    if (parent?.querySelector('.note-editor-body') && !privateNotesChildHost) {
      privateNotesChildHost = historyEditorHost(parent);
      privateNotesChildHost.openModal(inner, options);
      return;
    }
    privateNotesChildHost = null;
    openModal(inner, { onDismiss: () => { if (!options.vetoClose?.()) closeModal(); },
      onTeardown: () => { privateNotesChildHost = null; options.onTeardown?.(); } });
  };
  privateNotesUI = window.WWPrivateNotesUI.create({ state, I18N, el, elText, ln, lb, document, confirm,
    api: (...args) => api(...args), flash: text => setHint(text, 'err'), updateSeats: view => updateSeats(view),
    renderNotesList: () => renderNotesList(), possibleRolesFor, roleInfo, sessionStorage, localStorage,
    WWIcons: window.WWIcons, GameLocale: window.WWGameLocale, GameDraft: window.WWGameDraft,
    DraftStore: window.WWDraftStore, model: A(), legacyPrefix: 'ww_tags_', errorId: 'anno-err',
    closeModalTop: closeTop, openModal: showModal, replaceModal: () => { privateNotesChildHost = null; closeModal(); },
    closeSheet: () => { privateNotesChildHost = null; closeModal(); },
    openSheet: (_title, body, foot, options) => {
      const wrap = el('div'), head = el('div', 'mhead note-editor-head');
      const title = ln('h2', null, options.titleKey, options.titleVars);
      const close = lb('btn ghost small', 'common.close', 'close');
      const dismiss = () => { if (!options.vetoClose?.()) closeModal(); };
      close.addEventListener('click', dismiss); head.append(title, close);
      body.classList.add('mbody', 'note-editor-body');
      wrap.append(head, body, foot); privateNotesChildHost = null;
      openModal(wrap, { onDismiss: dismiss, onTeardown: () => { privateNotesChildHost = null; options.onTeardown?.(); } });
    },
  });
  return privateNotesUI;
}

function openNoteTranslation(seat) { return getPrivateNotesUI().openTranslation(seat); }
function noteDisplayText(seat, original) { return getPrivateNotesUI().displayText(seat, original); }

/** 进局初始化：① 旧 ww_tags_<gid>（{seat: roleId}）一次性迁移进新存储；② 拉取本局标注 */
function initAnnotations() {
  const ui = getPrivateNotesUI(), ctx = ui.context();
  return ui.init().then(() => {
    if (ctx?.active() && !state.notesChoice) {
      state.notesCollapsed = !Object.keys(ctx.doc.seats || {}).length && !Object.keys(ctx.doc.noteDisplays || {}).length;
      applyNotesMode();
    }
  });
}

/** 旧标记待确认提示（复审 P1-1）：候选与备注都满的座位无法自动并入，
 *  本地 key 已保留这些座位；这里给出可见入口让用户编辑并入或显式丢弃。 */

/** 座位角标文案：优先展示倾向（偏狼/偏好好人…），有候选时附第一个候选身份 */
function seatTagSummary(seat) {
  const a = state.anno.seats && state.anno.seats[seat];
  if (!a || (!a.leaning || a.leaning === 'neutral') && !(a.candidateRoleIds || []).length && !a.claimedRoleId) return null;
  const parts = [];
  if (a.leaning && a.leaning !== 'neutral') parts.push(I18N.t(`notes.lean.${a.leaning}`));
  // 三层不许互相冒充（guidance §3.3 :157）：这里的 rid 只用于"有没有内容"的判断，
  // **渲染时必须分开**（见 seatTagSummary 与笔记列表里的 anno-layer-* 三个类名）。
  const guessRoleId = (a.candidateRoleIds && a.candidateRoleIds[0]) || null; // 我的推测
  const claimRoleId = a.claimedRoleId || null;                                 // 玩家自称
  const rid = guessRoleId || claimRoleId;
  const r = rid && roleInfo(rid);
  if (r) parts.push(`${r.emoji}${r.name}`);
  return parts.join(' · ') || null;
}


/**
 * 清除一个座位的私人标注（FIX-07）：走服务端的 **DELETE 语义**，而不是"PUT 一份空标注"。
 * 为什么必须删：PUT 空标注只是把内容清空，座位键仍然留在 `doc.seats` 里 ——
 *   · 导出包里 `counts.notes` 按"有 seats 的游戏"计数（src/profiles/transfer.js:59 +
 *     src/api.js 收集 notes 时判 `Object.keys(doc.seats).length`），于是已清空的座位把计数撑高；
 *   · 标注文件只增不减，座位键永远清不掉。
 * 契约（src/api.js 的 gameAnnotationDelete，路由 DELETE /api/games/:id/annotations）：
 *   `?token=&seat=N&expectedRevision=R` → 200 { annotations, revision }；
 *   seat 非数字 400、令牌/权限不足 403、revision 过期 409。
 * 与 PUT 一致带 expectedRevision 做乐观并发：409 时重新拉取最新版本后重试一次（不无限重试）。
 * 失败要可读：把原因说出来，并明确草稿没丢。
 */

/** 某座位当前"仍可能"的身份：扣除已公开翻牌的、你自己占用的（唯一身份即排除） */
function possibleRolesFor(v, seat) {
  const board = v.board || {};
  const revealedCount = {};
  for (const p of v.players) {
    if (p.role && p.revealed) revealedCount[p.role] = (revealedCount[p.role] || 0) + 1;
  }
  const myRole = v.me ? v.me.role : null;
  const out = [];
  for (const [rid, count] of Object.entries(board)) {
    let remaining = count - (revealedCount[rid] || 0);
    if (myRole === rid) remaining -= 1;
    if (remaining > 0) out.push(rid);
  }
  return out;
}

/**
 * 笔记草稿的会话存储钩子（§9.3 :302）：键是 **owner + gameId + seat**。
 * `owner` 用**开局时固化的对局归属**（`state.game.ownerProfileId`），而不是"现在浏览器选中的档案"——
 * 局中允许切到别的档案去看战绩，回来时这个座位的草稿必须还在原地。
 * 为什么做成 state 上的钩子：openTagModal 会被 test/annotation-editor.test.js 整段抽出、
 * 在没有 window 的沙箱里单跑，函数体里读不了新全局（详见 openTagModal 里的说明）。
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

function openTagModal(seat) {
  return getPrivateNotesUI().openEditor(seat);
}

// ---------------- 笔记列表（NOTE-03）：抽屉/右栏共用同一份渲染 ----------------
function renderNotesList() {
  const box = $('#notes-list');
  if (!box) return;
  box.innerHTML = '';
  const v = state.view;
  if (!state.anno.loaded) { box.appendChild(ln('p', 'hint', 'notes.loading')); return; }
  if (!v) { box.appendChild(ln('p', 'hint', 'notes.noGame')); return; }
  // 最近一次笔记撤销（§11 行11）：独立于游戏行动撤销；仅记录最近一次
  if (state.annoUndo && state.annoUndo.seat != null) {
    const u = el('div', 'pm-row current');
    const um = el('div', 'pm-main');
    um.appendChild(ln('div', 'pm-name', 'notes.changed', { seat: state.annoUndo.seat }));
    um.appendChild(ln('div', 'hint', 'notes.undoHint'));
    u.appendChild(um);
    const uo = el('div', 'pm-ops');
    const ub = lb('btn ghost small', 'notes.undo', 'undo');
    const undo = state.annoUndo;
    ub.disabled = !!state.anno.busy;
    ub.addEventListener('click', () => getPrivateNotesUI().undo(undo, ub));
    uo.appendChild(ub);
    u.appendChild(uo);
    box.appendChild(u);
  }
  const entries = [...new Set([...Object.keys(state.anno.seats || {}), ...Object.keys(state.anno.noteDisplays || {})])]
    .map(seat => [seat, state.anno.seats[seat] || {}])
    .filter(([seat, a]) => (a.leaning && a.leaning !== 'neutral') || a.candidateRoleIds?.length || a.claimedRoleId || a.note || state.anno.noteDisplays?.[seat]?.translation);
  if (!entries.length) {
    box.appendChild(ln('p', 'hint', 'notes.empty'));
    return;
  }
  entries.sort((x, y) => Number(x[0]) - Number(y[0])).forEach(([seat, a]) => {
    const p = v.players.find((pl) => pl.seat === Number(seat));
    const row = el('div', 'pm-row');
    const main = el('div', 'pm-main');
    const nm = elText('div', 'pm-name', window.WWGameLocale.seatName(seat, p?.name, I18N.getLocale(), p?.englishName) + (p && !p.alive ? ' · ' + I18N.t('game.dead') : ''));
    main.appendChild(nm);
    const sum = seatTagSummary(Number(seat));
    if (sum) main.appendChild(elText('div', 'hint', sum));
    const known = window.WWPrivateNotesUI.knownRole(v, p, state.roleRevealed, state.godMode);
    if (known) main.appendChild(ln('div', 'hint anno-layer-system', p.seat === v.me?.seat ? 'notes.ownRole' : 'notes.system', () => ({ role: roleInfo(known).name })));
    // 我的推测（anno-layer-guess）与玩家自称（anno-layer-claim）各占一行、各有类名，
    // 不合并成一个字符串 —— 否则"推测"会被读成"系统真相"（guidance §3.3 :157 明文禁止）。
    const guesses = (a.candidateRoleIds || []).filter(id => state.meta.roles[id]);
    if (guesses.length) main.appendChild(ln('div', 'hint anno-layer-guess', 'notes.guess', () => ({ roles: guesses.map(id => roleInfo(id).name).join(' / ') })));
    if (a.claimedRoleId && state.meta.roles[a.claimedRoleId]) main.appendChild(ln('div', 'hint anno-layer-claim', 'notes.claim', () => ({ role: roleInfo(a.claimedRoleId).name })));
    if (a.note) main.appendChild(ln('div', 'hint', 'profile.text', () => ({ text: noteDisplayText(Number(seat), a.note) })));
    else if (state.anno.noteDisplays?.[seat]?.translation) main.appendChild(ln('div', 'hint', 'translation.removedShort'));
    if (a.day) main.appendChild(ln('div', 'hint', 'notes.recorded', () => ({ day: a.day, phase: window.WWContentLocale.phase(a.phase, PHASE_LABEL, I18N.getLocale()) })));
    row.appendChild(main);
    const ops = el('div', 'pm-ops');
    const b = lb('btn ghost small', 'notes.edit');
    b.addEventListener('click', () => openTagModal(Number(seat)));
    ops.appendChild(b);
    const display = state.anno.noteDisplays?.[seat];
    if (/\p{Script=Han}/u.test(a.note || '') || display?.translation) {
      const translate = lb('btn ghost small', !a.note && display?.translation ? 'translation.preserved' : !display?.translation ? 'translation.add' : display.status === 'stale' ? 'translation.review' : 'translation.edit');
      translate.addEventListener('click', () => openNoteTranslation(Number(seat))); ops.appendChild(translate);
    }
    row.appendChild(ops);
    box.appendChild(row);
  });
}

async function terminateGame() {
  if (!state.game || !confirm(I18N.t('game.endConfirm'))) return;
  const g = state.game, ticket = getGameViewSync().capture();
  try {
    await api('POST', `/api/games/${g.gameId}/terminate`, { token: g.playerToken || g.godToken });
    if (!getGameViewSync().current(ticket)) return;
    // 原地亮牌结算：立即拉取，不等下一次轮询
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 350));
      try { await poll(); } catch (_) {}
      if (state.view && state.view.finished) break;
    }
    if (!getGameViewSync().current(ticket)) return;
    setHint(I18N.t('game.endDone'), 'ok');
    // 终止是终态：立刻把"当前对局"从 localStorage 里清掉。
    // 以前只在 poll 循环里根据 view.finished 清，而中止那一刻循环可能已经 break 了，
    // 于是残留下来，下次进页面会被当成活局恢复（P2-c，桌面/移动双端都复现过）。
    window.WWGameDraft.clearHandle(localStorage, 'ww_current');
  } catch (e) { if (getGameViewSync().current(ticket)) setHint(`✗ ${I18N.errorMessage(e, e.status)}`, 'err'); }
}

function backHome() {
  stopPolling();
  if (!state.view || !state.view.finished) {
    const draft = captureDraft();
    if (draft.text) {
      try {
        window.WWPublicHistoryUI.preserveRecoveredInput(state, sessionStorage, draft.text);
      } catch (_) {}
    }
    const draftStore = typeof getActionDraftStorage === 'function' ? getActionDraftStorage() : null;
    window.WWPublicHistoryUI?.clearActiveActionDraft(state, draftStore);
    window.WWGameDraft.writeHandle(localStorage, 'ww_current', state.game);
  } else {
    const draftStore = typeof getActionDraftStorage === 'function' ? getActionDraftStorage() : null;
    window.WWPublicHistoryUI?.clearActiveActionDraft(state, draftStore);
    window.WWGameDraft.clearHandle(localStorage, 'ww_current');
  }
  // Keep the resumable handle, but do not immediately auto-enter the same game on reload.
  sessionStorage.setItem('ww_return_home_once', '1');
  location.reload();
}

let gameViewSync = null;
function getGameViewSync() {
  if (!gameViewSync) gameViewSync = window.WWViewSync.create({
    getContext: () => ({ gameId: state.game?.gameId || null, playerToken: state.game?.playerToken || null,
      godToken: state.game?.godToken || null, profileId: state.profileId, profileEpoch: getRequestGuard().current().epoch }),
    getReadContext: () => ({ godMode: !!state.godMode }),
    onStatus: paintGameSync,
  });
  return gameViewSync;
}
function paintGameSync(result) {
  paintActionSync();
  let bar = $('#sync-status');
  if (result.kind === 'ready') { if (bar) bar.hidden = true; state.syncErrorShown = false; state.runtimeRecovery = null; return; }
  if (!bar) {
    bar = el('div', 'game-sync-status'); bar.id = 'sync-status'; bar.setAttribute('role', 'status'); bar.setAttribute('aria-live', 'polite');
    const text = ln('p', null, 'game.syncNeeded'); const retry = lb('btn ghost', 'game.recheck'); retry.type = 'button';
    retry.addEventListener('click', () => poll({ fresh: true })); bar.append(text, retry); $('#screen-game .topbar').after(bar);
  }
  bar.hidden = false; bar.setAttribute('aria-busy', String(result.kind === 'checking'));
  I18N.bind(bar.querySelector('p'), result.kind === 'checking' ? 'game.syncChecking' : 'game.syncNeeded');
  bar.querySelector('button').disabled = result.kind === 'checking';
  paintRuntimeRecovery();
  if (result.kind === 'failed' && [403, 404].includes(result.error?.status)) void inspectRuntimeRecovery();
  if (result.kind === 'failed' && !state.syncErrorShown) {
    state.syncErrorShown = true; appendSys(() => `⚠️ ${I18N.t('game.pullFailed', { error: I18N.errorMessage(result.error, result.error?.status) })}`);
  }
}
function paintRuntimeRecovery() {
  const bar = $('#sync-status');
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
      const approved = await confirmForeignOwner(candidate);
      if (approved && sameHandle()) profile = state.profileId;
      return approved && current();
    }, { isCurrent: current });
    if (!next || !current()) return;
    prepareGameRebase(); state.game = next; active = next;
    getGameViewSync().invalidate(); state.runtimeRecoveryAwaiting = true;
    try { window.WWGameDraft.writeHandle(localStorage, 'ww_current', next); } catch (_) { alert(I18N.t('notes.storageFailed')); }
    const refreshed = await poll({ fresh: true, recovery: true });
    if (!current()) return;
    if (refreshed.ok) { finishGameRebase();  }
  } catch (e) {
    if (current()) alert(I18N.t('game.resumeFailed', { error: I18N.errorMessage(e, e.status) }));
  } finally {
    state.runtimeRecovering = false;
    if (current()) { paintRuntimeRecovery(); startPolling(); }
  }
}

function paintActionSync() {
  const box = $('#action-controls');
  if (!box) return;
  const blocked = getGameViewSync().needsSync();
  box.dataset.syncBlocked = String(blocked);
  for (const button of box.querySelectorAll('button.btn')) button.setAttribute('aria-disabled', String(blocked || button.disabled));
}
function startPolling() {
  // M1：停旧 → 建推送 → 否则退回轮询 的顺序判断收在共享模块（两端原本逐字相同的四行）
  window.WWConnectionState.startConnection({ stopPolling, startStream, startFallback: startPollFallback });
}
function startPollFallback() {
  if (!window.WWConnectionState.beginFallback(state, poll)) return; // 已在轮询：不叠定时器（与原来同义）
  setConnDot('warn', I18N.t('game.pollFallback'));
  // 降级不是终态（P2-a）：每 30s 试着重连推送，成功就撤掉提示、回到推送通道。
  // 原来一旦降级就再也回不去，横幅还会永久挂在事件流里。
  if (!state.streamRetry) {
    state.streamRetry = setInterval(() => {
      if (!window.WWConnectionState.canRetryPush(state)) return;
      if (startStream()) setStreamStatus(null);
    }, window.WWConnectionState.PUSH_RETRY_MS);
  }
  poll();
}
function stopPolling() {
  getGameViewSync().cancelReads();
  if (state.streamRetry) { clearInterval(state.streamRetry); state.streamRetry = null; }
  window.WWConnectionState.stopConnection(state, ['stream', 'godStream']);
}

/**
 * SSE 推送（P2-2）：服务端只在**真的有变化**时推一帧，省掉 1.2s 轮询的空转往返。
 *
 * 关键设计：推送是**优化而不是依赖**。浏览器不支持、反代缓冲、连接被断——
 * 任一情况下都自动回退到轮询，游戏照常进行（服务端两条通道共用同一份视图负载，
 * 所以两种模式的渲染结果逐字段一致，不会出现"刷新一下才对"的差异）。
 */
function startStream() {
  if (!window.WWConnectionState.canStream(state)) return false; // 不支持 SSE / 没有对局（两端原本逐字相同的三行）
  const g = state.game;
  try {
    const playerToken = g.playerToken || g.godToken;
    state.stream = openViewStream('player', playerToken, () => state.playerAfter || 0);
    if (state.godMode && g.godToken) {
      state.godStream = openViewStream('god', g.godToken, () => state.godAfter || 0);
    }
    // 心跳/断流兜底：若超过 STREAM_DEAD_MS 既没有帧也没有心跳，视为连接已死 → 回退轮询。
    // ⚠ 这个阈值必须**大于服务端心跳周期的 2 倍**（src/api.js：STREAM_TICK_MS 500ms × STREAM_PING_TICKS 32 ≈ 16s）。
    //   原来写死 8s < 16s：正常空闲（等人类玩家输入时一个事件都没有）就会被误判成断线，
    //   于是横幅常驻"已切换为轮询"、推送白白降级 —— 真实对局里反复复现（P1）。
    //   36s = 16s × 2 + 余量，容忍丢一次心跳。test/stream-consistency.test.js 会锁死这个关系。
    state.streamWatchdog = setInterval(() => {
      // M1：判空那一跳收进共享模块；阈值（本端 36s）与降级动作仍留在本端
      window.WWConnectionState.watchdogTick(state, () => Date.now() - (state.lastStreamAt || 0) > STREAM_DEAD_MS, () => {
        setStreamStatus(I18N.t('game.pollFallback'));
        stopStream();
        startPollFallback();
      });
    }, 4000);
    setStreamStatus(null); // 连上了就把降级提示撤掉（P2-a）
    setConnDot('ok', I18N.t('game.connected'));
    return true;
  } catch (e) {
    stopStream();
    return false;
  }
}

function openViewStream(kind, token, cursorOf) {
  const sync = getGameViewSync(), ticket = sync.captureRead();
  // M1：建流 + 四个监听器接线收在共享模块（两端原本逐字相同）；帧往哪条视图塞、提示怎么写仍在本端
  return window.WWConnectionState.openStream({
    kind,
    url: window.WWConnectionState.streamUrl(state.game.gameId, token, cursorOf(), { displayDelta: true }),
    isCurrent: () => sync.currentRead(ticket),
    onActivity: () => { state.lastStreamAt = Date.now(); },
    // 玩家流传玩家视图，上帝流传上帝视图；applyView 会沿用另一侧的上一帧
    onFrame: (k, v) => {
      if (sync.epochChanged(ticket, k, v)) {
        stopStream(); sync.requireEpochSync(ticket); startPollFallback(); return;
      }
      sync.accept(ticket, k, v, frame => { if (k === 'god') applyView(null, frame); else applyView(frame, null); });
    },
    onEnd: () => {
      state.lastStreamAt = Date.now();
      stopStream();
      // 对局结束/被清理：拉一次终局状态（结算分数、终局事件）后停更
      poll();
    },
    // 服务端明确报错（视图构造失败等）：不能静默卡死，回退轮询并把原因显示出来
    onError: () => {
      stopStream();
      setStreamStatus(I18N.t('game.pollFallback'));
      startPollFallback();
    },
  });
}

function stopStream() {
  window.WWConnectionState.stopStreams(state, ['stream', 'godStream']);
}

function poll(options = {}) {
  if (state.runtimeRecovering && options.recovery !== true) return Promise.resolve({ ok: false, stale: true });
  const g = state.game;
  if (!g) return Promise.resolve({ ok: false, stale: true });
  const godMode = state.godMode;
  const sync = getGameViewSync(), ticket = sync.captureRead();
  return sync.read({ fresh: options.fresh === true,
    load: async (signal, current, { full }) => {
      const player = await api('GET', window.WWConnectionState.viewUrl(g.gameId, g.playerToken || g.godToken, full ? 0 : state.playerAfter || 0), undefined, { signal });
      if (!current()) return null;
      const god = godMode ? await api('GET', window.WWConnectionState.viewUrl(g.gameId, g.godToken, full ? 0 : state.godAfter || 0), undefined, { signal }) : null;
      return { player, god };
    },
    onRebase: () => prepareGameRebase(),
    apply: (kind, view) => { if (kind === 'god') applyView(null, view); else applyView(view, null); },
    onRebaseDone: () => { finishGameRebase(); Promise.resolve().then(() => { if (sync.currentRead(ticket)) startPolling(); }); },
  });
}

function showRecoveredInput() {
  window.WWPublicHistoryUI.showRecoveredInput($('#stream'), { state, I18N, ln, lb, sessionStorage, confirm });
}
function prepareGameRebase() {
  const draft = captureDraft(), old = state.playerView || state.view;
  window.WWPublicHistoryUI.preserveRecoveredInput(state, sessionStorage, draft.text);
  state.timelineRecovery = { draft, pending: old?.pending, anchor: window.WWPublicHistoryUI.timelineAnchor($('#stream')),
    focused: document.activeElement === $('#action-controls textarea') };
  getAudioUI().leave();
  state.nightBroadcastEpoch = (state.nightBroadcastEpoch || 0) + 1; state.nightQueue = []; state.nightPlaying = false;
  clearNightWait(); state.lastNightStep = null; state.voteProgress = null; state.liveSince = null;
  state.playerAfter = 0; state.godAfter = 0; state.playerView = null; state.godView = null; actionState.target = null;
}
function finishGameRebase() {
  const recovery = state.timelineRecovery;
  if (!recovery) return;
  const mine = state.playerView || state.view, pending = mine?.pending;
  updateActionbar(mine);
  const ta = $('#action-controls textarea');
  if (ta && recovery.draft.text && !(I18N.getLang() === 'en' && /\p{Script=Han}/u.test(recovery.draft.text))
    && pending?.pendingId && pending.pendingId === recovery.pending?.pendingId && pending.task === recovery.pending?.task) {
    if (!ta.value) { ta.value = recovery.draft.text; ta.dispatchEvent(new Event('input', { bubbles: true })); }
    if (recovery.focused) ta.focus({ preventScroll: true });
  }
  showRecoveredInput();
  window.WWPublicHistoryUI.restoreTimelineAnchor($('#stream'), recovery.anchor);
  state.timelineRecovery = null; state.runtimeRecoveryAwaiting = false; getAudioUI().ingest((state.godMode ? state.godView : mine)?.events);
}

/**
 * 渲染一份视图。**SSE 与轮询共用**，所以两条通道的表现逐字段一致——
 * 这是"推送失败就回退轮询"能放心做的前提。
 *
 * pv/gv 允许传 null，含义是"这一侧沿用上一帧"：SSE 分两条流（玩家流 / 上帝流），
 * 任意一条来帧都要用最新的两份视图重渲染，与轮询每次拿两份的行为完全对应。
 *
 * 事件按 seq 游标过滤：SSE 断线重连时服务端可能重发旧事件（浏览器会带 Last-Event-ID，
 * 服务端也会据此续传），过滤后天然幂等，同一句话不会被画两遍。
 */
/** 同帧合并刷新（FIN-10）：一帧内到达的多份视图只触发一次完整重绘，避免每个字块都跑一遍布局 */
let renderQueued = false;
function scheduleGameRender() {
  if (renderQueued) return;
  renderQueued = true;
  const run = () => { renderQueued = false; renderGameFrame(); };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  else setTimeout(run, 16);
}

function renderGameFrame() {
  const P = state.playerView || null;
  const G = state.godView || null;
  const primary = state.godMode ? (G || P) : P;
  if (!primary || !state.view) return;
  const mine = P || primary; // 与"我"相关的面板（角色卡/操作栏/暂停横幅）需要玩家视角
  state.view.me = mine.me;
  state.view.pending = mine.pending;
  updateHeader(state.view);
  updateSeats(state.godMode ? { ...primary, me: mine.me } : primary);
  renderMyRoleCard(mine);
  updateActionbar(mine);
  updatePausedBanner(mine);
  updateMemoryChip(mine);
  renderLive(state.godMode ? state.view : primary);
  maybeShowRole(mine);
  renderCoach(state.view); // 终局后的教练面板（含"正在生成/失败原因"）
  if (mine.error && state.lastErrSig !== mine.error) {
    state.lastErrSig = mine.error;
    appendSys(() => I18N.t('game.errorNotice', { error: I18N.displayText(mine.error, 'common.unknownError') }));
  }
  if (state.godMode) renderGodStats();
  paintActionSync();
}

function applyView(pv, gv) {
  const previous = state.view;
  if (pv) state.playerView = window.WWPublicHistoryUI.mergeGameDisplays(state.playerView, pv);
  if (gv) state.godView = window.WWPublicHistoryUI.mergeGameDisplays(state.godView, gv);
  const P = state.playerView || null;
  const G = state.godView || null;
  const primary = state.godMode ? (G || P) : P;
  if (!primary) return;
  const hadView = !!state.view;
  state.view = state.godMode ? { ...primary, me: P && P.me, pending: P && P.pending } : P;
  if (!state.timelineRecovery && !$('#screen-game').classList.contains('hidden')) getAudioUI().ingest(primary.events);
  // 首帧 view 到达时刷新笔记抽屉：抽屉可能在标注先到、view 未到时渲染过"对局尚未开始"假态（UI 审查）
  if (!hadView && state.view && !$('#notes-drawer').classList.contains('hidden')) renderNotesList();
  const fresh = (list, cursor) => (list || []).filter((e) => e.seq > (cursor || 0));
  const playerEvents = fresh(P && P.events, state.playerAfter);
  const godEvents = fresh(G && G.events, state.godAfter);
  const freshFrom = state.godMode ? state.godAfter : state.playerAfter;
  if (freshFrom === 0) {
    state.timelineReader?.dispose(); state.timelineReader = null;
    state.timelineViewport?.dispose(); state.timelineViewport = null;
    $('#stream').innerHTML = '';
    state.displayedEvents = new Map(); // A rebuilt entry cannot repaint leftover rows from the previous timeline.
    hideNewMsgPill();
    state.seatNames = {};
    for (const p of primary.players) state.seatNames[p.seat] = p.name;
  }
  appendEvents(state.godMode ? godEvents : playerEvents);
  if (freshFrom !== 0 && (previous?.publicDisplays !== primary.publicDisplays || previous?.publicDisplaysError !== primary.publicDisplaysError
    || previous?.privateDisplays !== primary.privateDisplays || previous?.privateDisplaysError !== primary.privateDisplaysError || previous?.privateDisplayScope !== primary.privateDisplayScope)) window.WWPublicHistoryUI.refreshGameDisplays($('#stream'), gameDisplayEnv(), previous);
  if (godEvents.length) state.godAfter = Math.max(state.godAfter || 0, ...godEvents.map((e) => e.seq));
  if (playerEvents.length) state.playerAfter = Math.max(state.playerAfter || 0, ...playerEvents.map((e) => e.seq));
  scheduleGameRender();
  if (!hadView && !state.timelineRecovery) showRecoveredInput();
  if (state.runtimeRecoveryAwaiting && state.playerView?.observation?.fullHistory === true
    && (!state.godMode || state.godView?.observation?.fullHistory === true)) finishGameRebase();
}

/**
 * 暂停原因只取可证分类。恢复是显式事务；回复未知时仅提供只读检查。
 */
function updatePausedBanner(v) {
  const box = $('#paused-banner');
  if (!box) return;
  const p = v && v.paused;
  if (!p) {
    if (!box.classList.contains('hidden')) { box.classList.add('hidden'); box.innerHTML = ''; box.dataset.sig = ''; }
    return;
  }
  const busy = !!state.pausedResumeOperation && state.pausedResumeOperation.gameId === state.game?.gameId;
  const checking = !!state.pausedResumeUncertain && state.pausedResumeUncertain.gameId === state.game?.gameId;
  const sig = JSON.stringify([p.kind, p.code, p.message, p.at, p.nextFlushTime, I18N.getLocale(), busy, checking]);
  if (box.dataset.sig === sig) return; // 每次轮询都会调用：内容没变就不重建 DOM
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
    `<button class="btn primary" id="btn-resume-paused"${busy ? ' disabled' : ''}>${icoLabel('resume', I18N.t(busy ? 'game.resuming' : checking ? 'game.resumeCheckOnly' : notice.actionKey))}</button>` +
    `<button class="btn ghost" id="btn-terminate-paused">${icoLabel('end', I18N.t('game.terminate'))}</button>` +
    `</div>`;
  $('#btn-resume-paused').addEventListener('click', resumePausedGame);
  $('#btn-terminate-paused').addEventListener('click', terminateGame);
}

/** Explicit, single-flight paused recovery. Ambiguous replies only allow read-only status checking. */
async function resumePausedGame() {
  const g = state.game;
  if (!g || state.runtimeRecovering || state.pausedResumeOperation) return;
  const sync = getGameViewSync(); let ticket = sync.capture();
  let profile = state.profileId;
  const operation = { gameId: g.gameId }; state.pausedResumeOperation = operation;
  const current = () => state.pausedResumeOperation === operation && sync.current(ticket);
  const checking = state.pausedResumeUncertain?.gameId === g.gameId;
  state.runtimeRecovering = true; updatePausedBanner(state.playerView || state.view);
  try {
    const draft = captureDraft();
    if (draft.text) {
      window.WWPublicHistoryUI.preserveRecoveredInput(state, sessionStorage, draft.text);
      if (state.recoveredInput?.storageFailed) throw Object.assign(new Error('Input backup unavailable'), { errorCode: 'game.leaveDraftFailed' });
    }
    stopPolling();
    const result = await window.SessionModel.preparePaused(api, g, profile, async candidate => {
      if (!current()) return false;
      const approved = await confirmForeignOwner(candidate);
      if (approved && state.pausedResumeOperation === operation && state.game?.gameId === g.gameId) { profile = state.profileId; ticket = sync.capture(); }
      return approved && current();
    }, { isCurrent: current, checkOnly: !!checking, beforeResume: next => next.mock || confirm(I18N.t('game.pausedResumeConfirm')) });
    if (!result || !current()) return;
    state.pausedResumeUncertain = null;
    prepareGameRebase(); state.game = result.handle; sync.invalidate();
    ticket = sync.capture();
    state.runtimeRecoveryAwaiting = true;
    try { window.WWGameDraft.writeHandle(localStorage, 'ww_current', state.game); } catch (_) { setHint(I18N.t('notes.storageFailed'), 'err'); }
    const refreshed = await poll({ fresh: true, recovery: true });
    if (!current()) return;
    if (refreshed.ok) { finishGameRebase(); setHint(I18N.t((state.playerView || state.view)?.paused ? 'game.stillPaused' : 'game.resumed'), 'ok'); }
    else setHint(I18N.t('game.resumeAwaiting'));
  } catch (e) {
    if (!current()) return;
    if (e.errorCode === 'SESSION_RESUME_UNCERTAIN') state.pausedResumeUncertain = { gameId: g.gameId, epoch: e.resumeEpoch };
    setHint(e.errorCode === 'game.leaveDraftFailed' ? I18N.t(e.errorCode) : I18N.t('game.resumeFailed', { error: I18N.errorMessage(e, e.status) }), 'err');
  } finally {
    const live = current();
    if (state.pausedResumeOperation === operation) { state.pausedResumeOperation = null; state.runtimeRecovering = false; }
    if (live) { updatePausedBanner(state.playerView || state.view); startPolling(); }
  }
}

/**
 * "打字中"气泡：把模型 41s 的空白等待变成即时可见的增量文本。
 * 公开发言直接显示；私密决策只显示"正在思考"（不泄露目标），上帝视角可见原始增量与独白。
 *
 * 秒表（2026-09 加）：实测发言平均等 103.6s、最长 362s，而普通模式下这段时间屏幕**完全不动**
 * —— 体感上"卡死"和"在跑"的差别比实际耗时更伤人。这里只加"已 N 秒"和公开发言的字数，
 * 独立的本地秒表不依赖 SSE 新帧；服务器 startedAt 保证刷新后仍显示实际等待时长。
 */
function renderLive(v, clockOnly = false) {
  const node0 = document.getElementById('live-typing');
  const l = v && !v.finished && !v.paused ? v.live : null;
  // 私密投票期间：没有公开发言，但服务端会播报"已收集几票"——
  // 那是这个阶段唯一能让玩家知道"在跑"的信号（不泄露任何目标），不能因为 live 为空就收掉。
  const vpRaw = v && !v.finished && !v.paused ? state.voteProgress : null;
  const vp = vpRaw && vpRaw.done < vpRaw.total ? vpRaw : null; // 收齐即收工，不依赖事件顺序
  window.WWConnectionState.syncLiveClock(state, !!(l || vp) && !$('#screen-game').classList.contains('hidden'), () => {
    if (!document.hidden) renderLive(state.godMode ? state.view : (state.playerView || state.view), true);
  });
  if (!l && !vp) {
    if (node0) node0.remove();
    state.liveSig = '';
    state.liveSkel = '';
    state.liveSince = null; // 下一段直播重新计时，避免沿用上一个人的秒表
    return;
  }
  const text = l ? l.text || '' : '';
  const reasoning = l ? l.reasoning || '' : '';
  const canSeeText = !!l && (!!l.public || !!state.godMode);
  const workStatus = window.WWConnectionState.liveStatus(l, canSeeText, I18N.getLocale());
  const secs = window.WWConnectionState.liveSeconds(state, l, vp && vp.at);
  const countText = vp && !l
    ? I18N.t('game.voteProgress', { ...vp, n: secs })
    : I18N.t('game.elapsed', { n: secs }) + (canSeeText && text ? ' · ' + I18N.t('game.textChars', { n: text.length }) : '')
      + (state.godMode && reasoning ? ' · ' + I18N.t('game.thinkingChars', { n: reasoning.length }) : '');
  if (clockOnly && node0) {
    const counter = node0.querySelector('.typing-count');
    if (counter) counter.textContent = countText;
    return; // A clock tick never rebuilds speech text or moves the reader's scroll position.
  }
  const sig = `${l ? l.seat : 0}|${l ? l.task : ''}|${workStatus}|${text.length}|${reasoning.length}|${state.godMode ? 1 : 0}|${secs}|${vp ? `${vp.done}/${vp.total}` : ''}`;
  if (node0 && state.liveSig === sig) return; // 内容未增长：不写 DOM
  state.liveSig = sig;
  let node = node0;
  if (!node) {
    node = el('div', 'msg typing');
    node.id = 'live-typing';
    $('#stream').appendChild(node);
  }
  // FIN-10 流式更新当前节点：骨架（谁在说/什么形态）只在一段直播开始或形态变化时重建；
  // 之后每个字块只写正文与计数两个文本节点，不重建整个气泡。
  const who = l ? seatLabel(l.seat) : '';
  const skelSig = `${l ? l.seat : 0}|${l ? l.task : ''}|${canSeeText ? 1 : 0}|${workStatus}|${state.godMode ? 1 : 0}|${vp && !l ? 1 : 0}`;
  if (state.liveSkel !== skelSig || !node.firstChild) {
    state.liveSkel = skelSig;
    if (vp && !l) {
      node.innerHTML = `<div class="meta"><span class="typing-tag">${I18N.t('game.collectVotes')}</span></div>`
        + '<div class="typing-body muted"><span class="typing-count"></span></div>';
    } else {
      const tag = workStatus;
      node.innerHTML = `<div class="meta"><span class="who">${who}</span> <span class="typing-tag">${tag}</span> <span class="typing-count"></span></div>`
        + (canSeeText
          ? '<div class="typing-body"><span class="typing-text"></span><span class="caret"></span></div>'
          : `<div class="typing-body muted">${escapeHtml(workStatus)}<span class="caret"></span></div>`)
        + (state.godMode ? '<div class="typing-reason" hidden></div>' : '');
    }
  }
  const count = node.querySelector('.typing-count');
  if (count) count.textContent = countText;
  const tag = node.querySelector('.typing-tag');
  if (tag && l) tag.textContent = workStatus;
  const tNode = node.querySelector('.typing-text');
  if (tNode) { tNode.textContent = text ? window.WWGameLocale.sourceText(text, I18N.getLocale()) : l?.public ? I18N.t('game.speechPending') : workStatus; tNode.classList.toggle('muted', !text); }
  const rNode = node.querySelector('.typing-reason');
  if (rNode) {
    if (state.godMode && reasoning) { rNode.hidden = false; rNode.textContent = `💭 ${window.WWGameLocale.sourceText(reasoning.slice(-400), I18N.getLocale())}`; }
    else rNode.hidden = true;
  }
  autoScroll();
}

/** 日切反思进度：日切边界后台整理记忆时给个可见进度（对局不会被它阻塞） */
function updateMemoryChip(v) {
  const node = $('#g-memory');
  if (!node) return;
  const m = v && v.memory;
  if (!m) { node.classList.add('hidden'); return; }
  node.classList.remove('hidden');
  node.textContent = I18N.t('game.memory', { done: m.done, total: m.total });
}

function seatLabel(seat) {
  // 默认昵称就是"N号"时避免重复显示。
  // 安全（整改 SEC-02）：昵称是用户可控输入，seatLabel 的返回值只用于 innerHTML 模板，
  // 必须在源头转义，否则一个 <img onerror=...> 昵称就是持久化 DOM XSS。
  const p = state.view?.players?.find(p => p.seat === Number(seat));
  return escapeHtml(window.WWGameLocale.seatName(seat, p?.name || state.seatNames[seat], I18N.getLocale(), p?.englishName));
}

function roleInfo(rid) { return window.WWContentLocale.role(rid, state.meta.roles[rid], I18N.getLocale()); }
function gamePlayerName(p) { return window.WWGameLocale.playerName(p, I18N.getLocale()); }

/** 牌面位置只存宿主；角色图、裁切和主题由 CardFrame.mount 一次生成。 */
function roleArtHtml() { return '<div class="role-frame-host"></div>'; }
function mountRoleArt(root, rid, width) {
  const host = root.querySelector('.role-frame-host');
  if (!host) return null;
  return window.CardFrame.mount(host, { roleId: rid, revealed: true, name: roleInfo(rid).name, locale: I18N.getLocale(), width });
}

/** 检视模式：保留现有点击/指针行为，牌面由共享渲染器绘制。 */
function openInspect(rid) {
  if (document.querySelector('.inspect-stage')) return;
  const r = window.WWContentLocale.role(rid, roleInfo(rid), I18N.getLocale());
  const stage = el('div', 'inspect-stage');
  stage.dataset.roleId = rid;
  stage.setAttribute('aria-label', I18N.t('game.inspectAria', { name: r.name }));
  const card = el('div', 'inspect-card');
  const fit = window.CardFrame.fitSize(window.CardFrame.SIZES.inspect, {
    width: window.innerWidth - 48, height: window.innerHeight - 180,
  });
  card.style.width = `${fit.width}px`;
  window.CardFrame.mount(card, { roleId: rid, revealed: true, name: r.name, locale: I18N.getLocale(), width: fit.width });
  stage.appendChild(card);
  stage.appendChild(el('div', 'inspect-desc', escapeHtml(r.short)));
  stage.appendChild(ln('div', 'inspect-hint', 'game.inspectHint'));
  stage.addEventListener('mousemove', (e) => {
    if (window.WWPresentation.reducedMotion()) return;
    const rect = card.getBoundingClientRect();
    const dx = (e.clientX - rect.left - rect.width / 2) / rect.width;
    const dy = (e.clientY - rect.top - rect.height / 2) / rect.height;
    card.style.transform = `rotateY(${(dx * 16).toFixed(2)}deg) rotateX(${(-dy * 14).toFixed(2)}deg)`;
  });
  document.body.appendChild(stage);
  const restore = window.WWPresentation.beginInspection(stage);
  stage.addEventListener('click', () => { stage.remove(); restore(); syncModalLayerState(); });
}

/* ============================================================
   角色图鉴（渲染在共享模块 web/codex.js 里，桌面与手机同一份）
   ------------------------------------------------------------
   这里只负责：挂载点、开/关这一屏、把 meta 与本局在场人数递进去。
   为什么单独一屏而不是塞进规则书弹窗（弹窗里那一版仍在，只是简表）：
   图鉴是"边玩边查"的东西 —— 左边翻牌、右边看细节，不用在弹窗里滚动找；
   对局中从齿轮菜单进来也不会盖住牌桌。
   ============================================================ */
function showScreen(id) {
  if (id !== 'screen-setup' && !desktopConfigBeforeLeave()) return false;
  if (id !== 'screen-game') window.WWConnectionState.stopLiveClock(state);
  if (id !== 'screen-game') audioUI?.leave();
  const changed = $('#' + id).classList.contains('hidden');
  if (changed) state.pageEpoch = (state.pageEpoch || 0) + 1;
  document.querySelectorAll('#app > .screen').forEach((s) => s.classList.toggle('hidden', s.id !== id));
  if (id === 'screen-game' && state.view) renderLive(state.godMode ? state.view : (state.playerView || state.view));
  if (changed) window.WWPresentation.enter($('#' + id));
  return true;
}

/** 本局在场人数：优先当前对局的板子，其次设置页选中的板子（都没有就返回空表 = 不加角标） */
function codexBoardCounts() {
  const v = state.view;
  if (v && v.board && v.board.roles) return v.board.roles;
  return state.setup.boardCounts || {};
}

function openCodex() {
  const cur = document.querySelector('#app > .screen:not(.hidden)');
  state.codexFrom = cur && cur.id !== 'screen-codex' ? cur.id : 'screen-setup';
  if (showScreen('screen-codex') === false) return;
  window.Codex.mount({
    meta: state.meta,
    mode: 'panel',
    counts: codexBoardCounts,
    onInspect: openInspect,
    onRulebook: openRulebook,
  });
}

function closeCodex() {
  showScreen(state.codexFrom || 'screen-setup');
  // 回到对局时事件流要贴回底部：中间离开过一会儿，回来后停在半空很别扭
  if (state.codexFrom === 'screen-game') autoScroll();
}

/** 用户是否停留在事件流底部附近（锚点判定，FIN-10）：在底部才自动跟随，上翻时不被拉走 */
function streamNearBottom(s) { return s.scrollHeight - s.scrollTop - s.clientHeight < 160; }

/**
 * 程序化滚底必须**瞬时**完成：#stream 带 scroll-behavior:smooth，平滑动画期间
 * "距底部距离"始终非零 —— 下一帧就会误判"用户在上翻"，跟随永久脱钩（实测 227 条误报）。
 */
function scrollBottomInstant(s) {
  if (!s) return;
  const prev = s.style.scrollBehavior;
  s.style.scrollBehavior = 'auto';
  s.scrollTop = s.scrollHeight;
  s.style.scrollBehavior = prev;
}

function autoScroll() {
  const s = $('#stream');
  if (s && streamNearBottom(s)) scrollBottomInstant(s);
}

/**
 * 追加一条流内容（FIN-10 历史阅读锚点）：
 * 用户本来就在底部 → 跟随滚到最新；上翻阅读时 → 不拉走视线，累计条数显示"有 N 条新发言"胶囊。
 */
function pushStream(node) {
  if (!node) return;
  const s = $('#stream');
  if (!s) return;
  const follow = streamNearBottom(s);
  s.appendChild(node);
  if (follow) scrollBottomInstant(s);
  else { state.newMsgCount = (state.newMsgCount || 0) + 1; showNewMsgPill(); }
}

function showNewMsgPill() {
  const pill = $('#new-msg-pill');
  if (!pill) return;
  pill.textContent = '↓ ' + I18N.t(state.newMsgCount ? 'game.newSpeech' : 'game.latest', { n: state.newMsgCount });
  pill.classList.remove('hidden');
}

function hideNewMsgPill() {
  state.newMsgCount = 0;
  const pill = $('#new-msg-pill');
  if (pill) pill.classList.add('hidden');
}

function appendSys(text) {
  pushStream(typeof text === 'function' ? ln('div', 'sysline', 'profile.text', () => ({ text: text() })) : elText('div', 'sysline', text));
}

/**
 * 推送通道状态条（P2-a）：唯一且会被更新的一个元素。
 * 原来断线时 appendSys 追加一条"已切换为轮询"，既不会被撤掉、重连成功也无从体现 ——
 * 横幅永久留在事件流里，玩家分不清"现在到底走的是推送还是轮询"。
 */
function setStreamStatus(text) {
  let n = document.getElementById('stream-status');
  if (!text) { if (n) n.remove(); return; }
  setConnDot('warn', text); // 连接/保存状态点（FIN-05 顶栏）与流内状态条同源
  if (!n) { n = el('div', 'sysline'); n.id = 'stream-status'; $('#stream').appendChild(n); }
  I18N.bind(n, 'game.pollFallback');
  autoScroll();
}

function roleChipHtml(rid) {
  const r = roleInfo(rid);
  return `<span class="role-tag" style="color:${r.color}"><span class="role-coin" data-ww-role="${rid}"></span> ${r.name}</span>`;
}

/**
 * 夜晚播报的"播放器"：服务端已把整夜的步骤**一次性**发来（播报与行动解耦，见
 * src/engine/flow.js 的 nightPhase），这里按固定间隔一条一条播，节奏与真实行动耗时无关。
 * 队列播完而夜晚还没结束（天没亮）→ 显示"等待其他玩家行动中"。
 */
// 夜间播报的间隔：用户实测反馈"播报太快了"，要求落在 10~30 秒之间并让**总播报时长不超过夜里
// 的实际行动时长**。默认板子一夜 6~8 步，12 秒/步 ≈ 72~96 秒；而一次真实的夜晚要跑 6~8 次
// 模型调用（实测整局约 28 分钟、单夜常在 2~5 分钟），所以 12 秒既够"一条条来"的仪式感，
// 又几乎不会播到天亮还没播完。要更慢就改这一个数。
const NIGHT_BROADCAST_GAP = 12000;

function clearNightWait() {
  const w = $('#night-wait');
  if (w) w.remove();
}

function showNightWait() {
  if ($('#night-wait')) return;
  const stream = $('#stream');
  const node = ln('div', 'sysline', 'game.waitNight');
  node.id = 'night-wait';
  stream.appendChild(node);
  autoScroll();
}

async function playNightBroadcast() {
  if (state.nightPlaying) return;
  const epoch = state.nightBroadcastEpoch || 0;
  state.nightPlaying = true;
  while (state.nightQueue && state.nightQueue.length) {
    const e = state.nightQueue.shift();
    state.lastNightStep = e.data; // 仅记录固定流程的播报位置，不表示真实行动进度
    clearNightWait();
    pushStream(displayGameEvent(e));
    await new Promise((r) => setTimeout(r, NIGHT_BROADCAST_GAP));
    if ((state.nightBroadcastEpoch || 0) !== epoch) return;
  }
  state.nightPlaying = false;
  // 播报结束不代表行动结束；不猜测当前在等待谁。
  if (state.nightOpen) showNightWait();
}

/**
 * 只读调试钩子（与现成的 window.__f5 同类）：给 ui-check 断言"播报是逐条播的、
 * 不是一次全出来"用。故意只读 —— 测试不许通过它改状态。
 */
window.__nightInfo = () => ({
  queue: (state.nightQueue || []).length,
  playing: !!state.nightPlaying,
  open: !!state.nightOpen,
  rendered: document.querySelectorAll('#stream .msg.event').length,
});

/**
 * 天亮时把还没播完的夜间播报立刻补齐。
 * 间隔改成 12 秒后，理论上存在"天亮了播报还没播完"的可能（真实夜晚通常 2~5 分钟，
 * 而 6~8 步 × 12 秒 ≈ 72~96 秒，所以极少触发）；一旦触发就立刻补完，
 * 宁可让补的几条排在"天亮"横幅之后，也不让夜间信息漏播或阴魂不散地一条条冒到白天。
 */
function flushNightBroadcast() {
  if (!state.nightQueue || !state.nightQueue.length) return;
  for (const e of state.nightQueue) {
    state.lastNightStep = e.data;
    pushStream(displayGameEvent(e));
  }
  state.nightQueue = [];
  clearNightWait();
}

function appendEvents(events) {
  const stream = $('#stream');
  // 先记锚点再批量追加：避免每条消息各读一次 scrollHeight（大历史导入时的布局抖动）
  const wasNearBottom = stream ? streamNearBottom(stream) && (!state.timelineReader || state.timelineReader.atLatest()) : true;
  if (window.WWTimelineReader && !state.timelineReader && (state.displayedEvents?.size || 0) + events.length > window.WWTimelineReader.THRESHOLD) {
    state.timelineReader = window.WWTimelineReader.create(stream, {
      I18N, getEvents: () => state.displayedEvents, canShow: e => window.WWTimelineReader.canShow(e, state),
      render: e => {
        const node = renderEventNode(e, true);
        if (node) { node.dataset.eventSeq = String(e.seq); window.WWPublicHistoryUI.decorateGameEvent(e, node, gameDisplayEnv()); }
        return node;
      },
      onNavigate: follow => { if (follow) hideNewMsgPill(); else { state.newMsgCount ||= 0; showNewMsgPill(); } state.timelineViewport?.remember(); },
    });
  }
  state.timelineReader?.begin(state.timelineRecovery ? !!state.timelineRecovery.anchor?.pinned : wasNearBottom);
  let added = 0;
  const batch = document.createDocumentFragment();
  const flushBatch = () => { if (batch.firstChild && stream) stream.appendChild(batch); };
  for (const e of events) {
    if (e.type === 'phase') flushBatch();
    // 夜晚步骤先入队、不直接渲染：节奏归客户端管（旧版直接渲染 → 并发后几条同时冒出来）
    if (e.type === 'night_step' && !state.timelineRecovery) {
      state.nightQueue = state.nightQueue || [];
      state.nightQueue.push(e);
      continue;
    }
    if (e.type === 'night_step' && state.timelineRecovery) state.lastNightStep = e.data;
    // 私密投票进度：不渲染成消息（会刷屏），只更新状态供 renderLive 显示"已思考 N/M"。
    // 服务端只播报计数，不含任何目标/座位 —— 这里也不许把它写进聊天流。
    if (e.type === 'vote_progress') {
      const d = e.data || {};
      state.voteProgress = d.done < d.total ? { done: d.done, total: d.total, at: Date.now() } : null;
      continue;
    }
    if (e.type === 'vote_reveal' || e.type === 'phase' || e.type === 'game_over') state.voteProgress = null;
    const node = displayGameEvent(e);
    if (node && stream) { batch.appendChild(node); added++; }
    else if (state.timelineReader?.canShow(e)) added++;
  }
  flushBatch();
  state.timelineReader?.end();
  // 追加完统一处理一次滚动/锚点（FIN-10）：在底部才跟随，上翻时只累计"新发言"条数
  if (added && stream) {
    if (state.timelineRecovery) { /* Restore the reading anchor after the complete snapshot. */ }
    else if (wasNearBottom) scrollBottomInstant(stream);
    else { state.newMsgCount = (state.newMsgCount || 0) + added; showNewMsgPill(); }
  }
  if (state.nightQueue && state.nightQueue.length) playNightBroadcast();
  if (window.WWTimelineReader && !state.timelineViewport) state.timelineViewport = window.WWTimelineReader.watchViewport(stream, {
    isFollowing: () => streamNearBottom(stream) && (!state.timelineReader || state.timelineReader.atLatest()),
    onRestore: follow => { if (follow) hideNewMsgPill(); else showNewMsgPill(); },
  });
  state.timelineViewport?.remember();
}

function displayGameEvent(e) {
  if (!state.displayedEvents) state.displayedEvents = new Map();
  if (Number.isSafeInteger(e.seq)) state.displayedEvents.set(e.seq, e);
  if (state.timelineReader) {
    // Only these event types have presentation side effects; paging must never replay them.
    if (e.type === 'phase' || e.type === 'vote_reveal') renderEventNode(e);
    if (!state.timelineReader.inBatch() && state.timelineReader.canShow(e) && (!streamNearBottom($('#stream')) || !state.timelineReader.atLatest())) {
      state.newMsgCount = (state.newMsgCount || 0) + 1; showNewMsgPill();
    }
    state.timelineReader.changed(); return null;
  }
  const node = renderEventNode(e);
  if (node && Number.isSafeInteger(e.seq)) node.dataset.eventSeq = String(e.seq);
  if (node && (state.view?.publicDisplays?.[e.seq] || state.view?.privateDisplays?.[e.seq])) window.WWPublicHistoryUI.decorateGameEvent(e, node, gameDisplayEnv());
  return node;
}

function renderEventNode(e, repaint = false) {
  const d = e.data || {};
  const priv = Array.isArray(e.visibleTo);
  if (priv && !state.godMode && state.view?.me && !state.roleRevealed && !state.view.finished) return null;
  const isMine = (ev) => state.view && state.view.me && ev.actor === state.view.me.seat;
  if (I18N.getLang() === 'en') {
    // Keep the existing presentation side effects; only the displayed event text changes.
    if (e.type === 'phase' && !repaint) {
      state.nightOpen = window.WWPhaseLabel.isNightEvent(e);
      if (!state.nightOpen) { clearNightWait(); flushNightBroadcast(); }
      state.voteTally = {};
      if (state.lastView) updateSeats(state.lastView);
    }
    if (e.type === 'vote_reveal' && !repaint) {
      state.voteTally = Object.assign({}, d.tally || {});
      if (state.lastView) setTimeout(() => { if (state.lastView) updateSeats(state.lastView); }, 0);
    }
    const text = window.WWGameLocale.event({ ...(state.view || {}), roles: state.meta.roles }, e, I18N.getLocale());
    if (text === null) return null;
    const cls = e.type === 'phase' || e.type === 'game_over' ? `banner ${state.nightOpen && e.type === 'phase' || d.winner === 'wolf' ? 'night' : ''}`
      : e.type === 'system' && state.view?.privateDisplays?.[e.seq] ? 'msg private'
        : e.type === 'system' || e.type === 'ai_status' || e.type === 'direction' ? 'sysline' : `msg ${priv || e.visibleTo === 'god' ? 'private' : 'event'}`;
    const node = el('div', cls);
    if (e.type === 'speech' || e.type === 'wolf_propose' || e.type === 'ai_reasoning') {
      const context = { wolf: 'Wolf chat', lastwords: 'Last words', sheriff: 'Campaign', pk: 'Runoff' }[d.context || (e.type === 'wolf_propose' ? 'wolf' : '')] || '';
      const player = state.view?.players?.find(p => p.seat === e.actor);
      node.appendChild(elText('div', 'meta', window.WWGameLocale.seatName(e.actor, player?.name, I18N.getLocale(), player?.englishName) + (context ? ' · ' + context : e.type === 'ai_reasoning' ? ' · Private reasoning' : '')));
    }
    if (e.type === 'system' && state.view?.privateDisplays?.[e.seq]) node.appendChild(ln('div', 'meta', 'history.privateRecord'));
    node.appendChild(elText('div', 'game-event-body', e.type === 'ai_reasoning' ? window.WWGameLocale.sourceText(d.text, I18N.getLocale()) : text));
    if (e.type === 'wolf_propose' && d.target) node.appendChild(elText('div', 'hint', `Suggested attack: Seat ${d.target}`));
    return node;
  }
  switch (e.type) {
    case 'phase': {
      const night = window.WWPhaseLabel.isNightEvent(e);
      // nightOpen 决定"夜晚播报播完后要不要显示等待其他玩家行动中"（天一亮就该收掉）
      if (!repaint) {
        state.nightOpen = night;
        if (!night) { clearNightWait(); flushNightBroadcast(); }
        state.voteTally = {}; // Phase side effects never run again during display-only repaint.
        if (state.lastView) updateSeats(state.lastView);
      }
      return el('div', `banner ${night ? 'night' : ''}`, d.title || '');
    }
    case 'night_step': {
      const icons = { admirer: '💗', guard: '🛡️', dreamer: '🌙', wolf: '🐺', wolfbeauty: '💃', seer: '🔮', witch: '⚗️', crow: '🐦' };
      return el('div', 'msg event', `🕯 ${icons[d.step] || ''} ${escapeHtml(window.WWGameLocale.nightSequence(d, I18N.getLocale()))}`);
    }
    case 'system':
      // 安全（SEC-02）：system 事件文本可能透传服务端消息，一律按文本转义
      return d.title ? el('div', 'sysline', `【${escapeHtml(d.title)}】${escapeHtml(e.text || '')}`) : el('div', 'sysline', escapeHtml(e.text || d.text || ''));
    case 'deaths': {
      const deaths = d.deaths || [];
      const rules = state.view && state.view.rules;
      const showCause = !rules || rules.revealOnDeath !== false; // 暗牌局只报死亡不报死因
      const text = deaths.length
        ? `天亮了。昨夜死亡：${deaths.map((x) => `${x.seat}号${showCause ? `（${causeLabel(x.cause)}）` : ''}`).join('、')}。`
        : '天亮了。昨夜是平安夜，无人死亡。';
      return el('div', `msg event ${deaths.length ? 'red' : 'green'}`, text);
    }
    case 'speech': {
      const tag = { wolf: '🔒 狼聊', lastwords: '🕯 遗言', sheriff: '🎩 警上', pk: '⚔️ PK' }[d.context] || '';
      const mine = state.view && state.view.me && e.actor === state.view.me.seat;
      const m = el('div', `msg ${d.context === 'wolf' ? 'wolf' : ''} ${priv ? 'private' : ''} ${mine ? 'right' : ''}`);
      m.appendChild(el('div', 'meta', `<span class="who">${seatLabel(e.actor)}</span> ${tag}`));
      m.appendChild(el('div', 'game-event-body', escapeHtml(d.text || '')));
      return m;
    }
    case 'role_reveal':
      return el('div', 'msg event', `${seatLabel(d.seat)} 的身份是 ${roleChipHtml(d.role)}`);
    case 'vote_reveal': {
      const detail = (d.votes || []).map((v) => `${v.seat}→${v.target || '弃'}${v.weight !== 1 ? `<small>×${v.weight}</small>` : ''}`).join('，');
      const tally = Object.entries(d.tally || {}).map(([s, n]) => `${s === '0' ? '弃票' : s + '号'}:${n}票`).join('，');
      const curse = d.curseBonus && Object.keys(d.curseBonus).length
        ? `（🐦 ${Object.entries(d.curseBonus).map(([s, bonus]) => s + '号 +' + bonus + '票').join('、')}，乌鸦诅咒）` : '';
      // 票数同时挂到圆桌上（座位角标 + 圆心合计）：亮票那一下直接"看得见"，不用回滚日志数
      if (!repaint) {
        state.voteTally = Object.assign({}, d.tally || {});
        if (state.lastView) setTimeout(() => { if (state.lastView) updateSeats(state.lastView); }, 0);
      }
      return el('div', 'msg event', `🗳 亮票：${detail}<br><span class="hint">${tally}${curse}</span>`);
    }
    case 'sheriff_run':
      return d.run ? el('div', 'msg event', `🎩 ${seatLabel(e.actor)} 举手，上警竞选警长！`) : null;
    case 'sheriff_elected':
      return el('div', 'msg event green', `🎩 ${seatLabel(d.seat)} 当选警长！`);
    case 'sheriff_none':
      return el('div', 'msg event', '本局没有产生警长。');
    case 'duel':
      return el('div', 'msg event red', `⚔️ ${seatLabel(e.actor)}（骑士）翻牌发起决斗，指定 ${seatLabel(d.target)}！`);
    case 'explode':
      return el('div', 'msg event red', `💥 ${seatLabel(e.actor)} 自爆（狼人）${d.target ? `，带走了 ${seatLabel(d.target)}` : '，天黑了'}！`);
    case 'shoot':
      return d.target ? el('div', 'msg event red', `🔫 ${seatLabel(e.actor)} 开枪带走了 ${seatLabel(d.target)}！`)
        : el('div', 'msg event', `🔫 ${seatLabel(e.actor)} 没有开枪。`);
    case 'idiot_save':
      return el('div', 'msg event', `🃏 ${seatLabel(d.seat)} 是白痴，翻牌免疫放逐（之后不可投票）。`);
    case 'direction':
      return el('div', 'sysline', `${seatLabel(d.by)}（警长）决定从 ${d.startSeat}号 开始${d.direction === 'cw' ? '顺时针' : '逆时针'}发言`);
    case 'game_over': {
      if (d.winner === 'none') {
        const b = el('div', 'banner', `⏹ ${escapeHtml(d.reason || '对局已终止')}`);
        b.style.fontSize = '15px';
        return b;
      }
      const draw = d.winner === 'draw';
      const good = d.winner === 'good';
      const wrap = el('div');
      const b = el('div', `banner ${draw || good ? '' : 'night'}`, draw ? '🤝 平局（未分胜负）' : good ? '🎉 好人阵营获胜！' : '🐺 狼人阵营获胜！');
      b.style.fontSize = '16px';
      wrap.appendChild(b);
      const score = state.view && state.view.score;
      if (score && score.title) {
        const m = el('div', 'msg event', `🏆 ${escapeHtml(score.title)}`);
        const detail = score.rows.slice(0, 3).map((r) => `${r.seat}号 ${r.score}分`).join('，');
        m.appendChild(el('div', 'hint', `前三：${detail}`));
        wrap.appendChild(m);
      }
      return wrap;
    }
    // ---- 私密事件（只出现在自己/上帝视野；上帝视角按行动者显示） ----
    case 'deal': {
      const r = roleInfo(d.role);
      const mine = isMine(e);
      return el('div', 'msg private', `${mine ? '🔒 你的身份牌' : `🔒 ${seatLabel(d.seat || e.actor)} 的身份牌`}：${roleChipHtml(d.role)}<div class="hint" style="margin-top:4px">${r.short}</div>`);
    }
    case 'teammates': {
      const who = isMine(e) ? '你的' : `${seatLabel(e.actor)} 的`;
      return el('div', 'msg private wolf', `🔒 ${who}狼队：${(d.seats || []).map((s) => seatLabel(s)).join('、') || '无'}`);
    }
    case 'wolf_propose': {
      const suggest = d.target ? `（建议刀 ${d.target} 号）` : '';
      return el('div', 'msg private wolf', `🔒 ${seatLabel(e.actor)}${d.human ? '（你）' : ''}：${escapeHtml(d.text || '')}<span class="hint">${suggest}</span>`);
    }
    case 'wolf_kill_vote':
      return el('div', 'msg private wolf', `🔒 ${seatLabel(e.actor)} 投刀：${d.target ? seatLabel(d.target) : '空刀'}`);
    case 'wolf_kill':
      return el('div', 'msg private wolf', `🔒 狼队决定今晚袭击 ${d.target ? seatLabel(d.target) : '无人（空刀）'}`);
    case 'seer_check': {
      const who = isMine(e) ? '你' : seatLabel(e.actor);
      return el('div', 'msg private', `🔒 ${who}查验 ${seatLabel(d.target)}：${d.isWolf ? '🐺 狼人' : '✅ 好人'}`);
    }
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
    case 'witch_info': {
      const who = isMine(e) ? '今晚被袭击的是' : `${seatLabel(e.actor)}（女巫）得知被袭击的是`;
      return el('div', 'msg private', `🔒 ${who}：${d.killTarget ? seatLabel(d.killTarget) : '无人（空刀）'}`);
    }
    case 'witch_action': {
      const who = isMine(e) ? '用药' : `${seatLabel(e.actor)} 用药`;
      return el('div', 'msg private', `🔒 ${who}：${d.antidote ? `解药→${seatLabel(d.killTarget)}；` : ''}${d.poison ? `毒药→${seatLabel(d.poison)}` : ''}${!d.antidote && !d.poison ? '空过' : ''}`);
    }
    case 'night_guard': {
      const who = isMine(e) ? '你守护了' : `${seatLabel(e.actor)} 守护了`;
      return el('div', 'msg private', `🔒 ${who} ${d.target ? seatLabel(d.target) : '无人（空守）'}`);
    }
    case 'night_dream': {
      const who = isMine(e) ? '你摄梦了' : `${seatLabel(e.actor)}（摄梦人）摄梦了`;
      const warn = d.consecutive ? ' ⚠️ 连续两晚摄梦，他今夜将死亡' : '';
      return el('div', 'msg private', `🔒 ${who} ${seatLabel(d.target)}（梦游者当夜免疫刀/毒）${warn}`);
    }
    case 'wolfbeauty_charm': {
      const who = isMine(e) ? '你魅惑了' : `${seatLabel(e.actor)}（狼美人）魅惑了`;
      return el('div', 'msg private', `🔒 ${who} ${seatLabel(d.target)}`);
    }
    case 'crow_curse': {
      const who = isMine(e) ? '你诅咒了' : `${seatLabel(e.actor)}（乌鸦）诅咒了`;
      return el('div', 'msg private', `🔒 ${who} ${seatLabel(d.target)}（明日放逐投票 +${d.voteBonus ?? state.view?.rules?.crowVoteBonus ?? 0.5} 票）`);
    }
    case 'admirer_crush': {
      const who = isMine(e) ? '你暗恋上了' : `${seatLabel(e.actor)}（暗恋者）暗恋上了`;
      return el('div', 'msg private', `🔒 ${who} ${seatLabel(d.target)}（胜负阵营终身绑定）`);
    }
    case 'vote_cast': {
      const who = isMine(e) ? '你' : seatLabel(e.actor);
      return el('div', 'msg private', `🔒 ${who}投给了 ${d.target ? seatLabel(d.target) : '弃票'}`);
    }
    case 'ai_reasoning': {
      const text = (d.text || '').slice(0, 900);
      return el('div', 'msg private', `💭 ${seatLabel(e.actor)} 的内心独白（${escapeHtml(d.task || '')}）<div class="hint" style="margin-top:4px;white-space:pre-wrap">${escapeHtml(text)}${(d.text || '').length > 900 ? '…' : ''}</div>`);
    }
    case 'ai_status':
      return elText('div', 'sysline', e.data?.message || '模型响应异常，本次已使用规则兜底行动。');
    case 'ai_thinking':
    case 'await_input':
    case 'llm_error':
      return null;
    default:
      return e.text ? elText('div', 'sysline', e.text) : null;
  }
}

function causeLabel(cause) {
  return { wolf_kill: '被袭击', poison: '被毒杀', vote_out: '被放逐', shot: '被枪带走', explode_self: '自爆', explode_target: '被自爆带走', dream: '被连摄而亡', dream_follow: '梦随出局', charm_follow: '殉情出局', duel_win: '被决斗出局', duel_fail: '决斗谢罪' }[cause] || cause;
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

/** 阶段 → 氛围配色（body[data-phase]）。CSS 据此切换天空/月亮/提示色。
 *  这是**功能指示**而不只是装饰：白天暖、夜晚冷、投票血红，玩家不必读文字就知道现在是什么阶段。 */
const PHASE_AMBIENT = {
  night: 'night', dawn: 'day', day: 'day', vote: 'vote', pk: 'vote',
  sheriff: 'vote', night_action: 'night', dusk: 'dusk', over: 'dusk',
};

function updateHeader(v) {
  if (state.game) state.game = window.SessionModel.withView(state.game, v);
  renderTopbarIdentity();
  const phase = window.WWGameLocale.phaseHeader(v, I18N.getLocale(), { roleRevealed: state.roleRevealed, oldLabels: PHASE_LABEL });
  $('#g-day').textContent = I18N.t('game.day', { n: v.day });
  $('#g-phase').textContent = phase;
  const lead = $('#ng-game-headline');
  const leadPhase = $('#ng-game-phase');
  const leadAlive = $('#ng-game-alive');
  const leadCaption = $('#ng-game-caption');
  if (lead) {
    lead.textContent = phase;
    leadPhase.textContent = I18N.t('game.day', { n: v.day });
    leadAlive.textContent = `${I18N.t('game.aliveLabel')} ${(v.players || []).filter((player) => player.alive).length} / ${(v.players || []).length}`;
    leadCaption.textContent = I18N.t('game.aliveCount', { n: (v.players || []).length });
  }
  document.body.dataset.phase = PHASE_AMBIENT[v.phase] || 'dusk';
  // 天数牌下沿的 DAY/NIGHT：与氛围同源，避免"画面是白天、文字说夜晚"的自相矛盾
  const kick = $('#g-day-kicker');
  if (kick) {
    const night = document.body.dataset.phase === 'night';
    kick.textContent = v.finished ? I18N.t('game.finished') : v.day === 0 ? 'SETUP' : (night ? 'NIGHT' : 'DAY');
  }
  // God scope remains explicit even when tools are hidden and the player has a role.
  $('#g-me').hidden = !state.godMode;
  $('#g-me').textContent = state.godMode ? I18N.t('game.godView') : '';
  // 存活计：剩 3 人以下变红闪（那是"要收尾了"的强信号）
  const meter = $('#g-alive');
  if (meter && Array.isArray(v.players)) {
    const alive = v.players.filter((p) => p.alive).length;
    meter.innerHTML = `${I18N.t('game.aliveLabel')} <b>${alive}</b> / ${v.players.length}`;
    meter.classList.toggle('low', alive <= 3);
  }
}

/**
 * 座位渲染（FIN-10 增量化）：以 seat 为 key 复用节点。
 * 结构签名（人数/我的座位/视角）变化才全量重建（换局/人数变化兜底）；
 * 其余更新逐座位算签名打补丁 —— 发言字块、直播帧绝不清空重建全部座位，
 * 未变化的座位节点保持同一引用（头像 <img> 不重复创建，不再每帧重排）。
 */
function updateSeats(v) {
  const noteCount = Object.keys(state.anno.seats || {}).length;
  const notesButton = $('#btn-notes');
  notesButton.dataset.count = String(noteCount);
  notesButton.setAttribute('aria-label', I18N.t('game.notesCount', { n: noteCount }));
  const box = $('#seats');
  if (!box || !Array.isArray(v.players)) return;
  const mySeat = v.me ? v.me.seat : 0;
  // 同步上帝面板的座位下拉（AI 座位）
  const godSel = $('#god-seat');
  const godKey = `${I18N.getLocale()}|${v.players.map(p => `${p.seat}:${gamePlayerName(p)}:${p.isHuman}`).join('|')}`;
  if (state.godMode && godSel && godSel.dataset.count !== godKey) {
    const selectedSeat = godSel.value;
    godSel.dataset.count = godKey;
    godSel.innerHTML = '';
    for (const p of v.players) {
      if (p.isHuman) continue;
      // 安全（SEC-02）：昵称用户可控，option 文本也要转义
      godSel.appendChild(elText('option', null, window.WWGameLocale.seatName(p.seat, p.name, I18N.getLocale(), p.englishName))).value = p.seat;
    }
    if ([...godSel.options].some(option => option.value === selectedSeat)) godSel.value = selectedSeat;
  }
  state.lastView = v;
  const structKey = `${v.players.length}|${mySeat}|${state.godMode ? 1 : 0}`;
  if (structKey !== state.seatStructKey || !state.seatNodes.size) buildSeatStructure(v, structKey);
  updateRingCore(v);
  const liveSeat = v.live && v.live.seat ? Number(v.live.seat) : 0;
  const ctx = {
    mySeat, liveSeat,
    me: v.me || null,
    n: v.players.length || 1,
    tally: state.voteTally || {},
    portraits: window.AICast ? window.AICast.assignPortraits(v.players) : new Map(),
  };
  v.players.forEach((p, i) => {
    patchSeatNode(state.seatNodes.get(p.seat), p, i, ctx);
    patchSeatRow(state.seatListNodes.get(p.seat), p, i, ctx);
  });
}

/** 结构变化时的全量重建（人数变化 / 换局 / 视角切换）：一次搭好骨架，之后只打补丁 */
function buildSeatStructure(v, structKey) {
  state.seatStructKey = structKey;
  state.seatNodes = new Map();
  state.seatListNodes = new Map();
  const box = $('#seats');
  box.innerHTML = '';
  const list = $('#seats-list');
  if (list) list.innerHTML = '';
  // 布局：座位按椭圆均分，坐标在 JS 里算好写成 --x/--y（百分比）。
  // 为什么不用 CSS 的 sin()/cos()：部分 WebView 没有这两个函数，退化后所有座位会叠在圆心。
  const ring = el('div', 'ring-stage');
  ring.appendChild(ringSvg());
  const core = el('div', 'ring-core');
  core.id = 'ring-core';
  ring.appendChild(core);
  const n = v.players.length || 1;
  const portraits = window.AICast ? window.AICast.assignPortraits(v.players) : new Map();
  v.players.forEach((p, i) => {
    // -90° 起（正上方），顺时针铺开；半径按人数微调（人越多越贴边，避免互相压住）
    const ang = (-90 + (360 / n) * i) * Math.PI / 180;
    const rad = n > 10 ? 43 : 40;
    const s = el('div', 'seat');
    s.dataset.seat = p.seat;
    s.style.setProperty('--x', `${(Math.cos(ang) * rad).toFixed(2)}%`);
    s.style.setProperty('--y', `${(Math.sin(ang) * rad).toFixed(2)}%`);
    s.tabIndex = 0; // 键盘选目标（V07）：Enter/Space 与点击同一入口 selectTarget
    s.setAttribute('role', 'button');
    const snum = el('span', 'snum');
    snum.appendChild(elText('span', 'seat-index', String(p.seat)));
    const bSheriff = el('span', 'badge badge-sheriff hidden', '👑');
    I18N.bind(bSheriff, 'game.sheriff', null, 'title');
    const bLost = el('span', 'badge badge-lost hidden', '🚫');
    I18N.bind(bLost, 'game.lostVote', null, 'title');
    const roleChip = el('span', 'role-chip role-live hidden');
    const votes = el('span', 'votecount hidden');
    snum.append(bSheriff, bLost, roleChip, votes);
    // 肖像只在结构重建/改名时创建一次（decorate 会 <img> 前插，逐帧调用会反复重建图片）
    if (window.AICast) window.AICast.decorate(snum, portraits.get(p.seat));
    const sname = el('span', 'sname');
    // 身份标注（NOTE-03）：常显入口（不能只在 hover 出现——计划 §4.3），与目标选择是兄弟节点
    const tagBtn = el('button', 'btn small ghost tag-btn', ico('tag'));
    const tagIcon = tagBtn.querySelector('svg.ww-icon');
    if (tagIcon) I18N.bind(tagIcon, 'icons.tag', null, 'aria-label');
    tagBtn.type = 'button';
    I18N.bind(tagBtn, 'game.editNoteTitle', null, 'title');
    I18N.bind(tagBtn, 'game.seatNote', { seat: p.seat }, 'aria-label');
    tagBtn.addEventListener('click', (ev) => { ev.stopPropagation(); openTagModal(p.seat); });
    const tagChip = el('span', 'role-chip tag-chip hidden');
    s.append(snum, sname, tagBtn, tagChip);
    // 点座位 = 选目标（selectTarget 自带候选范围校验：非选目标阶段是无害 no-op）
    s.addEventListener('click', () => selectTarget(p.seat));
    s.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !isComposing(e)) { e.preventDefault(); selectTarget(p.seat); }
    });
    ring.appendChild(s);
    state.seatNodes.set(p.seat, s);
    // ---- 列表视图行（与圆桌共用数据与选择状态；整行宽 ≥64×72，是合规的目标区） ----
    const row = el('div', 'seat-row');
    row.dataset.seat = p.seat;
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    const rnum = el('span', 'row-num');
    rnum.appendChild(elText('span', 'seat-index', String(p.seat)));
    const rrole = el('span', 'role-chip role-live hidden');
    rnum.appendChild(rrole);
    // The list is the default desktop view, so it must carry the same portraits as the ring.
    if (window.AICast) window.AICast.decorate(rnum, portraits.get(p.seat));
    const rmain = el('div', 'row-main');
    const rname = el('span', 'row-name');
    const rmeta = el('span', 'row-meta hint');
    rmain.append(rname, rmeta);
    const rvotes = el('span', 'votecount hidden');
    const rtag = el('button', 'btn small ghost tag-btn', ico('tag'));
    const rowTagIcon = rtag.querySelector('svg.ww-icon');
    if (rowTagIcon) I18N.bind(rowTagIcon, 'icons.tag', null, 'aria-label');
    rtag.type = 'button';
    I18N.bind(rtag, 'game.editNoteTitle', null, 'title');
    I18N.bind(rtag, 'game.seatNote', { seat: p.seat }, 'aria-label');
    rtag.addEventListener('click', (ev) => { ev.stopPropagation(); openTagModal(p.seat); });
    const rsum = el('span', 'role-chip tag-chip hidden');
    row.append(rnum, rmain, rvotes, rtag, rsum);
    row.addEventListener('click', () => selectTarget(p.seat));
    row.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !isComposing(e)) { e.preventDefault(); selectTarget(p.seat); }
    });
    if (list) list.appendChild(row);
    state.seatListNodes.set(p.seat, row);
  });
  box.appendChild(ring);
}

/** 圆心阶段牌：天数/阶段/存活/正在行动/亮票票数（内容签名不变则不动 DOM） */
function updateRingCore(v) {
  const core = document.getElementById('ring-core');
  if (!core) return;
  const liveSeat = v.live && v.live.seat ? Number(v.live.seat) : 0;
  const aliveNow = v.players.filter((p) => p.alive).length;
  const tally = state.voteTally || {};
  const voteChips = Object.entries(tally)
    .filter(([, k]) => k > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([s, k]) => `<span>${s === '0' ? I18N.t('game.abstain') : I18N.t('game.seatOnly', { seat: s })} ${k}</span>`);
  const liveWho = liveSeat ? `${seatLabel(liveSeat)} · ${I18N.t('game.acting')}` : '';
  const sig = `${I18N.getLocale()}|${v.day}|${v.phase}|${aliveNow}|${v.players.length}|${liveWho}|${voteChips.join('')}`;
  if (core.dataset.sig === sig) return;
  core.dataset.sig = sig;
  core.innerHTML = `<div class="rc-phase">${I18N.t('game.day', { n: v.day })}</div>`
    + `<div class="rc-sub">${escapeHtml(window.WWContentLocale.phase(v.phase, PHASE_LABEL, I18N.getLocale()))} · ${I18N.t('game.aliveLabel')} ${aliveNow}/${v.players.length}</div>`
    + (liveWho ? `<div class="rc-live">${liveWho}</div>` : '')
    + (voteChips.length ? `<div class="rc-vote">${voteChips.join('')}</div>` : '');
}

/** 逐座位补丁：签名没变就零 DOM 写入；变了只改类别/文本/徽记，不重建节点 */
function patchSeatNode(node, p, i, ctx) {
  if (!node) return;
  const canPick = actionState.needTarget && actionState.candidates.includes(p.seat);
  // 身份标注入口（NOTE-03）：本人视角且座位未公开、未出局、不是自己
  const taggable = !!(ctx.me && !state.godMode && p.alive && !p.revealed && p.seat !== ctx.me.seat);
  const meSeat = ctx.mySeat || 0;
  const info = p.role && (p.seat !== meSeat || state.roleRevealed || state.view?.finished) ? roleInfo(p.role) : null;
  const sum = !p.role ? seatTagSummary(p.seat) : null;
  const votes = ctx.tally[p.seat];
  const sig = [I18N.getLocale(), state.roleRevealed, p.englishName || '', p.name, p.alive ? 1 : 0, p.isSheriff ? 1 : 0, p.lostVote ? 1 : 0, info?.id || '',
    votes || 0, ctx.liveSeat === p.seat ? 1 : 0, canPick ? 1 : 0,
    canPick && actionState.target === p.seat ? 1 : 0, taggable ? 1 : 0, i, sum || '', info ? info.id : ''].join('|');
  if (node.dataset.sig === sig) return;
  node.dataset.sig = sig;
  node.classList.toggle('dead', !p.alive);
  node.classList.toggle('mine', p.seat === meSeat);
  node.classList.toggle('sheriff', !!p.isSheriff);
  node.classList.toggle('speaking', !!ctx.liveSeat && ctx.liveSeat === p.seat);
  node.classList.toggle('targetable', canPick);
  node.classList.toggle('picked', canPick && actionState.target === p.seat);
  // 顺序/人数变化时同步圆桌坐标（补丁路径也要能落位，不必整桌重建）
  if (node.dataset.idx !== String(i)) {
    node.dataset.idx = String(i);
    const n = ctx.n || 1;
    const ang = (-90 + (360 / n) * i) * Math.PI / 180;
    const rad = n > 10 ? 43 : 40;
    node.style.setProperty('--x', `${(Math.cos(ang) * rad).toFixed(2)}%`);
    node.style.setProperty('--y', `${(Math.sin(ang) * rad).toFixed(2)}%`);
  }
  const snum = node.querySelector('.snum');
  if (snum) {
    // 已知身份：头像圆染阵营色 + 右下角徽记
    if (info) snum.style.setProperty('border-color', info.color); else snum.style.removeProperty('border-color');
    const idx = snum.querySelector('.seat-index');
    if (idx) idx.textContent = p.seat;
    const bS = snum.querySelector('.badge-sheriff');
    if (bS) bS.classList.toggle('hidden', !p.isSheriff);
    const bL = snum.querySelector('.badge-lost');
    if (bL) bL.classList.toggle('hidden', !p.lostVote);
    const rc = snum.querySelector('.role-live');
    if (rc) {
      rc.classList.toggle('hidden', !info);
      if (info) { rc.textContent = info.emoji; rc.style.setProperty('color', info.color); rc.title = `${info.emoji}${info.name}`; }
    }
    const vt = snum.querySelector('.votecount');
    if (vt) { vt.classList.toggle('hidden', !votes); vt.textContent = votes ? String(votes) : ''; }
    // 肖像按名字绑定：名字变了才重画，避免逐帧重建 <img>
    const portrait = ctx.portraits ? ctx.portraits.get(p.seat) : null;
    if (window.AICast && portrait && snum.dataset.portrait !== portrait.id) {
      const old = snum.querySelector('.ai-portrait');
      if (old) old.remove();
      snum.classList.remove('portrait-ready');
      window.AICast.decorate(snum, portrait);
    }
  }
  const sname = node.querySelector('.sname');
  if (sname) sname.textContent = `${gamePlayerName(p)}${p.seat === meSeat ? I18N.t('game.youSuffix') : ''}`;
  const tb = node.querySelector('.tag-btn');
  if (tb) tb.classList.toggle('hidden', !taggable);
  const tc = node.querySelector('.tag-chip');
  if (tc) {
    tc.classList.toggle('hidden', !sum);
    if (sum) { tc.innerHTML = ico('tag') + escapeHtml(sum); tc.title = I18N.t('game.noteSummary'); }
  }
  node.title = [window.WWGameLocale.seatName(p.seat, p.name, I18N.getLocale(), p.englishName), !p.alive && I18N.t('game.dead'), p.isSheriff && I18N.t('game.sheriff'), info?.name, canPick && I18N.t('game.pickTargetTitle')].filter(Boolean).join(' · ');
}

/** 列表行补丁：与圆桌同一份签名逻辑（共用选择状态），两视图互为镜像 */
function patchSeatRow(row, p, i, ctx) {
  if (!row) return;
  const canPick = actionState.needTarget && actionState.candidates.includes(p.seat);
  const taggable = !!(ctx.me && !state.godMode && p.alive && !p.revealed && p.seat !== ctx.me.seat);
  const meSeat = ctx.mySeat || 0;
  const info = p.role && (p.seat !== meSeat || state.roleRevealed || state.view?.finished) ? roleInfo(p.role) : null;
  const sum = !p.role ? seatTagSummary(p.seat) : null;
  const votes = ctx.tally[p.seat];
  const sig = ['r', I18N.getLocale(), state.roleRevealed, p.englishName || '', p.name, p.alive ? 1 : 0, p.isSheriff ? 1 : 0, p.lostVote ? 1 : 0, info?.id || '',
    votes || 0, ctx.liveSeat === p.seat ? 1 : 0, canPick ? 1 : 0,
    canPick && actionState.target === p.seat ? 1 : 0, taggable ? 1 : 0, sum || '', info ? info.id : ''].join('|');
  if (row.dataset.sig === sig) return;
  row.dataset.sig = sig;
  row.classList.toggle('dead', !p.alive);
  row.classList.toggle('mine', p.seat === meSeat);
  row.classList.toggle('speaking', !!ctx.liveSeat && ctx.liveSeat === p.seat);
  row.classList.toggle('targetable', canPick);
  row.classList.toggle('picked', canPick && actionState.target === p.seat);
  const rnum = row.querySelector('.row-num');
  if (rnum) {
    const idx = rnum.querySelector('.seat-index');
    if (idx) idx.textContent = p.seat;
    if (info) rnum.style.setProperty('border-color', info.color); else rnum.style.removeProperty('border-color');
    const rc = rnum.querySelector('.role-live');
    if (rc) {
      rc.classList.toggle('hidden', !info);
      if (info) { rc.textContent = info.emoji; rc.style.setProperty('color', info.color); rc.title = `${info.emoji}${info.name}`; }
    }
    const portrait = ctx.portraits ? ctx.portraits.get(p.seat) : null;
    if (window.AICast && portrait && rnum.dataset.portrait !== portrait.id) {
      const old = rnum.querySelector('.ai-portrait');
      if (old) old.remove();
      rnum.classList.remove('portrait-ready');
      window.AICast.decorate(rnum, portrait);
    }
  }
  const rname = row.querySelector('.row-name');
  if (rname) rname.textContent = `${gamePlayerName(p)}${p.seat === meSeat ? I18N.t('game.youSuffix') : ''}`;
  const rmeta = row.querySelector('.row-meta');
  if (rmeta) {
    const bits = [];
    if (!p.alive) bits.push(I18N.t('game.dead'));
    if (p.isSheriff) bits.push(I18N.t('game.sheriff'));
    if (p.lostVote) bits.push(I18N.t('game.lostVote'));
    if (info) bits.push(`${info.emoji} ${info.name}`);
    if (ctx.liveSeat === p.seat) bits.push(I18N.t('game.acting'));
    rmeta.textContent = bits.join(' · ');
  }
  const rv = row.querySelector('.votecount');
  if (rv) { rv.classList.toggle('hidden', !votes); rv.textContent = votes ? String(votes) : ''; }
  const rtb = row.querySelector('.tag-btn');
  if (rtb) {
    const taggable = !!(ctx.me && !state.godMode && p.alive && !p.revealed && p.seat !== ctx.me.seat);
    rtb.classList.toggle('hidden', !taggable);
  }
  const rsum = row.querySelector('.tag-chip');
  if (rsum) {
    rsum.classList.toggle('hidden', !sum);
    if (sum) { rsum.innerHTML = ico('tag') + escapeHtml(sum); rsum.title = I18N.t('game.noteSummary'); }
  }
  row.title = [window.WWGameLocale.seatName(p.seat, p.name, I18N.getLocale(), p.englishName), !p.alive && I18N.t('game.dead'), p.isSheriff && I18N.t('game.sheriff'), info?.name, canPick && I18N.t('game.pickTargetTitle')].filter(Boolean).join(' · ');
}

/** 桌沿内侧的刻度盘（纯装饰）。
 *  半径必须落在**圆心牌之外、座位之内**：座位圆心在 43%，圆心牌约占 23%，
 *  所以刻度取 30~33%。早先画在 42~44.5% 时，72 根刻线正好穿过每个头像和名字，整张桌子很脏。 */
function ringSvg() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'ring-line');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 72; i++) {
    const a = (i * 5) * Math.PI / 180;
    const r1 = 33, r2 = i % 6 === 0 ? 30.5 : 32; // 每 30° 一根长刻线，其余短刻线
    const ln = document.createElementNS(NS, 'line');
    ln.setAttribute('x1', (50 + Math.cos(a) * r1).toFixed(2));
    ln.setAttribute('y1', (50 + Math.sin(a) * r1).toFixed(2));
    ln.setAttribute('x2', (50 + Math.cos(a) * r2).toFixed(2));
    ln.setAttribute('y2', (50 + Math.sin(a) * r2).toFixed(2));
    ln.setAttribute('stroke', i % 6 === 0 ? 'rgba(216,178,95,.3)' : 'rgba(146,174,235,.12)');
    ln.setAttribute('stroke-width', i % 6 === 0 ? '0.45' : '0.26');
    svg.appendChild(ln);
  }
  return svg;
}

/** 点圆桌选目标。必须先校验候选范围 —— 越界的座位会提交非法目标（与手机端 onSeatTap 同一约定）。 */
function selectTarget(seat) {
  if (!actionState.needTarget || !actionState.candidates.includes(seat)) return;
  actionState.target = seat;
  if (state.lastView) updateSeats(state.lastView);
  // 同步底部胶囊的高亮：两处选择器必须永远一致，否则会出现"桌上选了 5 号、底下还亮着 3 号"
  document.querySelectorAll('#action-controls .chip').forEach((c) => {
    c.classList.toggle('sel', Number(c.dataset.seat) === seat);
  });
  if (typeof state !== 'undefined' && state?.view?.pending) {
    const ta = document.querySelector('#action-controls textarea');
    const draftStore = typeof getActionDraftStorage === 'function' ? getActionDraftStorage() : null;
    window.WWPublicHistoryUI?.saveActiveActionDraft(state, draftStore, {
      text: ta ? ta.value : '',
      target: seat,
      pending: state.view.pending,
      runVersion: state.view.observation?.epoch
    });
  }
}
window.selectTarget = selectTarget;

// ---------------- 操作区 ----------------
// needTarget/candidates：让圆桌上的座位也能当目标按钮用（与底部胶囊共享同一份候选范围）
// FIX-15：target 初值用 null = "还没选"；0 = "显式放弃"（空刀/空守/不开枪/弃票，由各自的按钮写入）。
// 这两件事以前都是 0，所以"没选就提交"无法与"明确放弃"区分 —— 见 pickedTarget()。
let actionState = { target: null, explode: false, withdraw: false, antidote: false, poison: 0, needTarget: false, candidates: [] };

function updateActionbar(v) {
  const hint = $('#pending-hint');
  const box = $('#action-controls');
  if (v.finished) {
    box.hidden = false;
    actionState = { target: null, explode: false, withdraw: false, antidote: false, poison: 0, needTarget: false, candidates: [] };
    const draftStore = typeof getActionDraftStorage === 'function' ? getActionDraftStorage() : null;
    window.WWPublicHistoryUI?.clearActiveActionDraft(state, draftStore);
    hint.className = 'pending-hint waiting'; hint.textContent = I18N.t('game.finished');
    const sig = `finished:${v.observation?.epoch || ''}:${I18N.getLocale()}`;
    if (box.dataset.task === sig) return;
    box.dataset.task = sig; box.dataset.done = ''; box.innerHTML = '';
    const b = lb('btn primary', 'game.lobby', 'home'); b.addEventListener('click', backHome); box.appendChild(b);
    return;
  }
  box.hidden = !!v.paused;
  if (v.paused) {
    hint.className = 'pending-hint waiting'; hint.textContent = I18N.t('game.pausedHint');
    actionState.needTarget = false; actionState.candidates = []; return;
  }
  const p = v.pending;
  if (v.me?.role && !state.roleRevealed && !v.finished) {
    actionState.needTarget = false; actionState.candidates = [];
    box.innerHTML = ''; box.dataset.task = 'unrevealed';
    hint.textContent = I18N.t('game.revealAria'); return;
  }
  if (!p && v.wolfTalk && v.wolfTalk.active) {
    const pend = freezePending(v, null);
    actionState.needTarget = false; actionState.candidates = [];
    // 狼队讨论进行中：常驻插话栏（不因轮询重建，保护正在输入的文字）
    const sig = `wt:${v.observation?.epoch || ''}:${v.wolfTalk.round}/${v.wolfTalk.rounds}`;
    if (box.dataset.task !== sig) {
      box.dataset.task = sig;
      box.innerHTML = '';
      hint.className = 'pending-hint';
      hint.textContent = I18N.t('game.wolfRound', { round: v.wolfTalk.round, total: v.wolfTalk.rounds });
      const ta = el('textarea');
      I18N.bind(ta, 'game.interjectPlaceholder', null, 'placeholder');
      ta.style.minHeight = '44px';
      const btnRow = el('div', 'btnrow');
      const say = lb('btn primary', 'game.interject');
      say.addEventListener('click', () => wolfTalkAction('say', ta.value.trim(), ta, pend));
      const extra = lb('btn', 'game.extraRoundTotal', null, { n: v.wolfTalk.rounds });
      extra.addEventListener('click', () => wolfTalkAction('extra', undefined, undefined, pend));
      const end = lb('btn danger', 'game.endTalk');
      end.addEventListener('click', () => wolfTalkAction('end', undefined, undefined, pend));
      btnRow.append(say, extra, end);
      box.append(ta, btnRow);
    } else {
      // 仅刷新按钮上的轮数文案
      const extra = box.querySelector('.btnrow button:nth-child(2)');
      if (extra) I18N.bind(extra, 'game.extraRoundTotal', { n: v.wolfTalk.rounds });
    }
    return;
  }
  if (!p) {
    actionState.needTarget = false; actionState.candidates = [];
    hint.className = 'pending-hint waiting';
    hint.textContent = queuedInterruptText(v) || waitingText(v);
    const sig = `idle:${v.observation?.epoch || ''}:${v.phase}:${I18N.getLocale()}:${canExplodeNow(v)}:${canDuelNow(v)}`;
    if (box.dataset.task === sig) return;
    box.dataset.task = sig; box.innerHTML = '';
    mountExplodeBtn(v, box);
    mountDuelBtn(v, box);
    return;
  }
  box.dataset.done = '';
  hint.className = 'pending-hint';
  hint.textContent = I18N.t('game.taskHint', { task: window.WWGameLocale.task(p.task, null, I18N.getLocale()) });
  const sig = `${v.observation?.epoch || ''}:${p.pendingId}:${p.task}:${JSON.stringify(p.candidates || '')}:${String(p.extra ? p.extra.killTarget : '')}`;
  if (box.dataset.task === sig) return;
  actionState = { target: null, explode: false, withdraw: false, antidote: false, poison: 0, needTarget: false, candidates: [] };
  box.innerHTML = '';
  box.dataset.task = sig;
  buildActionUI(v, p, box);
  if (p.task !== 'speech') mountExplodeBtn(v, box);
  mountDuelBtn(v, box);
}

// ---------------- 常驻角色卡（我的身份/任务/策略） ----------------
function renderMyRoleCard(v) {
  const box = $('#my-role-card');
  if (!box) return;
  if (!v.me || !v.me.role || v.phase === 'setup') { box.classList.add('hidden'); return; }
  const visible = !!(state.roleRevealed || v.finished);
  const sig = `${I18N.getLocale()}/${visible ? v.me.role : 'unrevealed'}/${v.me.seat}/${v.me.alive}/${v.me.isSheriff}`;
  if (box.dataset.sig === sig) { box.classList.remove('hidden'); return; }
  box.dataset.sig = sig;
  const r = visible ? roleInfo(v.me.role) : null;
  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="mrc-art">${roleArtHtml()}</div>
    <div class="mrc-info">
      <div class="mrc-role"${r ? ` style="color:${r.color}"` : ''}>${r ? `${r.emoji} ${escapeHtml(r.name)}` : I18N.t('game.hiddenCard')}</div>
      <div class="mrc-sub">${I18N.t('game.seatOnly', { seat: v.me.seat })} · ${I18N.t(v.me.alive ? 'game.alive' : 'game.dead')}${v.me.isSheriff ? ' · ' + I18N.t('game.sheriff') : ''}</div>
      <div class="btnrow">
        <button class="btn small ghost" id="mrc-inspect" title="${I18N.t('game.inspectAction')}" aria-label="${I18N.t('game.inspectAction')}">${ico('inspect')}</button>
        ${visible ? `<button class="btn small ghost" id="mrc-task" title="${I18N.t('game.taskAction')}" aria-label="${I18N.t('game.taskAction')}">${ico('task')}</button>
        <button class="btn small ghost" id="mrc-strategy" title="${I18N.t('game.strategyAction')}" aria-label="${I18N.t('game.strategyAction')}">${ico('strategy')}</button>` : ''}
      </div>
    </div>`;
  if (visible) mountRoleArt(box, v.me.role, window.CardFrame.SIZES.desktop);
  else window.CardFrame.mount(box.querySelector('.role-frame-host'), { revealed: false, locale: I18N.getLocale(), width: window.CardFrame.SIZES.desktop });
  $('#mrc-inspect').addEventListener('click', () => visible ? openInspect(v.me.role) : maybeShowRole(v, true));
  $('#mrc-task')?.addEventListener('click', () => openMyTask(state.playerView || v));
  $('#mrc-strategy')?.addEventListener('click', () => openStrategy(v.me.role));
}

function openMyTask(v) {
  if (!v.me?.role || (!state.roleRevealed && !v.finished)) { maybeShowRole(v, true); return; }
  const me = v.me;
  const wrap = el('div');
  const head = el('div', 'mhead'); head.appendChild(ln('h2', null, 'game.taskTitle'));
  const close = lb('btn ghost small', 'common.close', 'close'); close.addEventListener('click', closeModal); head.appendChild(close);
  const body = el('div', 'mbody');
  body.appendChild(ln('p', null, 'profile.text', () => ({ text: `${I18N.t('game.seatOnly', { seat: me.seat })} · ${roleInfo(me.role).name} · ${I18N.t(me.alive ? 'game.alive' : 'game.dead')}` })));
  body.appendChild(ln('p', null, 'profile.text', () => ({ text: roleInfo(me.role).description })));
  if (me.teammates?.length) body.appendChild(ln('p', null, 'game.teamList', { seats: me.teammates.join(', ') }));
  body.appendChild(ln('p', null, me.role === 'admirer' ? 'game.winBond' : roleInfo(me.role).team === 'wolf' ? 'game.winWolfSide' : 'game.winGood'));
  body.appendChild(ln('p', 'hint', 'game.taskTip')); wrap.append(head, body);
  openModal(wrap);
}

function openStrategy(rid) {
  const list = (state.meta.roleStrategies || {})[rid] || [];
  const wrap = el('div');
  const head = el('div', 'mhead'); head.appendChild(ln('h2', null, 'game.strategyTitle', () => ({ role: roleInfo(rid).name })));
  const close = lb('btn ghost small', 'common.close', 'close'); close.addEventListener('click', closeModal); head.appendChild(close);
  const body = el('div', 'mbody'); body.appendChild(ln('p', 'hint', 'game.strategyIntro'));
  for (const item of list) {
    const part = el('p'); part.appendChild(ln('b', null, 'profile.text', () => ({ text: window.WWContentLocale.strategy(item, I18N.getLocale()).name })));
    part.appendChild(ln('span', null, 'profile.text', () => ({ text: ' · ' + window.WWContentLocale.strategy(item, I18N.getLocale()).text }))); body.appendChild(part);
  }
  if (!list.length) body.appendChild(ln('p', null, 'game.strategyEmpty')); wrap.append(head, body);
  openModal(wrap);
}

// ---------------- 骑士随时决斗（白天任意时刻） ----------------
function canDuelNow(v) {
  return !!(v && v.me && v.me.alive && !v.finished && v.me.role === 'knight'
    && !v.pending // 轮到自己操作时不显示打断按钮（引擎正等你的操作，打断不会生效）
    && ['speech', 'vote', 'pk'].includes(v.phase)); // 白天任意时刻，警长竞选不可
}

/** 已排队未生效的打断请求提示（优先级高于普通等待文案，防误以为没提交上/卡死） */
function queuedInterruptText(v) {
  const q = v && v.queued;
  if (q?.explode) return I18N.t('game.explodeQueued', { target: q.explode.target ? I18N.t('game.explodeTarget', { seat: q.explode.target }) : '' });
  if (q?.duel) return I18N.t('game.duelQueued') + ` (${q.duel.target})`;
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
    setHint(I18N.t('game.duelQueued'), 'ok');
  } catch (e) { await afterActionFailure(e, pend); }
}

function mountDuelBtn(v, box) {
  if (!canDuelNow(v) || box.querySelector('.duel-now-btn')) return;
  const b = lb('btn danger duel-now-btn', 'game.duel', 'duel');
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
    setHint(I18N.t('game.explodeQueued', { target: target ? I18N.t('game.explodeTarget', { seat: target }) : '' }), 'ok');
  } catch (e) { await afterActionFailure(e, pend); }
}

function mountExplodeBtn(v, box) {
  if (!canExplodeNow(v) || box.querySelector('.explode-now-btn')) return;
  const b = lb('btn danger explode-now-btn', 'game.explode', 'explode');
  const pend = freezePending(v, null);
  b.addEventListener('click', () => confirmExplode(v, pend));
  box.appendChild(b);
}

function waitingText(v) {
  if (v.phase === 'night') return I18N.t('game.waitNight');
  if (v.phase === 'speech') return I18N.t('game.waitSpeech');
  return I18N.t('game.waitPhase', { phase: window.WWContentLocale.phase(v.phase, PHASE_LABEL, I18N.getLocale()) });
}

function chipSeat(seat, extraCls) {
  const p = state.view?.players?.find(p => p.seat === Number(seat));
  const c = elText('button', `chip ${extraCls || ''}`, seat);
  c.appendChild(ln('small', null, 'profile.text', () => ({ text: gamePlayerName(p || { seat, name: state.seatNames[seat] }) })));
  c.dataset.seat = seat;
  c.addEventListener('click', () => {
    actionState.target = seat;
    [...c.parentElement.children].forEach((x) => x.classList.remove('sel'));
    c.classList.add('sel');
    if (state.lastView) updateSeats(state.lastView); // 圆桌同步点亮（见 selectTarget）
  });
  return c;
}

function targetPicker(candidates, opts = {}) {
  const wrap = el('div', null);
  wrap.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;';
  for (const s of candidates || []) wrap.appendChild(chipSeat(s));
  if (opts.noneLabel) {
    const none = el('button', 'chip');
    none.dataset.seat = '0';
    if (typeof opts.noneLabel === 'function') I18N.bind(none, 'profile.text', () => ({ text: opts.noneLabel() }));
    else none.textContent = opts.noneLabel;
    none.addEventListener('click', () => {
      actionState.target = 0;
      [...wrap.children].forEach((x) => x.classList.remove('sel'));
      none.classList.add('sel');
      if (state.lastView) updateSeats(state.lastView);
    });
    wrap.appendChild(none);
  }
  // 候选范围上交给 actionState：圆桌上的座位据此变成可点目标（两处入口，一份状态）
  actionState.needTarget = true;
  actionState.candidates = (candidates || []).slice();
  if (state.lastView) updateSeats(state.lastView);
  return wrap;
}

/**
 * 目标必选的决策（FIX-15）：没选就提交会静默变成 target=0（空刀/空守/空枪），而玩家以为自己投过了。
 * 实测踩过：狼队"投刀"时有人没点座位，只剩 2:1 才保住刀口 —— 提交的是空刀，界面上却看不出。
 * confirmBtn 会捕获这里抛出的错误并显示在提示行，所以玩家得到的是明确的"请先选目标"，而不是一次假提交。
 * `noneLabel`：这一任务另有显式的"放弃"按钮（空刀/空守/不开枪/弃票）。提示里要点名它，
 * 否则"我就想空守"的玩家会以为界面坏了 —— 显式点那个按钮的行为**完全不变**（照旧提交 0），
 * 服务端判定语义不受影响，这里只是把"什么都没选"和"明确选择放弃"分开。
 */
function pickedTarget(label, noneLabel) {
  // ⚠ 判空必须用 null/undefined，**不能**用 falsy：0 是"显式放弃"（空刀/空守/不开枪/弃票），
  // 是玩家点出来的合法选择。以前 actionState.target 初值是 0，于是"什么都没选"和"显式放弃"
  // 是同一个值，判空只能写 null/undefined —— 那条分支在真实操作里永远不会命中（FIX-15 的根因）。
  // 现在初值是 null，"没选"（null）与"显式放弃"（0）真正分开了。
  if (actionState.target === null || actionState.target === undefined) {
    throw new Error(I18N.t(noneLabel ? 'game.pickOrNone' : 'game.pickNeeded', { target: label || I18N.t('game.pickTargetTitle'), none: noneLabel }));
  }
  return actionState.target;
}

/** 操作条提示（FIN-03 状态齐全）：成功/失败/等待各有可见状态，失败文案保留在输入不丢的前提下显示 */
function setHint(text, kind) {
  const hint = $('#pending-hint');
  if (!hint) return;
  hint.className = `pending-hint${kind ? ` ${kind}` : ''}`;
  hint.textContent = text;
}

/**
 * R01：**面板期冻结**的人类动作凭据。
 *
 * 只从**真实的 view.pending** 取值，并在构建操作面板的那一刻取一次 —— 于是"旧面板上的答案"
 * 永远配"旧面板看到的 pendingId"，不会在提交前被换成"最新任务"的 ID（指导文档 R01 第 2 条）。
 * 面板每次由 poll()/SSE 的新视图重建，所以冻结值与屏幕上的面板严格同龄。
 */
function freezePending(v, p) {
  return Object.freeze({
    gameId: (state.game && state.game.gameId) || null,
    token: (state.game && state.game.playerToken) || null,
    // 非等待态（未开局/未轮到你/已结束）本来就没有 pending ⇒ null，服务端对这类调用的行为逐字不变
    pendingId: (p && p.pendingId != null) ? p.pendingId : null,
    task: (p && p.task) || null,
    viewEpoch: v?.observation?.epoch || null,
    viewTicket: Object.freeze({ ...getGameViewSync().capture(), viewEpoch: v?.observation?.epoch || null }),
  });
}

/**
 * **人类动作的唯一提交路径**（R01 第 1 条）：确认按钮、简化提交、女巫专用按钮全部走这里。
 * 凭据用调用方传入的**冻结快照**，函数内不读 state.game —— 不读就不可能读到"最新任务"的 ID。
 */
async function submitHumanAction(pend, payload) {
  if (state.view?.finished) throw Object.assign(new Error('SESSION_FINISHED'), { errorCode: 'SESSION_FINISHED', local: true });
  const body = { token: (pend && pend.token) || state.game.playerToken, payload };
  if (pend && pend.pendingId != null) body.pendingId = pend.pendingId; // 顶层为主（服务端顶层优先）
  const gid = (pend && pend.gameId) || (state.game && state.game.gameId);
  state.actionSubmitting = (state.actionSubmitting || 0) + 1;
  try { return await getGameViewSync().action(pend?.viewTicket, () => api('POST', `/api/games/${gid}/action`, body)); }
  finally {
    state.actionSubmitting--;
    if (!state.actionSubmitting && state.gameLanguageRefreshPending) relocalizeActionbar();
  }
}
function actionPanelCurrent(pend) {
  return !state.view?.finished && getGameViewSync().current(pend?.viewTicket) && state.view?.pending?.pendingId === pend?.pendingId
    && state.view?.pending?.task === pend?.task && (state.view?.observation?.epoch || null) === pend?.viewEpoch;
}
function submitAuxiliaryAction(pend, path, payload) {
  if (state.view?.finished) return Promise.reject(Object.assign(new Error('SESSION_FINISHED'), { errorCode: 'SESSION_FINISHED', local: true }));
  state.actionSubmitting = (state.actionSubmitting || 0) + 1;
  return getGameViewSync().action(pend?.viewTicket, () => api('POST', `/api/games/${pend.gameId}/${path}`, { token: pend.token, ...payload })).finally(() => {
    state.actionSubmitting--;
    if (!state.actionSubmitting && state.gameLanguageRefreshPending) relocalizeActionbar();
  });
}

function getActionDraftStorage() {
  return window.WWPublicHistoryUI?.getActionDraftStorage(localStorage, sessionStorage) || sessionStorage;
}

/** 失败瞬间抓草稿（已选目标 + 输入文本）；只在任务未变时才会被放回 */
function captureDraft() {
  const ta = document.querySelector('#action-controls textarea');
  return { target: actionState.target, text: ta ? ta.value : '' };
}
function restoreDraft(d) {
  if (!d) return;
  const ta = document.querySelector('#action-controls textarea');
  if (ta && d.text) ta.value = d.text;         // 输入放回（不清空用户原文）
  if (d.target !== undefined) actionState.target = d.target; // 已选座位放回
}

/**
 * 动作提交失败后的统一处理（R01 第 3、4 条）。**不吞错、不改后端校验**：
 * 错误照样显示给用户，只是额外补上"已按真实状态刷新任务"。
 */
async function afterActionFailure(e, pend) {
  /** 动作错误文案：优先用新 actionErrorMessage；测试替身没有时回退旧实现。 */
  function actionErrorText(error, status) {
    return (I18N.actionErrorMessage || I18N.errorMessage)(error, status);
  }
  const sync = getGameViewSync();
  if (state.view?.finished || !sync.current(pend?.viewTicket)) return;
  if (e?.local) { setHint(actionErrorText(e, 0), 'err'); return; }
  const status = e && e.status;
  const conflict = status === 409;      // 过期/已被处理/缺 ID
  const unknown = !status || status >= 500; // 网络/服务端结果不明
  if (!conflict && !unknown) { setHint(`✗ ${actionErrorText(e, status)}`, 'err'); return; }
  const draft = captureDraft();
  const refreshed = await poll({ fresh: true });
  if (state.view?.finished || !sync.current(pend.viewTicket)) return;
  // 只有当服务端仍停在**同一个任务**上时才放回草稿；任务变了就丢弃，绝不跨任务复用答案
  const nowTask = (state.view && state.view.pending && state.view.pending.task) || null;
  const same = !!(refreshed.ok && nowTask && nowTask === pend.task && state.view.pending.pendingId === pend.pendingId);
  if (same) restoreDraft(draft);
  setHint(`✗ ${actionErrorText(e, status)} ${I18N.t(!refreshed.ok ? 'game.actionUnverified' : conflict ? 'game.actionConflict' : 'game.actionUnknown',
    { kept: same ? I18N.t('game.inputKept') : '' })}`, 'err');
}

function confirmBtn(text, buildPayload, pend) {
  const b = el('button', 'btn primary', typeof text === 'function' ? null : text || I18N.t('game.confirm'));
  if (typeof text === 'function') I18N.bind(b, 'profile.text', () => ({ text: text() }));
  b.addEventListener('click', async () => {
    if (b.disabled) return; // 双击只产生一次业务提交
    let payload;
    try {
      payload = buildPayload();
    } catch (e) {
      setHint(`✗ ${e.message}`, 'err');
      return;
    }
    b.disabled = true; // 处理中：按钮禁用但宽度不变（.btn 保持 min-width/min-height）
    try {
      await submitHumanAction(pend, payload);
      if (!actionPanelCurrent(pend)) return;
      const draftStore = typeof getActionDraftStorage === 'function' ? getActionDraftStorage() : null;
      window.WWPublicHistoryUI?.clearActiveActionDraft(state, draftStore, { pendingId: pend.pendingId, task: pend.task });
      $('#action-controls').innerHTML = '';
      $('#action-controls').dataset.task = '';
      setHint(I18N.t('game.sent'), 'ok');
    } catch (e) {
      b.disabled = false; // 失败：恢复可点（草稿由 afterActionFailure 保留/放回）
      await afterActionFailure(e, pend);
    }
  });
  return b;
}

function speechArea(placeholder) {
  const ta = el('textarea');
  if (typeof placeholder === 'function') {
    I18N.bind(ta, 'profile.text', () => ({ text: placeholder() }), 'placeholder');
    I18N.bind(ta, 'profile.text', () => ({ text: placeholder() }), 'aria-label');
  } else {
    I18N.bind(ta, 'game.speechPlaceholder', null, 'placeholder');
    I18N.bind(ta, 'game.speechPlaceholder', null, 'aria-label');
  }
  return ta;
}

function buildActionUI(v, p, box) {
  const me = v.me || {};
  // R01：**面板期冻结**凭据；下面的 confirm/simple 与女巫按钮全部用它，闭包里不再读 state
  const pend = freezePending(v, p);
  const confirm = (text, buildPayload) => confirmBtn(text, buildPayload, pend);
  const simple = (payload, btn) => submitSimple(payload, btn, pend);
  $('#pending-hint').textContent = I18N.t('game.taskHint', { task: window.WWGameLocale.task(p.task, null, I18N.getLocale()) });
  const labels = () => window.WWGameLocale.targets(p.task, null, I18N.getLocale());
  switch (p.task) {
    case 'speech':
    case 'pk_speech':
    case 'lastwords':
    case 'sheriff_speech': {
      const ta = speechArea(() => I18N.t(p.task === 'lastwords' ? 'game.lastwordsPlaceholder' : 'game.speechPlaceholder'));
      box.appendChild(ta);
      let draftTimer = null, draftMaxTimer = null;
      const persistActiveDraft = () => {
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
        if (res && !res.saved && text) setHint(I18N.t('notes.storageFailed'), 'err');
      };
      const onDraftInput = () => {
        if (draftTimer) clearTimeout(draftTimer);
        draftTimer = setTimeout(() => {
          if (draftMaxTimer) { clearTimeout(draftMaxTimer); draftMaxTimer = null; }
          draftTimer = null;
          persistActiveDraft();
        }, 200);
        if (!draftMaxTimer) {
          draftMaxTimer = setTimeout(() => {
            draftMaxTimer = null;
            if (draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
            persistActiveDraft();
          }, 800);
        }
      };
      ta.addEventListener('input', onDraftInput);
      ta.addEventListener('compositionend', onDraftInput);
      ta.addEventListener('blur', persistActiveDraft);
      const onFlush = () => persistActiveDraft();
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('pagehide', onFlush, { once: true });
        window.addEventListener('beforeunload', onFlush, { once: true });
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') persistActiveDraft(); }, { once: true });
      }

      const draftStore = typeof getActionDraftStorage === 'function' ? getActionDraftStorage() : null;
      const restored = window.WWPublicHistoryUI?.resolveActiveActionDraft(state, draftStore, pend, { sessionStorage });
      if (restored?.status === 'current') {
        const draft = restored.draft;
        if (draft.text) ta.value = draft.text;
        if (draft.target !== null && draft.target !== undefined) {
          if (actionState.candidates && actionState.candidates.includes(draft.target)) {
            selectTarget(draft.target);
          } else {
            actionState.target = null;
            setHint(I18N.t('game.targetInvalid'), 'warn');
          }
        }
        setHint(I18N.t('game.draftRestored'), 'ok');
      } else if (restored?.status === 'retired') {
        showRecoveredInput();
        setHint(I18N.t('game.draftRetired'), 'ok');
      }
      if (p.canExplode) {
        const ex = el('label', 'checkline', '<input type="checkbox" data-action="explode">');
        ex.appendChild(ln('span', null, 'game.explodeCheck'));
        const cb = ex.querySelector('input');
        let targetPick = null;
        cb.addEventListener('change', () => {
          actionState.explode = cb.checked;
          if (cb.checked && me.role === 'whitewolfking') {
            targetPick = targetPicker(v.players.filter((x) => x.alive && x.seat !== me.seat).map((x) => x.seat));
            box.insertBefore(targetPick, btnRow);
          } else if (targetPick) { targetPick.remove(); targetPick = null; }
        });
        box.appendChild(ex);
      }
      if (p.canWithdraw) {
        const wd = el('label', 'checkline', '<input type="checkbox" data-action="withdraw">');
        wd.appendChild(ln('span', null, 'game.withdrawCheck'));
        wd.querySelector('input').addEventListener('change', (e) => { actionState.withdraw = e.target.checked; });
        box.appendChild(wd);
      }
      const btnRow = el('div', 'btnrow');
      const send = confirm(() => I18N.t(p.task === 'lastwords' ? 'game.lastwords' : 'game.send'), () => {
        const payload = { text: ta.value.trim() };
        if (p.canExplode && actionState.explode) {
          payload.explode = true;
          // 白狼王带人必须显式选择目标，不把未选择误提交为 0。
          if (me.role === 'whitewolfking') payload.target = pickedTarget(I18N.t('game.targetExplode'));
        }
        if (p.task === 'sheriff_speech') payload.withdraw = actionState.withdraw;
        return payload;
      });
      btnRow.appendChild(send);
      box.appendChild(btnRow);
      break;
    }
    case 'wolf_propose': {
      const ta = speechArea(() => I18N.t('game.interjectPlaceholder'));
      box.appendChild(ta);
      const btnRow = el('div', 'btnrow');
      btnRow.appendChild(confirm(() => I18N.t('game.send'), () => ({ text: ta.value.trim() })));
      box.appendChild(btnRow);
      break;
    }
    case 'wolf_say': {
      // 按序轮到玩家的发言轮：可发言，可跳过
      const ta = speechArea(() => I18N.t('game.interjectPlaceholder'));
      box.appendChild(ta);
      const btnRow = el('div', 'btnrow');
      btnRow.appendChild(confirm(() => I18N.t('game.send'), () => ({ text: ta.value.trim() })));
      const skip = lb('btn', 'game.skipRound');
      skip.addEventListener('click', () => simple({ text: '' }, skip));
      btnRow.appendChild(skip);
      box.appendChild(btnRow);
      break;
    }
    case 'night_guard': {
      box.appendChild(targetPicker(p.candidates, { noneLabel: () => labels()[1] }));
      const btnRow = el('div', 'btnrow');
      // FIX-15：这里原来直接提交 actionState.target —— 没选目标时静默变成"空守"（玩家以为守了谁）。
      // 现在未选目标给可读提示；显式点「空守」照旧提交 0。
      btnRow.appendChild(confirm(() => labels()[0], () => ({ target: pickedTarget(labels()[2], labels()[1]) })));
      box.appendChild(btnRow);
      break;
    }
    case 'night_dream': {
      box.appendChild(targetPicker(p.candidates));
      const btnRow = el('div', 'btnrow');
      btnRow.appendChild(confirm(() => labels()[0], () => ({ target: pickedTarget(labels()[2]) })));
      box.appendChild(btnRow);
      break;
    }
    case 'wolfbeauty_charm': {
      box.appendChild(targetPicker(p.candidates));
      const btnRow = el('div', 'btnrow');
      btnRow.appendChild(confirm(() => labels()[0], () => ({ target: pickedTarget(labels()[2]) })));
      box.appendChild(btnRow);
      break;
    }
    case 'crow_curse': {
      box.appendChild(targetPicker(p.candidates));
      const btnRow = el('div', 'btnrow');
      btnRow.appendChild(confirm(() => labels()[0], () => ({ target: pickedTarget(labels()[2]) })));
      box.appendChild(btnRow);
      break;
    }
    case 'admirer_crush': {
      box.appendChild(targetPicker(p.candidates));
      const btnRow = el('div', 'btnrow');
      btnRow.appendChild(confirm(() => labels()[0], () => ({ target: pickedTarget(labels()[2]) })));
      box.appendChild(btnRow);
      break;
    }
    case 'wolf_kill': {
      box.appendChild(targetPicker(p.candidates, { noneLabel: p.allowNone ? () => labels()[1] : null }));
      const btnRow = el('div', 'btnrow');
      // F5 修复（P4 实测缺口）：allowNone 时原先直接提交 actionState.target，
      // 于是"什么都没选"（null/undefined）与"显式点空刀"（0）无法区分 ——
      // 玩家点「投刀」既不报错也没有任何提示，只能干瞪眼。
      // 现在：未选目标 → 抛出可读提示（由 confirmBtn 的 catch 显示到 #pending-hint）；
      //       显式空刀（0）与正常目标照旧提交，空刀按钮的行为完全不变。
      // FIX-15：这条判断收进 pickedTarget()，与空守（night_guard）/不开枪（shoot）走同一份逻辑。
      btnRow.appendChild(confirm(() => labels()[0], () => ({ target: pickedTarget(labels()[2], p.allowNone ? labels()[1] : null) })));
      box.appendChild(btnRow);
      break;
    }
    case 'seer_check': {
      box.appendChild(targetPicker(p.candidates));
      const btnRow = el('div', 'btnrow');
      btnRow.appendChild(confirm(() => labels()[0], () => ({ target: pickedTarget(labels()[2]) })));
      box.appendChild(btnRow);
      break;
    }
    case 'gargoyle_check': {
      box.appendChild(targetPicker(p.candidates));
      const btnRow = el('div', 'btnrow');
      btnRow.appendChild(confirm(() => labels()[0], () => ({ target: pickedTarget(labels()[2]) })));
      box.appendChild(btnRow);
      break;
    }
    case 'gravedigger_confirm': {
      const ex = p.extra || {};
      const factionText = ex.isWolf ? I18N.t('game.gravediggerWolf') : I18N.t('game.gravediggerGood');
      const roleName = ex.role ? (roleInfo(ex.role)?.name || ex.role) : '';
      const targetText = ex.target ? (seatLabel(ex.target) + (roleName ? ` (${roleName})` : '')) : '';
      const msg = ex.target ? I18N.t('game.gravediggerExileTarget', { target: targetText, faction: factionText }) : I18N.t('game.gravediggerNoneExiled');
      box.appendChild(el('div', 'hint', I18N.t('game.gravediggerExileResult', { msg })));
      const btnRow = el('div', 'btnrow');
      btnRow.appendChild(confirm(() => labels()[0], () => ({ confirmed: true })));
      box.appendChild(btnRow);
      break;
    }
    case 'witch': {
      const ex = p.extra || {};
      const mySeat = (v.me && v.me.seat) || 0;
      $('#pending-hint').textContent = I18N.t('game.witchHint');
      if (window.WWGameLocale.witchAntidoteUsable(ex, mySeat)) {
        const saveBtn = lb('btn', 'game.antidoteAction', 'antidote', { seat: ex.killTarget });
        saveBtn.addEventListener('click', () => simple({ antidote: true, poison: 0 }, saveBtn));
        box.appendChild(saveBtn);
      } else if (window.WWGameLocale.witchSelfSaveBlocked(ex, mySeat)) {
        box.appendChild(ln('p', 'hint', 'game.selfSaveForbidden'));
      }
      if (ex.canPoison) {
        box.appendChild(ln('span', 'hint', 'game.poisonChoice'));
        box.appendChild(targetPicker(v.players.filter((x) => x.alive).map((x) => x.seat)));
        const btnRow = el('div', 'btnrow');
        btnRow.appendChild(confirm(() => I18N.t('game.poisonAction'), () => ({ antidote: false, poison: pickedTarget(I18N.t('game.targetPoison')) })));
        box.appendChild(btnRow);
      }
      const skip = lb('btn ghost', 'game.noPotions');
      skip.addEventListener('click', () => simple({ antidote: false, poison: 0 }, skip));
      box.appendChild(skip);
      break;
    }
    case 'sheriff_run': {
      const run = lb('btn primary', 'game.runAction', 'sheriff');
      const norun = lb('btn', 'game.noRun');
      run.addEventListener('click', () => simple({ run: true }, run));
      norun.addEventListener('click', () => simple({ run: false }, norun));
      box.append(run, norun);
      break;
    }
    case 'direction': {
      const cw = lb('btn primary', 'game.clockwise');
      const ccw = lb('btn', 'game.counterclockwise');
      cw.addEventListener('click', () => simple({ direction: 'cw' }, cw));
      ccw.addEventListener('click', () => simple({ direction: 'ccw' }, ccw));
      box.append(cw, ccw);
      break;
    }
    case 'badge_pass': {
      box.appendChild(targetPicker(v.players.filter((x) => x.alive).map((x) => x.seat)));
      const btnRow = el('div', 'btnrow');
      btnRow.appendChild(confirm(() => labels()[0], () => ({ target: pickedTarget(labels()[2]) })));
      const tear = lb('btn danger', 'game.discardBadge');
      tear.addEventListener('click', () => simple({ target: 0 }, tear));
      btnRow.appendChild(tear);
      box.appendChild(btnRow);
      break;
    }
    case 'vote': case 'pk_vote': case 'sheriff_vote': {
      box.appendChild(targetPicker(p.candidates, { noneLabel: p.allowNone ? () => labels()[1] : null }));
      const btnRow = el('div', 'btnrow');
      // FIX-15：投票同样不许静默弃票 —— 没选目标就给可读提示，想弃票请点「弃票」
      // （引擎对 vote/pk_vote/sheriff_vote 一律 allowNone:true，所以以前这条分支必然是"静默按 0 提交"）。
      btnRow.appendChild(confirm(() => labels()[0], () => ({ target: pickedTarget(labels()[2], p.allowNone ? labels()[1] : null) })));
      box.appendChild(btnRow);
      break;
    }
    case 'shoot': {
      box.appendChild(targetPicker(v.players.filter((x) => x.alive).map((x) => x.seat), { noneLabel: () => labels()[1] }));
      const btnRow = el('div', 'btnrow');
      // FIX-15：同 night_guard —— 没选目标不再静默变成"不开枪"；显式点「不开枪」照旧提交 0。
      btnRow.appendChild(confirm(() => labels()[0], () => ({ target: pickedTarget(labels()[2], labels()[1]) })));
      box.appendChild(btnRow);
      break;
    }
    default:
      box.appendChild(ln('span', 'hint', 'game.unsupportedTask'));
  }
}

async function wolfTalkAction(kind, text, ta, pend) {
  try {
    if (kind === 'say' && !text) { setHint('✗ ' + I18N.t('game.interjectEmpty'), 'err'); return; }
    await submitAuxiliaryAction(pend, 'wolftalk', { kind, text });
    if (state.view?.finished || !getGameViewSync().current(pend?.viewTicket)) return;
    if (kind === 'say' && ta && ta.value.trim() === text) ta.value = '';
    setHint(I18N.t('game.sent'), 'ok');
  } catch (e) { await afterActionFailure(e, pend); }
}

async function submitSimple(payload, btn, pend) {
  if (btn && btn.disabled) return; // 双击只产生一次业务提交
  if (btn) btn.disabled = true;
  try {
    await submitHumanAction(pend, payload);
    if (!actionPanelCurrent(pend)) return;
    const draftStore = typeof getActionDraftStorage === 'function' ? getActionDraftStorage() : null;
    window.WWPublicHistoryUI?.clearActiveActionDraft(state, draftStore, { pendingId: pend.pendingId, task: pend.task });
    $('#action-controls').innerHTML = ''; $('#action-controls').dataset.task = '';
    setHint(I18N.t('game.sent'), 'ok');
  } catch (e) {
    if (btn) btn.disabled = false;
    await afterActionFailure(e, pend);
  }
}

// ---------------- 身份翻牌 ----------------
let roleRevealController = null;
function maybeShowRole(v, reopen = false) {
  if (!v.me?.role || v.phase === 'setup' || (!reopen && (state.roleShown || v.finished || v.day === 0 && !v.events.length))) return;
  state.roleShown = true;
  const overlay = $('#role-overlay');
  roleRevealController = window.WWPresentation.roleReveal({
    overlay, card: $('#flip-card'), front: $('#flip-front'), caption: $('#flip-caption'),
    hint: $('#flip-hint'), tools: overlay.querySelector('.flip-tools'), done: $('#btn-flip-done'), inspect: $('#btn-inspect'),
    renderFront(front) { front.innerHTML = roleArtHtml(); mountRoleArt(front, v.me.role); },
    renderCaption(caption) {
      const r = roleInfo(v.me.role);
      caption.innerHTML = `<div class="r-desc">${escapeHtml(r.short)}</div>
        ${v.me.teammates?.length ? `<div class="r-desc tm">${escapeHtml(I18N.t('game.teamList', { seats: v.me.teammates.join(', ') }))}</div>` : ''}`;
    },
    onReveal() { state.roleRevealed = true; rerenderGameFlow(); scheduleGameRender(); },
    onDone() { roleRevealController.cancel(); overlay.classList.add('hidden'); syncModalLayerState(); $('#btn-gear').focus({ preventScroll: true }); },
    onInspect() { openInspect(v.me.role); },
    initiallyRevealed: reopen && (state.roleRevealed || v.finished),
  });
  syncModalLayerState();
}

// ---------------- 规则书 ----------------
/**
 * 模态纪律（FIN-03）：全页只允许一个最上层模态（openModal 先清空 modal-root）；
 * 背景不接收点击（点遮罩关闭）与 Tab（焦点循环锁在弹窗内）；Esc 关闭最上层弹窗；
 * 关闭后焦点回到打开弹窗的来源元素。openModal/closeModal 成对使用，页面里
 * 不再直接 `modal-root.innerHTML = ''`（那会丢掉焦点归还）。
 */
function openModal(inner, { onDismiss, onTeardown } = {}) {
  const root = $('#modal-root');
  state.modalTeardown?.();
  state.modalTeardown = onTeardown || null;
  // M2-d §5.2：全页只允许一个最上层模态（下面这行会清空 modal-root），所以任何一次
  // openModal 都意味着"上一个弹层已被销毁"——它的 dirty() 引用必须一起失效，
  // 否则切档守卫会拿着一个已经不存在于页面上的表单，一直弹"有未保存内容"。
  // （笔记编辑器/资料编辑器在**调用 openModal 之后**才登记自己的 dirty，见 openTagModal 末尾。）
  state.noteDirty = null;
  state.profileFormOpen = false;
  state.profileFormDirty = null;
  if (!state.modalReturnFocus && document.activeElement && document.activeElement !== document.body) {
    state.modalReturnFocus = document.activeElement;
  }
  root.innerHTML = '';
  const mask = el('div', 'modal-mask');
  const modal = el('div', 'modal');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.tabIndex = -1;
  state.modalDismiss = onDismiss || closeModal;
  // ⚠ 与手机端同样的坑：把调用方的容器整包塞进来，会让 .mhead/.mbody 变成"孙子"，
  // flex 高度约束传不到正文，正文撑到真实高度后滚不动（规则书实测上万像素）。
  // 无类名的普通容器一律拆开挂到 .modal 下。
  if (inner && !inner.className && inner.children.length) {
    while (inner.firstChild) modal.appendChild(inner.firstChild);
  } else {
    modal.appendChild(inner);
  }
  // 弹层内容是 JS 现拼的，声明式的 `[data-ww-icon]` 只有到这一刻才有实体：
  // 在这里统一画一次（mount 幂等，重复打开同一弹层不会叠加徽记）。
  // 静态 HTML 里那一批由 app.js 启动时的 DOMContentLoaded 与切语言后的重画负责。
  window.WWIcons.mount(modal);
  mask.appendChild(modal);
  const title = modal.querySelector('h2, h3');
  if (title) { title.id = 'active-modal-title'; modal.setAttribute('aria-labelledby', title.id); }
  mask.addEventListener('click', (e) => { if (e.target === mask) state.modalDismiss(); });
  modal.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const focusables = [...modal.querySelectorAll('button, [href], input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])')].filter((x) => !x.disabled && x.getClientRects().length);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  root.appendChild(mask);
  // AC-06：初始焦点必须落在弹窗内（否则 Tab 会先落到背景按钮），背景整体 inert 防交互
  syncModalLayerState();
  const focusables = modal.querySelectorAll('button, [href], input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])');
  (focusables[0] || modal).focus({ preventScroll: true });
  if (!focusables[0]) modal.tabIndex = -1;
  return modal;
}

/**
 * 背景 inert + body 滚动锁的唯一收口（FIX-08）。
 * 只有一处判断"还有没有模态"，openModal / closeModal / MutationObserver 都调它 —— 于是
 * **任何**清空 #modal-root 的路径（含别处直接 `innerHTML = ''`）都不会留下"锁着但看不见"的页面：
 * 背景点不动 + 页面滚不动，却没有任何弹窗可关，是比原缺陷更糟的状态。
 */
function syncModalLayerState() {
  const root = document.getElementById('modal-root');
  const open = (!!root && root.children.length > 0) || !!document.querySelector('.inspect-stage') || !$('#role-overlay').classList.contains('hidden');
  const appEl = document.getElementById('app');
  if (appEl) appEl.inert = open;
  document.body.classList.toggle('ww-layer-open', open);
}

// modal-root 被任何路径清空（含 innerHTML 直清）都自动解除背景 inert 与滚动锁
new MutationObserver(syncModalLayerState).observe(document.getElementById('modal-root'), { childList: true });
new MutationObserver(syncModalLayerState).observe(document.getElementById('role-overlay'), { attributes: true, attributeFilter: ['class'] });

/** 关闭最上层模态并把焦点还给来源。链式打开下一个弹窗时来源保持不变。 */
function closeModal() {
  const root = $('#modal-root');
  state.modalTeardown?.();
  state.modalTeardown = null;
  if (root) root.innerHTML = ''; // 遮罩与内容都在这一层里：一起清掉，不留只挡住画面的空遮罩
  state.modalDismiss = null;
  // M2-d §5.2：弹层关掉了 ⇒ 它登记的 dirty() 一并失效（切档守卫不该再看到"有草稿"）
  state.noteDirty = null;
  state.profileFormOpen = false;
  state.profileFormDirty = null;
  syncModalLayerState(); // 解除背景 inert 与 body 滚动锁
  const src = state.modalReturnFocus;
  state.modalReturnFocus = null;
  if (src && typeof src.focus === 'function') {
    try { src.focus({ preventScroll: true }); } catch (_) { try { src.focus(); } catch (_) { /* 来源已移除 */ } }
  }
}

/**
 * Esc 关浮层（FIX-08）：实现放在这里，监听器由 web/pwa.js 统一分发（全页只有一个 Esc 监听器，
 * 避免"两个监听器各关一层"或"谁也不关"）。关闭一律走统一的关闭函数，遮罩、焦点归还、
 * body 滚动锁、返回栈清理都在那里，不再有"直接改 hidden"的旁路 —— 那条路被 `.modal{display:flex}`
 * 盖掉，等于没关（浏览器实测：手机端 Esc 后弹层仍在屏幕上）。
 * 优先级按 z-index 从高到低：检视大卡(100) → 弹窗(75/76) → 笔记抽屉。
 * ⚠ 身份翻牌浮层（#role-overlay，80）**有意不在关闭之列**：它是"确认看到自己身份"的必经步骤，
 * 允许 Esc 跳过会让玩家没看到身份就被推进对局；它只由「我记住了，开始游戏」关闭。
 * 上帝工具先收起，不退出当前视角；退出视角必须使用明确标注的按钮。
 */
window.__wwEscClose = () => {
  const stage = document.querySelector('.inspect-stage');
  if (stage) { stage.click(); return true; }
  const root = $('#modal-root');
  if (root && root.children.length) { (state.modalDismiss || closeModal)(); return true; }
  const notes = $('#notes-drawer');
  if (notes && !notes.classList.contains('hidden') && !notesDocked()) { toggleNotesDrawer(); return true; }
  if ($('#screen-game').classList.contains('seats-open')) { $('#btn-seats-close').click(); return true; }
  if (state.godToolsOpen) { setGodToolsOpen(false); return true; }
  return false;
};

// 中文输入法 composing 期间 Enter 不发送（FIN-03）：桌面端所有提交都走显式按钮，
// 唯一的 Enter 快捷路径是配对码输入 —— 这里统一守卫，composing 中不触发。
function isComposing(e) { return !!(e.isComposing || e.keyCode === 229); }

/**
 * 规则书：正文来自 web/rulebook.js（与手机端同一份内容与渲染器）。
 * 桌面端额外保留两个标签：角色图鉴（可视化卡牌）与本局生效的规则开关。
 */
let desktopRuleReference = null;
document.addEventListener('ww:languagechange', () => {
  if (!desktopRuleReference?.body.isConnected) { desktopRuleReference = null; return; }
  if (desktopRuleReference.index !== 0) {
    const scroll = desktopRuleReference.body.scrollTop;
    desktopRuleReference.paint(); desktopRuleReference.body.scrollTop = scroll;
  }
});
function openRulebook() {
  const wrap = el('div');
  const head = el('div', 'mhead'); const title = el('h2'); I18N.bind(title, 'reference.title'); head.appendChild(title);
  const close = el('button', 'btn ghost small', '✕');
  I18N.bind(close, 'common.close', null, 'aria-label');
  close.addEventListener('click', () => { closeModal(); });
  head.appendChild(close);
  const tabs = el('div', 'tabs');
  const body = el('div', 'mbody');
  const tabDefs = [
    ['reference.guide', renderBookTab],
    ['reference.codex', renderCodexTab],
    [state.game && state.view ? 'reference.effective' : 'reference.draft', renderRulesTab],
  ];
  const reference = { body, index: 0, paint() { tabDefs[reference.index][1](body); } };
  desktopRuleReference = reference;
  tabDefs.forEach(([label, fn], i) => {
    const b = el('button', i === 0 ? 'on' : ''); I18N.bind(b, label);
    b.addEventListener('click', () => {
      [...tabs.children].forEach((x) => x.classList.remove('on'));
      b.classList.add('on');
      reference.index = i;
      window.Rulebook?.render && reference.reader?.dispose();
      body.innerHTML = '';
      fn(body);
    });
    tabs.appendChild(b);
  });
  wrap.append(head, tabs, body);
  openModal(wrap);
  body.innerHTML = '';
  renderBookTab(body);
}

/** 完整规则书（8 章，与手机端同源） */
function renderBookTab(box) {
  box.parentElement.classList.add('rulebook');
  if (window.Rulebook && window.Rulebook.render) {
    const reader = window.Rulebook.render(box);
    if (desktopRuleReference?.body === box) desktopRuleReference.reader = reader;
  } else {
    const p = el('p', 'hint'); I18N.bind(p, 'reference.missing'); box.appendChild(p);
  }
}

function renderCodexTab(box) {
  const grid = el('div', 'codex');
  for (const meta of Object.values(state.meta.roles)) {
    const r = window.WWContentLocale.role(meta.id, meta, I18N.getLocale());
    const c = el('div', 'r-card');
    c.innerHTML = `${roleArtHtml()}
      <h4>${r.emoji} ${escapeHtml(r.name)} <small style="color:${r.color}">${I18N.t(r.categoryDynamic ? 'codex.catThird' : 'codex.cat' + { wolf: 'Wolf', god: 'God', villager: 'Villager' }[r.category])}</small></h4>
      <p>${escapeHtml(r.short)}</p>
      <button class="btn small ghost">${escapeHtml(I18N.t('codex.inspect'))}</button>`;
    window.CardFrame.mount(c.querySelector('.role-frame-host'), { roleId: r.id, revealed: true, name: r.name, locale: I18N.getLocale() });
    c.querySelector('.btn').addEventListener('click', (e) => { e.stopPropagation(); openInspect(r.id); });
    grid.appendChild(c);
  }
  box.innerHTML = '';
  box.appendChild(grid);
}

function renderRulesTab(box) {
  const v = state.view;
  const rules = v && v.rules ? v.rules : state.setup.rules;
  box.innerHTML = '';
  box.parentElement.classList.add('rulebook');
  const h = el('h3'); I18N.bind(h, state.game && v ? 'reference.effective' : 'reference.draft');
  box.appendChild(h);
  for (const meta of state.meta.ruleMeta) {
    const m = window.WWContentLocale.rule(meta, I18N.getLocale());
    const val = window.Rulebook.effectiveValue(meta, rules, I18N.getLocale(), state.meta.roles);
    box.appendChild(el('p', null, `<b>${escapeHtml(m.label)}</b>: ${escapeHtml(val)}<br><span class="hint">${escapeHtml(m.desc || '')}</span>`));
  }
}

// ---------------- 上帝面板 ----------------
function syncGodTools() {
  const open = !!(state.godMode && state.godToolsOpen);
  $('#god-drawer').classList.toggle('hidden', !open);
  $('#screen-game').classList.toggle('god-tools-open', open);
  const button = $('#btn-god-tools');
  button.hidden = !state.godMode;
  button.setAttribute('aria-expanded', String(open));
}

function setGodToolsOpen(open, focus = true) {
  state.godToolsOpen = !!(state.godMode && open);
  syncGodTools();
  applyNotesMode(); applySeatsMode();
  if (focus) (state.godToolsOpen ? $('#btn-god-hide') : state.godMode ? $('#btn-god-tools') : $('#btn-gear')).focus({ preventScroll: true });
}

function toggleGod() {
  state.godMode = !state.godMode;
  setGodToolsOpen(state.godMode);
  // 重建消息流：上帝视角从 0 重新拉全量事件
  state.godAfter = 0;
  state.playerAfter = 0;
  state.playerView = null; state.godView = null;
  state.displayedEvents = new Map(); state.nightQueue = []; state.godDebug = null; state.godLogRows = [];
  $('#stream').innerHTML = '';
  $('#god-agent').textContent = ''; $('#log-rows').innerHTML = ''; state.godLogAfter = 0;
  if (state.godMode) { startLogPolling(); } else stopLogPolling();
  // Both stream callbacks freeze the read mode. Recreate both channels, without
  // replacing the human task credentials/draft or unlocking a pending POST.
  if (state.stream || state.godStream) {
    stopStream();
    if (!startStream()) startPollFallback();
  }
  poll();
}

/**
 * 局后结算与复盘（P2-4 + FIN-04 §8.4 分层）。
 *
 * 首层（打开即见）：结束方式（自然结束/手动终止）、胜方、局别（Mock/真实/观战）、
 *   本人角色与最终阵营、得分依据；Mock / 观战 / 平局如实标注，不伪装成正式胜败。
 * 第二层（<details> 展开）：全员信息、时间线回看、个人标注入口、AI 复盘。
 *
 * AI 复盘**不自动触发**调用（要花一次 LLM 调用，由用户点），
 * 且必须一眼看出这段点评是 AI 写的还是规则生成的 —— 失败就明说原因，
 * 不做"看起来像 AI 点评、其实是模板"的静默降级。
 */
function renderCoach(v) {
  const box = $('#coach-panel');
  if (!box) return;
  // 复盘面板占中列下方：布局由 #screen-game.has-coach 决定（CSS grid，不靠 JS 算宽）
  const screen = document.getElementById('screen-game');
  if (!v || !v.finished) {
    box._reviewDisplay?.dispose(); box._reviewDisplay = null;
    box.classList.add('hidden'); box.innerHTML = ''; state.coachSig = null;
    if (screen) screen.classList.remove('has-coach');
    return;
  }
  const needsCheck = state.coachCheckRequired === state.game?.gameId;
  const issue = needsCheck && state.coachIssue?.gameId === state.game?.gameId ? state.coachIssue.issue : null;
  const r = issue ? null : v.review || null;
  // 签名：内容没变就不重绘，否则每次视图更新都会把用户正在读的文本重建一遍
  const sig = `${I18N.getLocale()}|${state.coachSubmitting || ''}|${needsCheck}|${state.coachReadPhase || ''}|${JSON.stringify(issue)}|${r ? r.status : 'none'}|${r?.persistence || ''}|${r ? r.mode || '' : ''}|${r ? r.text || '' : ''}|${r ? r.fallbackReason || '' : ''}|${v.day}|${(v.players || []).filter((p) => p.alive).length}|${v.winner || ''}|${state.gameMeta && state.gameMeta.mock ? 1 : 0}`;
  if (sig + JSON.stringify([r?.displayCopy, r?.displayCopyStatus, r?.displayCopyError]) === state.coachSig) return;
  state.coachSig = sig + JSON.stringify([r?.displayCopy, r?.displayCopyStatus, r?.displayCopyError]);
  box.classList.remove('hidden');
  if (screen) screen.classList.add('has-coach'); // 复盘面板出现时让出中列下方
  const wasOpen = !!box.querySelector('details')?.open, oldScroll = box.scrollTop;
  box._reviewDisplay?.dispose();
  box.innerHTML = '';

  const head = el('div', 'coach-head');
  head.appendChild(ln('h3', null, 'review.title'));
  if (!needsCheck && r && r.status === 'done' && !['failed', 'pending', 'recovery'].includes(r.persistence)) {
    const again = lb('btn ghost small', 'review.regenerate');
    again.disabled = state.coachSubmitting === state.game?.gameId;
    again.addEventListener('click', () => requestCoach(true));
    head.appendChild(again);
  }
  box.appendChild(head);

  // ---- 首层：结果速览（怎么结束的/谁赢/我是谁/我得分）----
  const me = v.me || null;
  const mock = !!(state.gameMeta && state.gameMeta.mock);
  const spectate = !me || !me.role;
  const endKind = I18N.t(v.winner === 'none' ? 'review.early' : 'review.natural');
  const info = me && me.role ? roleInfo(me.role) : null;
  const myScore = me && v.score && Array.isArray(v.score.rows) ? v.score.rows.find((row) => row.seat === me.seat) : null;
  const myTeam = myScore?.team || (me?.role === 'admirer' ? null : info?.team);
  const outcome = I18N.t(!info ? 'review.spectating' : v.winner === 'draw' ? 'game.draw' : v.winner === 'none' ? 'review.early'
    : !['good', 'wolf'].includes(v.winner) || !['good', 'wolf'].includes(myTeam) ? 'review.undetermined'
      : (myTeam === 'wolf') === (v.winner === 'wolf') ? 'review.won' : 'review.lost');
  const row = (key, value) => `<div class="cs-row"><span>${I18N.t(key)}</span><b>${escapeHtml(value)}</b></div>`;
  const facts = [
    row('review.endKind', endKind), row('game.result', window.WWGameLocale.winner(v.winner, I18N.getLocale())),
    row('review.type', I18N.t(mock ? 'review.practice' : 'review.real') + (spectate ? ' · ' + I18N.t('review.spectating') : '')),
    row('game.days', I18N.t('game.day', { n: v.day })), row('game.aliveLabel', `${(v.players || []).filter(p => p.alive).length} / ${(v.players || []).length}`),
  ];
  if (v.usageStats && v.usageStats.calls > 0) {
    const u = v.usageStats;
    facts.push(row('review.usage', I18N.t('review.usageSummary', { calls: u.calls, input: u.promptTokens, cached: u.cachedTokens, output: u.completionTokens })));
  }
  if (info) {
    facts.push(row('game.myRole', `${info.emoji} ${info.name} · ${outcome}${me.alive ? '' : ' · ' + I18N.t('game.dead')}`));
  }
  if (myScore) {
    facts.push(row('game.myScore', I18N.t('game.points', { n: myScore.score })));
    if (myScore.detailEntries?.length) facts.push(row('game.scoreDetails', myScore.detailEntries.map(e => window.WWGameLocale.scoreDetail(e, I18N.getLocale())).join(' · ')));
  }
  const stat = el('div', 'coach-stat', facts.join(''));
  box.appendChild(stat);

  // ---- 第二层：展开后的复盘详情 ----
  const more = el('details', 'coach-more');
  more.open = wasOpen;
  more.appendChild(ln('summary', null, 'review.more'));

  // 全员信息表
  const table = el('div', 'coach-players');
  table.appendChild(ln('h4', null, 'review.allPlayers'));
  const columns = el('div', 'cp-row cp-head');
  for (const key of ['review.seat', 'review.name', 'review.role', 'review.state', 'review.score']) columns.appendChild(ln('span', null, key));
  table.appendChild(columns);
  const rowsHtml = (v.players || []).slice().sort((a, b) => a.seat - b.seat).map((p) => {
    const ri = p.role ? roleInfo(p.role) : null;
    const sr = v.score && Array.isArray(v.score.rows) ? v.score.rows.find((x) => x.seat === p.seat) : null;
    return `<div class="cp-row"><span class="cp-seat">${p.seat}</span>`
      + `<span class="cp-name">${escapeHtml(gamePlayerName(p))}${me && p.seat === me.seat ? I18N.t('game.youSuffix') : ''}</span>`
      + `<span class="cp-role"${ri ? ` style="color:${ri.color}"` : ''}>${ri ? `${ri.emoji}${escapeHtml(ri.name)}` : I18N.t('notes.unknown')}</span>`
      + `<span class="cp-state">${I18N.t(p.alive ? 'game.alive' : 'game.dead')}</span>`
      + `<span class="cp-score">${sr ? sr.score : ''}</span></div>`;
  }).join('');
  table.insertAdjacentHTML('beforeend', rowsHtml);
  more.appendChild(table);

  // 时间线回看 + 个人标注入口（复用现有流程，不重复发起付费生成）
  const tools = el('div', 'btnrow');
  const timelineBtn = lb('btn ghost small', 'review.timeline', 'timeline');
  timelineBtn.addEventListener('click', () => {
    const s = $('#stream');
    if (s) { s.scrollTop = 0; hideNewMsgPill(); }
  });
  tools.appendChild(timelineBtn);
  const annoBtn = lb('btn ghost small', 'notes.heading', 'notes');
  annoBtn.addEventListener('click', () => toggleNotesDrawer());
  tools.appendChild(annoBtn);
  more.appendChild(tools);

  // AI 复盘入口（已有结果优先读取；生成中状态可恢复；失败明确重试；页面切换/刷新不自动重复发起）
  more.appendChild(ln('h4', null, 'review.coaching'));
  if (needsCheck) {
    const warning = ln('p', 'coach-warn', issue ? 'review.issueStatus' : state.coachReadPhase === 'timeout' ? 'game.reviewTimeout' : 'review.readFailed');
    warning.setAttribute('role', 'status');
    const check = lb('btn', 'review.checkStatus'); check.disabled = state.coachSubmitting === state.game?.gameId;
    check.addEventListener('click', () => requestCoach(false, true)); more.append(warning, check);
    if (issue) window.WWReviewReader.mountIssue({ host: more }, { I18N, el, ln }).show(issue);
  }
  if (!r) {
    if (!needsCheck) {
      const btn = lb('btn', state.coachSubmitting === state.game?.gameId ? 'game.reviewLoading' : v.mock ? 'review.ruleAction' : 'game.coach');
      btn.disabled = state.coachSubmitting === state.game?.gameId;
      const row = el('div', 'btnrow');
      row.appendChild(btn);
      more.append(row, ln('div', 'hint', v.mock ? 'review.mockReason' : 'review.paidHint'));
      btn.addEventListener('click', () => requestCoach(false));
    }
  } else if (r.status === 'running') {
    more.appendChild(ln('div', 'coach-body', 'game.reviewLoading'));
  } else if (r.status === 'interrupted') {
    const warning = ln('p', 'coach-body coach-warn', r.mayHaveCharged === false ? 'review.interruptedMock' : 'review.interrupted'); warning.setAttribute('role', 'status');
    more.appendChild(warning);
  } else if (r.status === 'error') {
    more.appendChild(ln('div', 'coach-body coach-warn', 'game.reviewFailed', () => ({ error: I18N.displayText(r.fallbackReason, 'common.unknownError') })));
    if (!needsCheck) {
      const retry = lb('btn', 'game.retryAction');
      retry.disabled = state.coachSubmitting === state.game?.gameId;
      retry.addEventListener('click', () => requestCoach(true));
      more.appendChild(retry);
    }
  } else {
    // 安全（审核 P1-5）：复盘文本是模型输出，必须 textContent；el() 的第三参走 innerHTML
    more.appendChild(ln('div', 'coach-body', 'profile.text', () => ({ text: window.WWGameLocale.reviewText(r, I18N.getLocale()) })));
    more.appendChild(ln('div', `coach-tag${r.mode === 'ai' ? '' : ' coach-warn'}`, r.mode === 'ai' ? 'review.aiTag' : 'review.ruleTag', () => ({ reason: window.WWGameLocale.reviewReason(r, I18N.getLocale()) })));
    const ticket = getGameViewSync().capture();
    const display = window.WWReviewReader.mountDisplay({ host: more, pid: v.ownerProfileId || state.game?.ownerProfileId || state.profileId,
      gameId: state.game.gameId, isAlive: () => getGameViewSync().current(ticket),
      onSaved: () => requestCoach(false, true) }, { api, I18N, el, ln, lb, state });
    box._reviewDisplay = display;
    // The new subtree is connected after this render finishes.
    Promise.resolve().then(() => display.update(r));
    if (['failed', 'pending', 'recovery'].includes(r.persistence)) {
      const status = ln('p', 'coach-warn', r.persistence === 'failed' ? 'review.saveFailed' : r.persistence === 'recovery' ? 'review.recoverySaved' : 'review.saving');
      status.setAttribute('role', 'status'); more.appendChild(status);
      if (!needsCheck && ['failed', 'recovery'].includes(r.persistence)) {
        const retry = lb('btn primary', 'review.retrySave');
        retry.disabled = state.coachSubmitting === state.game?.gameId;
        retry.addEventListener('click', retryCoachSave); more.appendChild(retry);
      }
    }
  }
  box.appendChild(more);
  box.scrollTop = oldScroll;
}

async function requestCoach(regenerate, readOnly = false) {
  const g = state.game, token = g?.playerToken || g?.godToken;
  if (!g || !token || state.coachSubmitting === g.gameId || !readOnly && state.coachCheckRequired === g.gameId) return;
  if (!readOnly && regenerate && !state.view?.mock && !window.confirm(I18N.t('review.regenerateConfirm'))) return;
  if (!readOnly && !window.crypto?.randomUUID) { appendSys(() => I18N.t('review.readFailed')); return; }
  const ticket = getGameViewSync().capture();
  const current = () => getGameViewSync().current(ticket) && state.game?.gameId === g.gameId
    && (state.game?.playerToken || state.game?.godToken) === token;
  const godSeat = Number($('#god-seat')?.value) || 1;
  const body = readOnly ? null : { token, seat: state.view?.me?.seat || godSeat, regenerate: !!regenerate, requestId: window.crypto.randomUUID() };
  state.coachReader?.dispose(); state.coachSubmitting = g.gameId;
  let announced = false;
  const reader = window.WWReviewReader.create({ api, isAlive: current,
    readUrl: `/api/games/${g.gameId}/review?token=${encodeURIComponent(token)}`,
    postUrl: `/api/games/${g.gameId}/review`, postBody: body, onState: (phase, review, issue) => {
      state.coachIssue = issue ? { gameId: g.gameId, issue } : null;
      state.coachReadPhase = phase;
      if (!readOnly && !announced && ['running', 'done', 'error', 'interrupted'].includes(phase)) {
        announced = true; appendSys(() => I18N.t('review.requested'));
      }
      if (['submit-error', 'read-error', 'timeout'].includes(phase)) state.coachCheckRequired = g.gameId;
      else if (!['checking', 'submitting'].includes(phase)) state.coachCheckRequired = null;
      if (review && !issue) state.view.review = review;
      state.coachSig = null; renderCoach(state.view);
    } });
  state.coachReader = reader;
  try { if (readOnly) await reader.read(); else await reader.generate(); }
  finally {
    reader.dispose();
    if (state.coachReader === reader) { state.coachReader = null; state.coachSubmitting = null; }
    if (current()) { state.coachSig = null; renderCoach(state.view); }
  }
}

async function retryCoachSave() {
  const g = state.game, token = g?.playerToken || g?.godToken;
  if (!g || !token || state.coachSubmitting === g.gameId || state.coachCheckRequired === g.gameId) return;
  const ticket = getGameViewSync().capture();
  const current = () => getGameViewSync().current(ticket) && state.game?.gameId === g.gameId
    && (state.game?.playerToken || state.game?.godToken) === token;
  state.coachSubmitting = g.gameId; state.coachSig = null; renderCoach(state.view);
  const reader = window.WWReviewReader.create({ api, isAlive: current,
    readUrl: `/api/games/${g.gameId}/review?token=${encodeURIComponent(token)}`,
    saveUrl: `/api/games/${g.gameId}/review/save`, saveBody: { token }, onState: (phase, review, issue) => {
      state.coachReadPhase = phase; state.coachIssue = issue ? { gameId: g.gameId, issue } : null;
      if (['submit-error', 'read-error', 'timeout'].includes(phase)) state.coachCheckRequired = g.gameId;
      else if (!['checking', 'submitting'].includes(phase)) state.coachCheckRequired = null;
      if (review && !issue) state.view.review = review;
      state.coachSig = null; renderCoach(state.view);
      if (['submit-error', 'read-error', 'timeout'].includes(phase)) appendSys(() => I18N.t('review.readFailed'));
    } });
  try { await reader.retrySave(); await reader.read(); }
  finally {
    reader.dispose();
    if (state.coachSubmitting === g.gameId) state.coachSubmitting = null;
    if (current()) { state.coachSig = null; renderCoach(state.view); }
  }
}

function renderGodStats() {
  const v = state.view;
  const s = v && v.llmStats;
  const t = I18N.t;
  if (!s) { $('#god-stats').innerHTML = `<span class="hint">${t('godstats.waiting')}</span>`; return; }
  const hit = s.promptTokens ? Math.round(100 * s.cachedTokens / s.promptTokens) : 0;
  const ttft = s.ttftCount ? `${Math.round(s.ttftMsTotal / s.ttftCount)}ms (${t('godstats.max', { value: (s.ttftMsMax / 1000).toFixed(1) })})` : '-';
  const tierNames = Object.fromEntries(['minimal', 'low', 'normal', 'high', 'critical', 'flat'].map(key => [key, t('godstats.' + key)]));
  const tierStr = s.byTier
    ? Object.entries(s.byTier).map(([k, n]) => `${escapeHtml(tierNames[k] || k)} ${Number(n) || 0}`).join(' · ')
    : '-';
  const sched = v.scheduler
    ? `<div class="gs-row"><span>${t('godstats.scheduler')}</span><b>${t('godstats.queue', { value: v.scheduler.depth })} · ${t(v.scheduler.busy ? 'godstats.busy' : 'godstats.idle')}`
      + `${v.scheduler.current ? ` · ${escapeHtml(I18N.getLocale() === 'en-US' ? t('godstats.active') : String(v.scheduler.current.label || ''))}` : ''}`
      + ` ｜ ${t('godstats.wait', { avg: v.scheduler.avgWaitMs, max: v.scheduler.maxWaitMs })}</b></div>`
    : '';
  const row = (key, value) => `<div class="gs-row"><span>${t(key)}</span><b>${escapeHtml(String(value))}</b></div>`;
  const ledger = s.requestLedger;
  const ledgerTokens = values => t('godstats.tokens', { input: values.promptTokens, output: values.completionTokens, cached: values.cachedTokens });
  const accounting = ledger ? row('godstats.reservations', ledger.requests) + row('godstats.sent', ledger.sentRequests)
    + row('godstats.outcomes', `${ledger.succeeded} / ${ledger.failed} / ${ledger.cancelled}`)
    + row('godstats.retries', `${ledger.retries} / ${ledger.protocolFallbacks}`)
    + row('godstats.unknown', `${ledger.uncertain} / ${ledger.unknownUsageRequests}`)
    + row('godstats.reported', ledgerTokens(ledger.reported)) + row('godstats.estimated', ledgerTokens(ledger.estimated))
    + `<p class="hint">${t('godstats.scope')}</p>`
    + (ledger.legacyRequests ? `<p class="hint">${t('godstats.legacy', { value: ledger.legacyRequests })}</p>` : '')
    + (ledger.storageStatus === 'pending' ? `<p class="hint" role="status">${t('godstats.storagePending')}</p>` : '') : '';
  // 一行一项的键值表：原来是一串 <p> 塞进网格，"LLM 调用：0 次 ｜ 报错 0 次…" 会各自折行成一大坨读不下去
  $('#god-stats').innerHTML = `
    ${accounting}
    <div class="gs-row"><span>${t('godstats.decisions')}</span><b>${s.calls}</b></div>
    <div class="gs-row"><span>${t('godstats.errors')}</span><b>${s.errors} / ${s.streamedCalls || 0}</b></div>
    <div class="gs-row"><span>${t('godstats.input')}</span><b>${s.promptTokens}<i>${t('godstats.cache', { value: hit })}</i></b></div>
    <div class="gs-row"><span>${t('godstats.output')}</span><b>${s.completionTokens}</b></div>
    <div class="gs-row"><span>${t('godstats.ttft')}</span><b>${ttft}</b></div>
    <div class="gs-row"><span>${t('godstats.tiers')}</span><b>${tierStr}</b></div>${sched}`;
}

let logTimer = null;
function startLogPolling() {
  stopLogPolling();
  logTimer = setInterval(pollLogs, 2000);
  pollLogs();
}
function stopLogPolling() { if (logTimer) { clearInterval(logTimer); logTimer = null; } }

async function pollLogs() {
  if (!state.godMode || !state.game) return;
  const level = $('#log-level').value;
  const mod = $('#log-module').value;
  const g = state.game, ticket = getGameViewSync().captureRead();
  try {
    const r = await api('GET', `/api/games/${g.gameId}/logs?token=${g.godToken}&after=${state.godLogAfter}${level ? `&level=${level}` : ''}${mod ? `&module=${mod}` : ''}`);
    if (!state.godMode || !getGameViewSync().currentRead(ticket) || $('#log-level').value !== level || $('#log-module').value !== mod) return;
    state.godLogRows ||= [];
    for (const row of r.rows) {
      if (row.seq <= state.godLogAfter) continue;
      state.godLogAfter = Math.max(state.godLogAfter, row.seq);
      state.godLogRows.push(row);
    }
    state.godLogRows = state.godLogRows.slice(-400);
    paintGodLogs();
    renderGodStats();
  } catch (_) { /* ignore */ }
}

function paintGodLogs() {
  const box = $('#log-rows');
  if (!box || !state.godMode) return;
  const pinned = streamNearBottom(box), oldScroll = box.scrollTop;
  box.replaceChildren();
  for (const row of state.godLogRows || []) {
    const level = ['debug', 'info', 'warn', 'error'].includes(row.level) ? row.level : 'info';
    const line = el('div', 'log-row');
    line.append(elText('span', 'lv-' + level.toUpperCase(), level.toUpperCase()),
      elText('span', 'lm', '[' + I18N.displayText(String(row.module || ''), 'game.debugOriginal') + ']'));
    const message = elText('span', 'lmsg', I18N.displayText(row.msg, 'game.debugOriginal'));
    if (row.data?.stack) message.append(el('br'), elText('span', 'lstk', I18N.displayText(String(row.data.stack).slice(0, 400), 'game.debugOriginal')));
    line.appendChild(message); box.appendChild(line);
  }
  box.scrollTop = pinned ? box.scrollHeight : oldScroll;
}

$('#god-agent-refresh').addEventListener('click', pollAgent);
async function pollAgent() {
  if (!state.game || !state.godMode) return;
  const g = state.game, ticket = getGameViewSync().captureRead();
  const requestId = state.godDebugRequest = (state.godDebugRequest || 0) + 1;
  const seat = Number($('#god-seat').value || 1);
  const current = () => state.godMode && getGameViewSync().currentRead(ticket) && state.godDebugRequest === requestId && Number($('#god-seat').value || 1) === seat;
  try {
    const r = await api('GET', `/api/games/${g.gameId}/agent?token=${g.godToken}&seat=${seat}`);
    if (!current()) return;
    state.godDebug = { gameId: g.gameId, seat, ...r }; paintAgentDebug();
  } catch (e) {
    if (!current()) return;
    state.godDebug = { gameId: g.gameId, seat, error: e }; paintAgentDebug();
  }
}

function paintAgentDebug() {
  const r = state.godDebug, box = $('#god-agent');
  if (!box || !state.godMode || !r || r.gameId !== state.game?.gameId) return;
  box.textContent = r.error ? '✗ ' + I18N.errorMessage(r.error, r.error.status)
    : I18N.t('game.debugHeader', { seat: r.seat, turns: r.turns, n: r.contextLen }) + '\n\n'
      + (r.tail || []).map(m => `[${I18N.displayText(m.role, 'game.debugOriginal')}] ${I18N.displayText(m.content, 'game.debugOriginal')}`).join('\n\n———\n\n');
}

// ---------------- 启动 ----------------
/** 未揭示牌背：所有真实角色共用同一中性素材和朗读名称。 */
function ensureCardBacks() {
  for (const node of document.querySelectorAll('.flip-back')) {
    let host = node.querySelector('.flip-back-frame');
    if (!host) { host = el('div', 'flip-back-frame'); node.querySelector('.cb-img')?.remove(); node.insertBefore(host, node.firstChild); }
    window.CardFrame.mount(host, { revealed: false, locale: I18N.getLocale() });
  }
}
ensureCardBacks();

/**
 * 导航/操作图标（计划书 §3 第 78 行）的注入点，分两步：
 *   ① 立刻注入那份 shared 的 `<symbol>` 定义 —— 之后任何 JS 拼出来的按钮（齿轮菜单、
 *      弹层标题、行动键）都能直接用 `<use>` 引用，不必各自带一份路径；
 *   ② 等 `DOMContentLoaded` 再画 `[data-ww-icon]` —— **必须晚于 i18n.js 的挂载**
 *      （i18n.js 先加载、先注册，所以它的 applyI18n 先跑），因为 applyI18n 会把
 *      `data-i18n` 元素的 textContent 整块换成词典文案，连同徽记一起抹掉。
 *      切语言时同理（见 switchLangDesktop / m.js 的 toggleLang）。
 */
window.WWIcons.ensureDefs(document);
function mountNavIcons() { window.WWIcons.mount(document); }
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountNavIcons);
else mountNavIcons();
document.addEventListener('ww:languagechange', event => {
  ensureCardBacks();
  if (state.game && state.view) refreshGameLanguage();
  void getProfileLocaleController().changed(event.detail.locale, event.detail.source);
  renderProfileStrip();
  if (state.meta && state.setupDraftProfileId === state.profileId) {
    renderBoardTemplateSelect();
    renderBoardEditor();
    renderRulesEditor();
    renderAiNames(); renderPersonas();
    renderSetupDigest();
  }
  if (!state.game && $('#screen-setup') && !$('#screen-setup').classList.contains('hidden')) checkResume().catch(() => {});
  if (state.cfg) {
    renderPaceSelect($('#cfg-pace') ? $('#cfg-pace').value : state.cfg.pace);
    renderKeyChannels(state.cfg);
    if (state.cfg.hasKey) $('#cfg-key').placeholder = I18N.getLang() === 'en'
      ? `Saved (${state.cfg.apiKeyMasked}); leave blank to keep`
      : `已保存（${state.cfg.apiKeyMasked}），留空则不修改`;
  }
  renderAbout();
  const pairStatus = $('#pairing-status');
  if (pairStatus && !/\d{4,}/.test(pairStatus.textContent || '')) pairStatus.textContent = I18N.getLang() === 'en'
    ? 'LAN pairing is not required. Open this server address on your phone.'
    : '局域网配对：当前无需配对，手机直接访问本服务地址即可。';
  const view = $('#screen-setup') && $('#screen-setup').dataset.view;
  const titleKey = { lobby: 'app.title', history: 'home.history', rulebook: 'home.rulebook', settings: 'home.settingsPage', wizard: 'home.wizardPage' }[view];
  if (titleKey && $('#app-title')) $('#app-title').textContent = I18N.t(titleKey) || $('#app-title').textContent;
  if (view === 'settings' || view === 'wizard') {
    $('#setup-page-title').textContent = I18N.t(view === 'settings' ? 'home.settingsPage' : 'home.wizardPage');
    $('#setup-page-description').textContent = I18N.t(view === 'settings' ? 'home.settingsDescription' : 'home.wizardDescription');
    updateWizardMode();
    if (view === 'wizard' && state.setupDraftProfileId === state.profileId) applySetupStep(Number($('#setup-section').dataset.step || 0));
  }
});

/** Repaint only the already-displayed, authorized events. No stage side effects or broadcaster restart. */
function rerenderGameFlow() {
  const stream = $('#stream');
  if (!stream || !state.displayedEvents) return;
  if (state.timelineReader) { state.timelineReader.repaint(); state.liveSig = ''; state.liveSkel = ''; renderLive(state.view); state.timelineViewport?.remember(); return; }
  const pinned = streamNearBottom(stream), top = stream.getBoundingClientRect().top;
  const anchor = [...stream.querySelectorAll('[data-event-seq]')].find(node => node.getBoundingClientRect().bottom > top);
  const seq = anchor?.dataset.eventSeq, offset = anchor ? anchor.getBoundingClientRect().top - top : 0, oldScroll = stream.scrollTop;
  const fragment = document.createDocumentFragment();
  for (const e of [...state.displayedEvents.values()].sort((a, b) => a.seq - b.seq)) {
    const node = renderEventNode(e, true);
    if (node) {
      node.dataset.eventSeq = String(e.seq);
      if (state.view?.publicDisplays?.[e.seq] || state.view?.privateDisplays?.[e.seq]) window.WWPublicHistoryUI.decorateGameEvent(e, node, gameDisplayEnv());
      fragment.appendChild(node);
    }
  }
  const transient = [...stream.children].filter(node => !node.dataset.eventSeq && node.id !== 'live-typing');
  stream.replaceChildren(fragment, ...transient);
  showRecoveredInput();
  state.liveSig = ''; state.liveSkel = ''; renderLive(state.view);
  if (pinned) scrollBottomInstant(stream);
  else {
    const replacement = seq && stream.querySelector(`[data-event-seq="${seq}"]`);
    stream.scrollTop = replacement ? stream.scrollTop + replacement.getBoundingClientRect().top - top - offset : oldScroll;
  }
}

function gameDisplayEnv() {
  return { state, I18N, el, ln, lb, renderEventNode, openEditor: openLiveHistoryTranslation,
    getPrivateToken: scope => scope === 'god' && state.godMode ? state.game?.godToken
      : !state.godMode && scope === 'player:' + state.view?.me?.seat ? state.game?.playerToken : null,
    getEventNode: seq => $('#stream').querySelector('[data-event-seq="' + seq + '"]'),
    isGameVisible: () => !$('#screen-game').classList.contains('hidden'),
    eventText: e => window.WWGameLocale.event({ ...state.view, roles: state.meta.roles }, e, I18N.getLocale()) };
}

async function openLiveHistoryTranslation(options) {
  let child;
  const closeModalTop = (force = false) => { if (force !== true && child?.vetoClose?.()) return; closeModal(); };
  const launch = (inner, opts) => {
    child = opts;
    const modal = openModal(inner, { onDismiss: closeModalTop, onTeardown: opts.onTeardown });
    modal.classList.add('public-history-modal', 'history-editing');
  };
  return window.WWPublicHistoryUI.openEditor(options, { state, getRequestGuard, I18N, el, elText, ln, lb, api,
    closeModalTop, openModal: launch, sessionStorage, document, confirm, WWIcons: window.WWIcons, DraftStore: window.WWDraftStore });
}
function relocalizeActionbar() {
  const v = state.playerView || state.view;
  if (!v) return;
  if (state.actionSubmitting) {
    state.gameLanguageRefreshPending = true;
    $('#pending-hint').textContent = I18N.t('game.submitting');
    return;
  }
  state.gameLanguageRefreshPending = false;
  const p = v.pending, task = p?.task || null, old = { ...actionState }, ta = $('#action-controls textarea');
  const draft = ta ? { text: ta.value, start: ta.selectionStart, end: ta.selectionEnd, focused: document.activeElement === ta } : null;
  const focusedAction = document.activeElement?.dataset?.action;
  $('#action-controls').dataset.task = ''; updateActionbar(v);
  const same = (state.playerView || state.view)?.pending?.pendingId === p?.pendingId && (state.playerView || state.view)?.pending?.task === task;
  if (!same) return;
  const explode = $('#action-controls [data-action="explode"]'), withdraw = $('#action-controls [data-action="withdraw"]');
  if (explode && old.explode) { explode.checked = true; explode.dispatchEvent(new Event('change', { bubbles: true })); }
  if (withdraw) { withdraw.checked = !!old.withdraw; actionState.withdraw = !!old.withdraw; }
  if (old.target === 0 && $('#action-controls .chip[data-seat="0"]')) {
    actionState.target = 0;
    document.querySelectorAll('#action-controls .chip').forEach(c => c.classList.toggle('sel', c.dataset.seat === '0'));
    if (state.lastView) updateSeats(state.lastView);
  } else if (actionState.candidates.includes(old.target)) selectTarget(old.target);
  const next = $('#action-controls textarea');
  if (next && draft) {
    next.value = draft.text;
    next.setSelectionRange(draft.start, draft.end);
    if (draft.focused) next.focus({ preventScroll: true });
  } else if (focusedAction) $('#action-controls [data-action="' + focusedAction + '"]')?.focus({ preventScroll: true });
  paintActionSync();
}
function refreshGameLanguage() {
  updateHeader(state.view); updateSeats(state.view); renderMyRoleCard(state.playerView || state.view);
  updatePausedBanner(state.view); updateMemoryChip(state.view); relocalizeActionbar(); rerenderGameFlow();
  if (state.newMsgCount) showNewMsgPill();
  if (!$('#notes-drawer').classList.contains('hidden')) renderNotesList();
  const overlay = $('#role-overlay'), me = state.view.me;
  if (me?.role && !overlay.classList.contains('hidden') && $('#flip-front').childElementCount) {
    $('#flip-front').innerHTML = roleArtHtml(); mountRoleArt($('#flip-front'), me.role);
    if (state.roleRevealed) $('#flip-caption').innerHTML = `<div class="r-desc">${escapeHtml(roleInfo(me.role).short)}</div>${me.teammates?.length ? `<div class="r-desc tm">${escapeHtml(I18N.t('game.teamList', { seats: me.teammates.join(', ') }))}</div>` : ''}`;
  }
  const inspection = document.querySelector('.inspect-stage');
  if (inspection?.dataset.roleId) {
    const rid = inspection.dataset.roleId, r = roleInfo(rid), card = inspection.querySelector('.inspect-card');
    window.CardFrame.mount(card, { roleId: rid, revealed: true, name: r.name, locale: I18N.getLocale(), width: card.getBoundingClientRect().width });
    inspection.querySelector('.inspect-desc').textContent = r.short;
    inspection.setAttribute('aria-label', I18N.t('game.inspectAria', { name: r.name }));
  }
  state.coachSig = null; renderCoach(state.view);
  if (state.godMode) { renderGodStats(); paintAgentDebug(); paintGodLogs(); }
  const dot = $('#conn-dot');
  if (dot) dot.title = I18N.t(dot.classList.contains('conn-ok') ? 'game.connected' : 'game.pollFallback');
}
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
  // §5.2：**另一个窗口**切换了当前档案。本窗口若正有未保存的资料/笔记，
  // 决策是 `defer` —— 不弹原生确认框（那是本窗口自己的切档才该问的）、
  // 更不许把本窗口正在填的内容删掉；只如实提示"那边切到了哪个档案，草稿仍归原档案"。
  // 这里读的是 storage 里的**新值**（e.newValue），不是本窗口可能已过期的 state.profileId。
  const decision = window.WWSwitchGuard.decideSwitch({ dirty: hasUnsavedDraft(), source: window.WWSwitchGuard.OTHER_WINDOW });
  if (decision.action === 'defer') {
    const other = (state.profiles || []).find((x) => x.id === e.newValue);
    const status = document.querySelector('#pref-status');
    const text = `${decision.reason}${other ? `（另一窗口切到了「${other.nickname}」）` : ''}`;
    if (status) status.textContent = text;
    else console.info(`[ww] ${text}`);
  }
  await loadProfiles();
  if (!state.game) await checkResume();
});
initSetup().then(async () => {
  if (sessionStorage.getItem('ww_return_home_once') === '1') {
    sessionStorage.removeItem('ww_return_home_once');
    return;
  }
  const saved = window.WWGameDraft.readHandleRaw(localStorage, 'ww_current');
  if (saved) {
    try {
      const g = window.WWGameDraft.parseHandle(saved);
      const v = await api('GET', `/api/games/${g.gameId}/session?token=${g.playerToken || g.godToken}`);
      if (v && v.started && !v.finished && v.inMemory) await resumeGame();
    } catch (_) { /* noop */ }
  }
}).catch((e) => {
  document.body.innerHTML = `<div style="padding:40px;color:#ff8080">初始化失败：${escapeHtml(e.message)}<br>请确认服务已启动（node server.js）</div>`;
});

/**
 * R04（审核 P2）：把一局历史**按服务端游标分页读完**（桌面端）。
 *
 * 为什么不是"把 limit 调大"或"删掉还有更多提示"：服务端早就给了游标契约
 * （GET …/history?after=<seq>&limit=<n> → { rows, total, hasMore, nextAfter }，只下发 visibleTo=all 的
 * 公开事件、且不构造 Game、不取 agentFactory、不调模型），用户看不到底是**前端没接**这条契约。
 *
 * 三条必须成立的行为：
 *   · 续读用上一页的 nextAfter（游标），不是页码 —— 事件集合变化时不会跳条；
 *   · 以 seq 去重（服务端已按 seq 排序），重试或重复点击不会出现重复行；
 *   · 迟到响应一律丢弃：请求自带世代号，且**当前档案**必须还是发起时那个（切档不串数据）。
 * 失败只影响 moreBox：已读内容保留，按钮变「重试」。
 */
async function historyPager(options, extra) {
  return window.WWPublicHistoryUI.paginate({ ...options, moreId: 'pc-history-more' },
    { state, getRequestGuard, I18N, ln, lb, api, ...(extra || {}) });
}
