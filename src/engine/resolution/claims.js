/**
 * claims.js — 宣称账本（B2）
 *
 * 核心思想一句话：**"某人说了什么"是事实，"他说的内容"不是。**
 *
 * 所以宣称的抽取放在引擎侧、由代码完成（不经过模型的嘴）：模型只负责说话，
 * "这句话里包含哪些宣称"由确定性规则扫描出来 —— 模型漏报、或者故意不报，都不会让账本失真。
 * 每条宣称都自带 `verifiedBy: null`：**引擎永远不会替它背书**，
 * 后续只有"真预言家的查验结果""翻牌""终局复盘"这类硬事实才能验证它。
 *
 * 与"硬事实时间线"物理隔开（快照里是两个独立分区）：下一位 AI 读到的是
 * 「某人**声称** 5 号是狼（未经证实）」，而不是「5 号是狼」。
 *
 * 只抽"可核对的知识性宣称"（自认身份 / 查验结果 / 用药），不抽主观判断 ——
 * "我觉得 5 号像狼"是看法，不是宣称，记进账本只会变成噪声。
 */
'use strict';

/** 自认身份的说法（"我是预言家""我跳预言家""我底牌是女巫"…） */
const SELF_PATTERNS = [
  { kind: 'seer', re: /(?:我是|我跳|我认|我底牌是|我这张牌是|我真是)(?:个|一张|一张牌是)?(?:预言家|预言)/ },
  { kind: 'witch', re: /(?:我是|我跳|我认|我底牌是|我这张牌是|我真是)(?:个|一张)?(?:女巫)/ },
  { kind: 'guard', re: /(?:我是|我跳|我认|我底牌是|我这张牌是|我真是)(?:个|一张)?(?:守卫|守护者)/ },
  { kind: 'hunter', re: /(?:我是|我跳|我认|我底牌是|我这张牌是|我真是)(?:个|一张)?(?:猎人)/ },
  { kind: 'villager', re: /(?:我是|我跳|我认|我底牌是|我这张牌是|我真是)(?:个|一张)?(?:村民|平民)/ },
];

/** 知识性宣称：查验结果与用药（N号→value）。座位与结论之间不许出现否定词或标点 ——
 *  没有这个限制，"3号查杀，7号金水" 会被读成「3号查杀」+「7号查杀」+「3号金水」三条假宣称。 */
const FACT_PATTERNS = [
  { kind: 'seer', value: 'wolf', re: /(\d{1,2})\s*号[^。！？\n，,、；不没]{0,4}查杀/g },
  { kind: 'seer', value: 'wolf', re: /查杀\s*(\d{1,2})\s*号/g },
  { kind: 'seer', value: 'good', re: /(\d{1,2})\s*号[^。！？\n，,、；不没]{0,4}金水/g },
  { kind: 'seer', value: 'good', re: /金水\s*(\d{1,2})\s*号/g },
  { kind: 'seer', value: 'wolf', re: /(?:验了|查验了|验的|验过)[^。！？\n，,]{0,4}(\d{1,2})\s*号[^。！？\n，,；不没]{0,4}(?:是)?\s*(?:狼|狼人)/g },
  { kind: 'seer', value: 'good', re: /(?:验了|查验了|验的|验过)[^。！？\n，,]{0,4}(\d{1,2})\s*号[^。！？\n，,；不没]{0,4}(?:是)?\s*(?:好人|金水)/g },
  { kind: 'witch', value: 'save', re: /(?:救了|捞了|救的|救过)(?:他|她)?\s*(\d{1,2})\s*号/g },
  { kind: 'witch', value: 'poison', re: /(?:毒了|毒的|毒过)\s*(\d{1,2})\s*号/g },
];

/** 否定/假设的前缀：命中这些就当"没有宣称"（"我不是预言家""如果我是预言家"） */
const GUARD = /(?:不|没|别|非|如果|假如|要是|倘若|假设|哪怕|就算|他说|他说他|他称|自称是别人)$/;

/** 取匹配点之前的一小段，用于判断否定/假设语境 */
function guardedAt(text, index) {
  const before = text.slice(Math.max(0, index - 8), index);
  return GUARD.test(before);
}

/** 座位号合法区间（1..seatCount），过滤"2024 号"这类误匹配 */
function validSeat(n, seatCount) {
  return Number.isInteger(n) && n >= 1 && n <= seatCount;
}

/** 去重后追加一条宣称 */
function addClaim(out, seen, claim) {
  const key = `${claim.kind}|${claim.subject}|${claim.value}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push(claim);
}

/** 扫描中文自认身份 */
function scanChineseSelf(s, out, seen) {
  for (const p of SELF_PATTERNS) {
    const m = p.re.exec(s);
    if (m && !guardedAt(s, m.index)) addClaim(out, seen, { kind: p.kind, subject: 0, value: 'self', source: 'engine' });
  }
}

/** 宣称匹配点之前（同一分句内）出现这些说法，说明是在转述/引用别人的查验 */
const REPORT_BEFORE = [
  /(?:听|听说|听闻)[^。！？\n；;]{0,8}?(?:说|讲|报|称|提到|表示|透露)/,
  /(?:引用|转述|转引|据说|据称)/,
  /\d{1,2}号(?:说|讲|报|称|声称|表示|提到|引用|透露|认为|觉得)/,
  /\d{1,2}号(?:给|跟|对|向|替|帮)$/,
  /(?:^|[，,；;])(?:他|她|他们|别人|对方)(?:说|讲|报|称)/,
];

/** 匹配片段内「某座位 + 转述动词 + 另一座位」：前一个座位替后一个座位报查验 */
const REPORT_INSIDE = /(\d{1,2})号(?:给|跟|对|向|替|帮|说|讲|报|称|声称|表示|提到|引用|透露|发|送|跳|认|验|查)[^，,。；;\n]{0,4}?(\d{1,2})号/g;

/** 并列座位前缀：如「3号和4号都是金水」里的「3号和」 */
const PARALLEL_BEFORE = /(\d{1,2})号(?:和|与|跟|及|、)$/;

/** 同一句并行查验多个座位（如「我验了3号和4号，都是金水」） */
const PARALLEL_CHECK = /(?:验了|查验了|验的|验过)((?:\d{1,2}号[和与跟及、]?){2,})[，,]?(?:都是|均为|都|均)(?:是)?(?:好人|金水)/g;

/** 中文匹配前去掉空白：ISS 原文「3 号给 4 号发金水」与带空格写法按同一句处理（英文在原文上扫描） */
function compactZh(s) {
  return s.replace(/[ \t\u3000]+/g, '');
}

/** 取匹配点之前、同一句内的前文（句子分隔符：。！？换行；最多 30 字） */
function clauseBefore(text, index) {
  const before = text.slice(Math.max(0, index - 30), index);
  let cut = -1;
  for (const ch of ['。', '！', '？', '\n', '；', ';']) cut = Math.max(cut, before.lastIndexOf(ch));
  return before.slice(cut + 1);
}

/** 前文是否落在未闭合引号内（「」『』“” / 半角双引号） */
function insideQuote(before) {
  const opens = (before.match(/[「『“]/g) || []).length;
  const closes = (before.match(/[」』”]/g) || []).length;
  return opens > closes || (before.match(/"/g) || []).length % 2 === 1;
}

/** 匹配点前文是否在转述/引用他人查验 */
function reportedBefore(text, index) {
  const before = clauseBefore(text, index);
  if (insideQuote(before)) return true;
  for (const re of REPORT_BEFORE) if (re.test(before)) return true;
  return false;
}

/** 匹配片段内是否出现「某座位向另一座位报查验」的转述关系 */
function reportedInMatch(matchText) {
  for (const m of matchText.matchAll(REPORT_INSIDE)) {
    if (Number(m[1]) !== Number(m[2])) return true;
  }
  return false;
}

/** 匹配片段里的座位号（按出现顺序） */
function matchSeats(matchText) {
  const seats = [];
  for (const m of matchText.matchAll(/(\d{1,2})号/g)) seats.push(Number(m[1]));
  return seats;
}

/** 该匹配是否属于转述他人查验（含座位在前接「验了/查杀」的转述） */
function reportedMatch(s, matchText, index) {
  if (reportedBefore(s, index) || reportedInMatch(matchText)) return true;
  const seatLead = /\d{1,2}号(?:昨晚|昨夜|夜里|晚上|白天)?$/.test(clauseBefore(s, index));
  return seatLead && /^(?:验了|查验了|验的|验过|查杀)/.test(matchText);
}

/** 若座位号合法，记一条查验/用药宣称 */
function pushFact(ctx, p, seat) {
  if (!validSeat(seat, ctx.seatCount)) return;
  addClaim(ctx.out, ctx.seen, { kind: p.kind, subject: seat, value: p.value, source: 'engine' });
}

/** 处理单个查验匹配：跳过否定/转述；并列座位逐个记账，单座位直接记账（含并列前缀座位） */
function recordFact(ctx, p, m) {
  if (guardedAt(ctx.s, m.index) || reportedMatch(ctx.s, m[0], m.index)) return;
  const seats = matchSeats(m[0]);
  if (seats.length > 1) {
    for (const seat of seats) pushFact(ctx, p, seat);
    return;
  }
  const parallel = PARALLEL_BEFORE.exec(clauseBefore(ctx.s, m.index));
  if (parallel) pushFact(ctx, p, Number(parallel[1]));
  pushFact(ctx, p, Number(m[1]));
}

/** 处理「我验了3号和4号，都是金水」这类并行查验（前有座位主语时视为转述，不记账） */
function recordParallelCheck(ctx, p, m) {
  if (guardedAt(ctx.s, m.index) || reportedBefore(ctx.s, m.index)) return;
  if (/\d{1,2}号(?:昨晚|昨夜|夜里|晚上|白天)?$/.test(clauseBefore(ctx.s, m.index))) return;
  for (const seat of matchSeats(m[1])) pushFact(ctx, p, seat);
}

/** 扫描中文查验/用药宣称 */
function scanChineseFacts(s, seatCount, out, seen) {
  const ctx = { s, seatCount, out, seen };
  const good = { kind: 'seer', value: 'good' };
  for (const m of s.matchAll(PARALLEL_CHECK)) recordParallelCheck(ctx, good, m);
  for (const p of FACT_PATTERNS) {
    // 一律用 /g 迭代：非全局正则的 exec 每次都从头匹配，`continue` 会让 while 永远不前进（实测死循环）。
    const re = p.re.global ? p.re : new RegExp(p.re.source, `${p.re.flags}g`);
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s))) recordFact(ctx, p, m);
  }
}

/** 英文宣称是否处于假设/转述语境 */
function isEnglishGuarded(s, index) {
  return /\b(?:if|unless|suppose|imagine|assuming|said|says|claimed|claims|wrote|asked|quoted)\b[^.!?\n]{0,45}$/i
    .test(s.slice(Math.max(0, index - 80), index)) || /[“"]\s*$/.test(s.slice(0, index));
}

/** 英文自认身份 */
function scanEnglishSelf(s, out, seen) {
  const names = { seer: 'seer', witch: 'witch', guard: 'guard', hunter: 'hunter', villager: 'villager' };
  for (const m of s.matchAll(/\b(?:I am|I'm|I claim(?: to be)?|my role is)\s+(?:the\s+|a\s+)?(seer|witch|guard|hunter|villager)\b/gi)) {
    if (!isEnglishGuarded(s, m.index)) addClaim(out, seen, { kind: names[m[1].toLowerCase()], subject: 0, value: 'self', source: 'engine' });
  }
}

/** 英文查验结果 */
function scanEnglishChecks(s, seatCount, out, seen) {
  for (const m of s.matchAll(/\bI\s+(?:checked|inspected)\s+(?:seat|player)\s*#?(\d{1,2})\s+(?:(?:and found|as|is|was)\s+)?(?:a\s+|the\s+)?(werewolf|wolf|good|innocent|villager)\b/gi)) {
    if (!isEnglishGuarded(s, m.index) && validSeat(Number(m[1]), seatCount)) {
      addClaim(out, seen, { kind: 'seer', subject: Number(m[1]), value: /wolf/i.test(m[2]) ? 'wolf' : 'good', source: 'engine' });
    }
  }
}

/** 英文用药宣称 */
function scanEnglishWitch(s, seatCount, out, seen) {
  for (const m of s.matchAll(/\bI\s+(saved|poisoned)\s+(?:seat|player)\s*#?(\d{1,2})\b/gi)) {
    if (!isEnglishGuarded(s, m.index) && validSeat(Number(m[2]), seatCount)) {
      addClaim(out, seen, { kind: 'witch', subject: Number(m[2]), value: /^saved$/i.test(m[1]) ? 'save' : 'poison', source: 'engine' });
    }
  }
}

/** 扫描最小限度的英文明确宣称 */
function scanEnglishClaims(s, seatCount, out, seen) {
  scanEnglishSelf(s, out, seen);
  scanEnglishChecks(s, seatCount, out, seen);
  scanEnglishWitch(s, seatCount, out, seen);
}

/**
 * 从一段发言里扫描宣称（确定性，纯函数）
 * @param {string} text  发言正文
 * @param {number} seatCount  座位总数
 * @returns {Array<{kind,subject,value,source}>}  subject=0 表示"自认身份"
 */
function claimScan(text, seatCount = 12) {
  const s = typeof text === 'string' ? text : '';
  if (!s.trim()) return [];
  const out = [];
  const seen = new Set();
  const zh = compactZh(s);
  scanChineseSelf(zh, out, seen);
  scanChineseFacts(zh, seatCount, out, seen);
  scanEnglishClaims(s, seatCount, out, seen);
  return out;
}

/** 归一化一条待合并宣称；非法返回 null */
function normalizeClaim(c, seatCount) {
  if (!c || typeof c !== 'object') return null;
  const kind = String(c.kind || '');
  if (!['seer', 'witch', 'guard', 'hunter', 'villager', 'other'].includes(kind)) return null;
  const subject = Number(c.subject) || 0;
  if (subject && !validSeat(subject, seatCount)) return null;
  const value = String(c.value || '').slice(0, 16);
  if (!value) return null;
  return { kind, subject, value };
}

/** 合并时去重追加一条宣称 */
function addMerged(out, seen, claim, source) {
  const key = `${claim.kind}|${claim.subject}|${claim.value}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push({ ...claim, source });
}

/** 合并"引擎扫描"与"模型自报"：引擎优先，模型补漏（去重，来源标清） */
function mergeClaims(scanned, selfReported, seatCount = 12) {
  const out = [];
  const seen = new Set();
  for (const c of Array.isArray(scanned) ? scanned : []) {
    const claim = normalizeClaim(c, seatCount);
    if (claim) addMerged(out, seen, claim, 'engine');
  }
  for (const c of Array.isArray(selfReported) ? selfReported : []) {
    const claim = normalizeClaim(c, seatCount);
    if (claim) addMerged(out, seen, claim, 'ai');
  }
  return out;
}

const KIND_NAME = { seer: '预言家', witch: '女巫', guard: '守卫', hunter: '猎人', villager: '村民', other: '身份' };
const KIND_NAME_EN = { seer: 'Seer', witch: 'Witch', guard: 'Guard', hunter: 'Hunter', villager: 'Villager', other: 'role' };

/** 英文“针对某座位”的宣称文案；无匹配返回 null */
function renderSeatClaimEn(d) {
  if (d.kind === 'seer' && d.value === 'wolf') return `claims Seat ${d.subject} is a wolf (check-kill)`;
  if (d.kind === 'seer' && d.value === 'good') return `claims Seat ${d.subject} is good (gold-water)`;
  if (d.kind === 'witch' && d.value === 'save') return `claims saving Seat ${d.subject} last night`;
  if (d.kind === 'witch' && d.value === 'poison') return `claims poisoning Seat ${d.subject} last night`;
  return null;
}

/** 英文宣称文案 */
function renderClaimEn(d) {
  const kind = KIND_NAME_EN[d.kind] || 'role';
  if (!d.subject) return `claims to be ${kind}`;
  return renderSeatClaimEn(d) || `claims relation to Seat ${d.subject} (${d.value})`;
}

/** 中文“针对某座位”的宣称文案；无匹配返回 null */
function renderSeatClaimZh(d) {
  if (d.kind === 'seer' && d.value === 'wolf') return `声称 ${d.subject}号 是狼（查杀）`;
  if (d.kind === 'seer' && d.value === 'good') return `声称 ${d.subject}号 是好人（金水）`;
  if (d.kind === 'witch' && d.value === 'save') return `声称昨晚救了 ${d.subject}号`;
  if (d.kind === 'witch' && d.value === 'poison') return `声称昨晚毒了 ${d.subject}号`;
  return null;
}

/** 中文宣称文案 */
function renderClaimZh(d) {
  const kind = KIND_NAME[d.kind] || '身份';
  if (!d.subject) return `自称${kind}`;
  return renderSeatClaimZh(d) || `声称与 ${d.subject}号 有关（${d.value}）`;
}

/** 把一条宣称渲染成人话（快照的"公开宣称"分区用，前缀由调用方补"某人声称"） */
function renderClaim(c, locale = 'zh-CN') {
  const d = c || {};
  return String(locale || '').startsWith('en') ? renderClaimEn(d) : renderClaimZh(d);
}

module.exports = { claimScan, mergeClaims, renderClaim, SELF_PATTERNS, FACT_PATTERNS };
