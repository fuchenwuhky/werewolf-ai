/**
 * memory.js — L1 长期记忆流与检索（P2-5）
 *
 * 重构前：跨天记忆（每天一段"纪要"）是**按天全量拼接**的，超预算就"丢最旧的"。
 * 两个具体问题：
 *   ① 一条"第 1 天 3 号跳预言家"可能比"第 5 天 9 号打了个哈欠"重要得多，但先被丢掉的是前者；
 *   ② 一天的纪要是一整块，无法只保留其中有用的那一句。
 *
 * 现在把纪要拆成**原子条目**，每条规定性地打两个分：
 *   · recency（新近度）：按天数指数衰减——今天的事天然更该记得；
 *   · importance（重要性）：按关键词计价——死亡、跳身份、查验、被投、狼队刀口、与我有关……
 *   · relevance（相关度）：与"此刻要做的决定"的重合度——正在盘谁的票，就该想起关于谁的记忆。
 * 三者线性加权排序（Generative Agents memory stream 的简化版，去掉其 LLM 打分以省调用）。
 *
 * 三条硬约束（都很容易被后续改动破坏，故写在这里）：
 *   1. **确定性**：打分只用 (text, day, query)，不碰 Date.now / Math.random / 对象遍历顺序。
 *      决策 journal 靠 promptHash 命中重放，上下文只要不可复现，"省调用"就会变成"两次答案不一样"。
 *   2. **装得下就不检索**：总 token 未超预算时，条目**原样按天拼接**（与重构前逐字一致），
 *      绝不因为"检索"而在短局里少给上下文。全量拼接只在长局里才会超预算。
 *   3. **不静默丢内容**：一旦发生取舍，就把"保留 N / 共 M 条"写进上下文，
 *      让 AI（和看上帝面板的人）知道记忆被裁剪过，而不是以为那就是全部。
 */
'use strict';
const { estimateTokens } = require('../accounting/tokens');

/** 重要性关键词表：命中即加分（确定性，无 LLM）。权重是"这条信息对判断局势值多少"。 */
const IMPORTANCE_HINTS = [
  { re: /(出局|死亡|被刀|倒牌|死了|阵亡|\b(?:died|dead|death|killed|eliminated)\b)/i, w: 3.0, why: '死亡事实' },
  { re: /(放逐|投票|票型|投给|归票|警徽流|警徽|\b(?:exil(?:e|ed)|vot(?:e|ed|es|ing)|ballots?|sheriff|badge)\b)/i, w: 2.4, why: '票型与警徽' },
  { re: /(预言家|查验|金水|查杀|悍跳|对跳|跳|\b(?:seer|check(?:ed|s)?|inspect(?:ed|ion)?|claim(?:ed|s)?|counterclaim(?:ed|s)?)\b)/i, w: 2.4, why: '身份声明' },
  { re: /(女巫|解药|毒药|守卫|守|摄梦|狼美人|魅惑|猎人|开枪|白狼王|自爆|骑士|决斗|\b(?:witch|antidote|poison|guard|dreamer|charm(?:ed)?|hunter|shot|shoot|explode|knight|duel)\b)/i, w: 1.8, why: '技能信息' },
  { re: /(我是|我自己|我的|对我|相信我|怀疑我|投我|刀我|查我|\b(?:I am|I used|my|myself|(?:trust|suspect|vote|kill|check) me)\b)/i, w: 2.0, why: '与我直接相关' },
  { re: /(狼|好人|队友|同伙|阵营|\b(?:wolf|wolves|werewolf|good|innocent|teammates?|faction)\b)/i, w: 1.2, why: '阵营判断' },
  { re: /(矛盾|破绽|可疑|不对劲|逻辑|\b(?:contradict(?:ion|s|ed)?|suspici(?:on|ous)|inconsisten(?:t|cy)|logic)\b)/i, w: 1.4, why: '推理结论' },
];

/** 一日纪要里以这些符号开头的行视为独立条目 */
const BULLET = /^\s*(?:[-•·*◆◇]|\d+[.、)])\s*/;
/** 超长条目的切分阈值（字符）：模型不按项目符号输出时，一整段可能几百 token，
 *  那样"检索"会退化成"全有或全无"——单条就超过预算，只能整条塞进去或整条丢掉。 */
const LONG_ENTRY_CHARS = 120;
/** 句子边界（中文标点后切）：只在超长条目上使用，正常条目不动 */
const SENTENCE = /(?<=[。！？；])/;

/** 句点在缩写或大写首字母之后时不算句子边界（英文专用，纯字面量匹配） */
const ABBREV_TAIL = /(?:\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e)|(?:^|\s)[A-Z])$/i;

/**
 * 双引号字符的状态转移。
 *
 * 约定：`\"` 转义不参与开合判定；只有后面还存在配对的 `"` 时才进入引号态
 * （孤引号只当普通字符，否则一个笔误就能吞掉整段）。
 *
 * @param {string} text 全文
 * @param {number} i 当前下标
 * @param {string|null} quote 进入本轮的引号状态
 * @returns {{quote: string|null, closed: boolean}} 新引号状态；closed 表示本字符闭合了一个引号
 */
function doubleQuoteStep(text, i, quote) {
  if (quote === '"') return { quote: null, closed: true };
  // 无配对引号时不进入引号态
  if (!quote && text.indexOf('"', i + 1) >= 0) return { quote: '"', closed: false };
  return { quote, closed: false };
}

/**
 * 引号状态机单步：只处理引号开合，不判断句子边界。
 *
 * @param {string} text 全文
 * @param {number} i 当前下标
 * @param {string|null} quote 进入本轮的引号状态
 * @returns {{quote: string|null, closed: boolean}} 新引号状态与"本字符是否闭合引号"
 */
function quoteStep(text, i, quote) {
  const c = text[i];
  if (c === '"' && text[i - 1] !== '\\') return doubleQuoteStep(text, i, quote);
  // 中文左引号同样要求后面能找到配对右引号
  if (c === '“' && !quote && text.indexOf('”', i + 1) >= 0) return { quote: '”', closed: false };
  // 闭引号（含"被转义的双引号"）：与既有行为一致，转义不改变闭合判定
  if (c === quote) return { quote: null, closed: true };
  return { quote, closed: false };
}

/**
 * 句子边界候选位置：句末标点本身，或"闭引号紧跟句末标点"时的那个标点。
 *
 * @param {string} text 全文
 * @param {number} i 当前下标
 * @param {boolean} closed 本字符是否闭合了引号
 * @returns {number} 候选边界下标；无候选返回 -1
 */
function sentenceEnd(text, i, closed) {
  if (/[.!?]/.test(text[i])) return i;
  if (closed && /[.!?]/.test(text[i - 1])) return i - 1;
  return -1;
}

/**
 * 判断候选句点是否只是缩写/大写首字母后的点（是则不切句）。
 *
 * @param {string} text 全文
 * @param {number} start 当前句起点
 * @param {number} punctuation 候选句点位置
 * @returns {boolean} true 表示这不是句子边界
 */
function isAbbreviation(text, start, punctuation) {
  if (text[punctuation] !== '.') return false;
  return ABBREV_TAIL.test(text.slice(Math.max(start, punctuation - 40), punctuation));
}

/**
 * 越过紧跟句末标点的收尾括号（`.)`、`!]` 要算进同一句）。
 *
 * @param {string} text 全文
 * @param {number} from 起点（句末标点之后）
 * @returns {number} 首个非收尾括号字符的下标
 */
function skipClosers(text, from) {
  let end = from;
  while (/[)\]]/.test(text[end] || '')) end++;
  return end;
}

/**
 * Deterministic English boundaries; no word slicing, decimal/abbreviation or balanced quote fragments.
 *
 * 逐字符扫描并按上述纯函数推进状态；只在真正的句末标点处切分，切不动就整句保留
 * （宁可给出一条超长条目，也不制造"半句话记忆"）。
 *
 * @param {string} text 待切分的英文文本
 * @returns {string[]} 句子数组（已去首尾空白，空句不产生条目）
 */
function englishSentences(text) {
  const out = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const step = quoteStep(text, i, quote);
    quote = step.quote;
    const punctuation = sentenceEnd(text, i, step.closed);
    // 引号内不切句：引文里的句点不是边界
    if (punctuation < 0 || quote) continue;
    if (isAbbreviation(text, start, punctuation)) continue;
    const end = skipClosers(text, i + 1);
    // 句末标点后必须跟空白，否则视为词内点（小数、域名等）
    if (end < text.length && !/\s/.test(text[end])) continue;
    const sentence = text.slice(start, end).trim();
    if (sentence) out.push(sentence);
    start = end;
    i = end - 1;
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/**
 * 句子切分：英文走确定性英文边界，中文按句末标点切。
 *
 * @param {string} text 待切文本
 * @param {boolean} en 是否英文（en-US）
 * @returns {string[]} 句子数组（已去首尾空白，空串被丢弃）
 */
function sentencesOf(text, en) {
  if (en) return englishSentences(String(text));
  const parts = String(text).split(SENTENCE);
  // 逐句去首尾空白，并丢弃切分产生的空串
  return parts.map((s) => s.trim()).filter(Boolean);
}

/**
 * 贪心聚句：把句子按 ≤ LONG_ENTRY_CHARS 拼成片段，不产生碎片。
 *
 * @param {string[]} sentences 句子数组
 * @param {boolean} en 英文片段之间补空格，中文直接相接
 * @returns {string[]} 片段数组（保持原句顺序）
 */
function packSentences(sentences, en) {
  const out = [];
  let cur = '';
  for (const s of sentences) {
    const joined = cur + (cur && en ? ' ' : '') + s;
    if (cur && joined.length > LONG_ENTRY_CHARS) { out.push(cur); cur = s; } else cur = joined;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * 无标点超长片段的硬切：保证单条不会无限大。
 *
 * 只在非英文、非严格预算下使用——生产预算选择宁可整条丢弃，也不做硬切。
 *
 * @param {string[]} pieces 片段数组
 * @returns {string[]} 硬切后的片段数组
 */
function hardSplit(pieces) {
  const hard = [];
  for (const piece of pieces) {
    if (piece.length <= LONG_ENTRY_CHARS * 2) { hard.push(piece); continue; }
    for (let i = 0; i < piece.length; i += LONG_ENTRY_CHARS) hard.push(piece.slice(i, i + LONG_ENTRY_CHARS));
  }
  return hard;
}

/**
 * 把一段长文本按句子聚合成若干 ≤ LONG_ENTRY_CHARS 的片段（贪心，不产生碎片）。
 *
 * 生产预算选择必须整句保留或整句丢弃：超长无标点句是一条原子条目，
 * 不做"120 字一段"的假记忆。
 *
 * @param {string} text 待切文本
 * @param {{locale?: string, strictBudget?: boolean}} [opts] 语言与严格预算开关
 * @returns {string[]} 片段数组
 */
function splitLong(text, opts = {}) {
  const en = opts.locale === 'en-US';
  const out = packSentences(sentencesOf(text, en), en);
  // 严格预算与英文都只按整句切分，不做字符级硬切
  if (opts.strictBudget || en) return out;
  return hardSplit(out);
}

/**
 * 纪要行 → 条目文本：项目符号行另起一条，非符号行并入上一条（续行）。
 *
 * 约定：先去符号再去空白；去完为空的"伪符号行"直接丢弃，不产生空条目，
 * 也不充当续行分隔。
 *
 * @param {string[]} lines 已去空白、已去空行的行数组
 * @returns {string[]} 条目文本数组（保持原文顺序）
 */
function groupDigestLines(lines) {
  const items = [];
  let current = null;
  for (const line of lines) {
    const isBullet = BULLET.test(line);
    const cleaned = line.replace(BULLET, '').trim();
    if (!cleaned) continue;
    if (isBullet || current === null) {
      if (current) items.push(current);
      current = cleaned;
    } else {
      current += ' ' + cleaned; // 续行并入上一条
    }
  }
  if (current) items.push(current);
  return items;
}

/**
 * 超长条目按句子切细：检索需要粒度，否则一条就撑爆预算。
 *
 * @param {string[]} items 条目文本数组
 * @param {object} opts 切分选项（透传给 splitLong：locale / strictBudget）
 * @returns {string[]} 原子条目文本数组
 */
function atomize(items, opts) {
  const atoms = [];
  for (const item of items) {
    if (item.length > LONG_ENTRY_CHARS) atoms.push(...splitLong(item, opts));
    else atoms.push(item);
  }
  return atoms;
}

/**
 * 纪要文本 → 原子条目（无项目符号时整天作为一条；超长条目再按句子切细）。
 *
 * @param {string} text 一天的纪要文本
 * @param {number} day 该纪要所属天数（写进条目的 day 字段）
 * @param {object} [opts] 切分选项（locale / strictBudget）
 * @returns {Array<{day: number, index: number, text: string}>} 条目数组
 */
function splitDigest(text, day, opts = {}) {
  // 逐行去首尾空白并丢弃空行：空行既不产生条目，也不充当续行分隔
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const atoms = atomize(groupDigestLines(lines), opts);
  // index 是条目在当天的出现序，用作并列打分时的稳定排序兜底
  return atoms.map((t, i) => ({ day, index: i, text: t }));
}

/** 一天的纪要 → 条目数组（兼容 Map<day, text> 结构） */
function toEntries(digests, opts = {}) {
  const entries = [];
  // 天数升序：Map 的插入序不代表时间序，先排序才能保证拼接结果逐字可复现
  const days = [...digests.keys()].sort((a, b) => a - b);
  for (const d of days) entries.push(...splitDigest(digests.get(d), d, opts));
  return entries;
}

/** 出现过的座位号（用于相关度比对） */
function seatsIn(text) {
  const out = new Set();
  for (const m of String(text).matchAll(/(\d+)\s*号/g)) out.add(Number(m[1]));
  for(const m of String(text).matchAll(/\b(?:seats?|players?)\s*#?\d{1,2}\b(?:(?:\s*,\s*|\s+(?:and|or)\s+)(?:(?:seat|player)\s*)?#?\d{1,2}\b)*/gi))
    for(const n of m[0].matchAll(/\d+/g))if(Number(n[0])>0)out.add(Number(n[0]));
  return out;
}

/** 重要性 0~10（确定性关键词计价；越具体的事件越重要） */
function importanceOf(text) {
  let score = 0;
  const hits = [];
  for (const h of IMPORTANCE_HINTS) {
    if (h.re.test(text)) { score += h.w; hits.push(h.why); }
  }
  // 条目越长通常信息越多，但收益递减（避免长段落靠长度霸榜）
  score += Math.min(1.5, text.length / 60);
  return { score: Math.min(10, Number(score.toFixed(3))), why: hits };
}

/** 新近度 0~1：以"当前天"为 1，每天按半衰期衰减 */
function recencyOf(day, nowDay, halfLife = 3) {
  const age = Math.max(0, nowDay - day);
  return Math.pow(0.5, age / halfLife);
}

/**
 * 相关度 0~1：与当前决策的座位/话题重合度。
 *
 * 座位项与词项各占一项权重（等权平均）；query 为空表示"不检索"，直接返回 0，
 * 这样调用方可以靠 0 分区分"没有线索"与"线索都不命中"。
 *
 * @param {{text: string}} entry 记忆条目
 * @param {{seats?: Set<number>, terms?: string[]}|null} query 决策线索
 * @returns {number} 0~1 的相关度
 */
function relevanceOf(entry, query) {
  if (!query) return 0;
  let hit = 0;
  let total = 0;
  if (query.seats && query.seats.size) {
    const s = seatsIn(entry.text);
    total += 1;
    // 只要条目提到"此刻在盘的任何一个座位"就算命中，不要求全部重合
    if ([...s].some((x) => query.seats.has(x))) hit += 1;
  }
  if (query.terms && query.terms.length) {
    total += 1;
    const t = entry.text.toLowerCase();
    // 词条任一对上即命中（子串匹配、大小写不敏感）
    if (query.terms.some((w) => w && t.includes(String(w).toLowerCase()))) hit += 1;
  }
  return total ? hit / total : 0;
}

const WEIGHTS = { recency: 1.0, importance: 0.6, relevance: 1.6 };

/** 综合打分（纯函数；同分时用 day/index 兜底，保证顺序稳定可复现） */
function scoreOf(entry, { nowDay, query }) {
  const imp = importanceOf(entry.text);
  const rec = recencyOf(entry.day, nowDay);
  const rel = relevanceOf(entry, query);
  return {
    score: Number((WEIGHTS.recency * rec + WEIGHTS.importance * (imp.score / 10) * 2 + WEIGHTS.relevance * rel).toFixed(6)),
    recency: Number(rec.toFixed(6)), importance: imp.score, relevance: Number(rel.toFixed(6)), why: imp.why,
  };
}

/**
 * 排序：分数降序 → 天降序 → 条目序升序。
 *
 * 三个兜底键只为消除并列时的歧义：同分同天的条目顺序必须每次相同，
 * 否则 promptHash 命中重放会对不上。
 *
 * @param {Array<object>} entries 条目数组
 * @param {{nowDay: number, query: object|null}} opts 打分参数
 * @returns {Array<object>} 已排序条目（附加 _i 原始序号与打分明细）
 */
function rankEntries(entries, opts) {
  // 先记下原始序号 _i：它是最后一级兜底键
  const scored = entries.map((e, i) => ({ ...e, _i: i, ...scoreOf(e, opts) }));
  // 分数降序 → 天降序 → 条目序升序 → 原始序升序
  return scored.sort((a, b) => b.score - a.score || b.day - a.day || a.index - b.index || a._i - b._i);
}

/**
 * 按天分组渲染（保持与既有格式一致，便于对读）。
 *
 * 输出形状是提示词契约的一部分：天升序、每天一行标题 + 若干 `- ` 前缀条目，
 * 天之间以换行相接。任何"看起来更整齐"的改动都会改变模型看到的字节。
 *
 * @param {Array<object>} entries 条目数组
 * @param {{locale?: string}} [opts] 渲染选项（en-US 用英文标题）
 * @returns {string} 渲染后的纪要文本（无条目时为空串）
 */
function renderByDay(entries,opts={}) {
  const byDay = new Map();
  for (const e of entries) {
    if (!byDay.has(e.day)) byDay.set(e.day, []);
    byDay.get(e.day).push(e.text);
  }
  const parts = [];
  // 天数升序输出：保证同一批条目每次渲染出的字节完全一致
  const days = [...byDay.keys()].sort((a, b) => a - b);
  for (const day of days) {
    const lines = byDay.get(day);
    // 每条前缀 "- "：与重构前的纪要行格式逐字一致（模型见过这个格式）
    parts.push((opts.locale==='en-US'?`◆ Day ${day} summary:\n`:`◆ 第${day}天纪要：\n`)+lines.map((t) => '- ' + t).join('\n'));
  }
  return parts.join('\n');
}

/**
 * 记忆区标题 —— **唯一实现**（context.js 的 renderDigests 也用它）。
 *
 * 措辞必须说清"这是模型自己的复述、不是事实"：旧标题写"事实与判断要点"，
 * 等于把 AI 的猜测盖上事实的章 —— 错一次，之后每一轮都会把它当既定事实继续推理。
 * 权威事实由引擎生成、放在局面快照的"公开硬事实时间线"里。
 */
const MEMORY_HEADER = '──── 早期记忆纪要（AI 自述·可能失真；权威硬事实见下方局面快照）────';
const MEMORY_HEADER_EN = '──── Earlier self-reported memories (may be wrong; authoritative facts are in the current snapshot) ────';

/**
 * 单条条目的预算开销。
 *
 * 口径必须与 renderByDay 一致：条目行本身 + 它所属"当天纪要"标题行
 * （标题按天只算一次，这里按条计费是刻意的保守估计，改口径就会改变取舍结果）。
 *
 * @param {{text: string, day: number}} e 条目
 * @param {boolean} en 是否英文（决定标题字节数）
 * @returns {number} 估算 token 数
 */
function entryCost(e, en) {
  return estimateTokens(`- ${e.text}\n`+(en?`◆ Day ${e.day} summary:\n`:`◆ 第${e.day}天纪要：\n`));
}

/**
 * 检索标注行：写清保留/省略了多少条，以及"一条完整条目都装不下"的保底情形。
 *
 * 三种口径都必须显式说明，否则读上下文的人（和 AI）会把"被裁剪过的记忆"当成全部。
 *
 * @param {number} keptCount 实际保留条数
 * @param {number} total 条目总数
 * @param {boolean} noFit 是否处于"预算不足以容纳任何完整条目"的保底分支
 * @param {boolean} en 是否英文
 * @returns {string} 标注行文本
 */
function memoryNote(keptCount, total, noFit, en) {
  if (!keptCount) {
    return en
      ? `(No complete memory entry fits this budget; omitted all ${total}.)`
      : `（已按相关度检索：预算不足，未保留任何完整记忆；省略 ${total} 条。）`;
  }
  if (en) {
    return noFit
      ? `(Relevant memories: the budget cannot fit a complete entry; kept one whole entry of ${total}.)`
      : `(Relevant memories: kept ${keptCount} of ${total}; omitted ${total-keptCount}.)`;
  }
  return noFit
    ? `（已按相关度检索：预算不足以容纳任何完整条目，只保留了最重要的一条；共 ${total} 条记忆）`
    : `（已按相关度检索：保留 ${keptCount} / 共 ${total} 条，省略 ${total - keptCount} 条较不相关的记忆）`;
}

/**
 * 组装记忆区文本：标题 + 检索标注 + 按天渲染的条目。
 *
 * @param {{header: string, total: number, en: boolean, opts: object}} meta 渲染元信息（标题/总条数/语言/选项）
 * @param {Array<object>} kept 保留的条目
 * @param {boolean} noFit 是否保底分支
 * @returns {string} 记忆区文本
 */
function buildMemoryText(meta, kept, noFit) {
  return `${meta.header}\n${memoryNote(kept.length, meta.total, noFit, meta.en)}\n${renderByDay(kept, meta.opts)}`;
}

/**
 * 逐条按预算放入。
 *
 * 约定：严格预算下**跳过**装不下的条目继续尝试后面的（保住更多条）；
 * 非严格下第一条就装不下时不再往后试，保底留一条完整条目——
 * 留一条完整的，总比把记忆切成半句话强。
 *
 * @param {Array<object>} ranked 已排序条目
 * @param {{budgetTokens: number, baseTokens: number, strict: boolean}} limits 预算、固定开销与是否严格
 * @param {(e: object) => number} costOf 单条开销函数
 * @returns {{kept: Array<object>, noFit: boolean}} 保留条目与"装不下"标记
 */
function collectWithinBudget(ranked, limits, costOf) {
  const kept = [];
  let used = limits.baseTokens;
  let noFit = false;
  for (const e of ranked) {
    if (used + costOf(e) > limits.budgetTokens) {
      if (limits.strict) continue;
      if (kept.length) break;
      noFit = true; // 第一条就装不下：保留完整的一条
    }
    kept.push(e);
    used += costOf(e);
  }
  if (!kept.length) noFit = true;
  return { kept, noFit };
}

/**
 * 逐条回退直到标注行也装得下（标注行本身也占预算）。
 *
 * 至少保留 1 条：0 条的语义由调用方另行判定，不在这里悄悄发生。
 *
 * @param {Array<object>} kept 候选保留条目
 * @param {(arr: Array<object>) => string} build 文本构造函数
 * @param {number} budgetTokens 预算
 * @returns {{kept: Array<object>, text: string}} 回退后的条目与文本
 */
function shrinkToBudget(kept, build, budgetTokens) {
  let arr = kept;
  let text = build(arr);
  while (estimateTokens(text) > budgetTokens && arr.length > 1) {
    arr = arr.slice(0, -1);
    text = build(arr);
  }
  return { kept: arr, text };
}

/**
 * 严格预算下"一条都留不下"的统一返回：不返回记忆文本，但明确标记检索发生过
 * （retrieved=true 是"不虚报"的另一面：确实尝试过检索，只是装不下）。
 *
 * @param {number} total 条目总数
 * @returns {{text: string, kept: number, total: number, omitted: number, tokens: number, retrieved: boolean, noFit: boolean}} 结果
 */
function emptyMemoryResult(total) {
  return { text: '', kept: 0, total, omitted: total, tokens: 0, retrieved: true, noFit: true };
}

/**
 * "未发生取舍"的返回：retrieved 必须为 false。
 *
 * 不许把"其实全给了"标成"检索过"——那会让人以为做了取舍。
 *
 * @param {string} fullText 全量记忆文本
 * @param {number} total 条目总数
 * @param {number} fullTokens 全量 token 数
 * @returns {{text: string, kept: number, total: number, omitted: number, tokens: number, retrieved: boolean}} 结果
 */
function fullMemoryResult(fullText, total, fullTokens) {
  return { text: fullText, kept: total, total, omitted: 0, tokens: fullTokens, retrieved: false };
}

/**
 * 预算取值：缺省 = 不设限。
 *
 * Infinity 表示"装得下就全给"，**不是 0**；把它当成 0 会让短局凭空开始检索。
 *
 * @param {{budgetTokens?: number}} opts 调用选项
 * @returns {number} 预算 token 数
 */
function budgetOf(opts) {
  return opts.budgetTokens != null ? opts.budgetTokens : Infinity;
}

/**
 * 严格预算下是否连标题都放不下（放不下就一条记忆都不返回）。
 *
 * @param {{strictBudget?: boolean}} opts 调用选项
 * @param {number} budgetTokens 预算
 * @param {number} headerTokens 标题开销
 * @returns {boolean} true 表示必须放弃全部记忆
 */
function headerExceedsBudget(opts, budgetTokens, headerTokens) {
  return !!opts.strictBudget && budgetTokens <= headerTokens;
}

/**
 * 严格预算下最终文本是否仍然超预算（超了就放弃全部记忆，而不是交出超预算的文本）。
 *
 * @param {{strictBudget?: boolean}} opts 调用选项
 * @param {string} text 候选文本
 * @param {number} budgetTokens 预算
 * @returns {boolean} true 表示必须放弃全部记忆
 */
function stillOverBudget(opts, text, budgetTokens) {
  return !!opts.strictBudget && estimateTokens(text) > budgetTokens;
}

/**
 * 记忆检索主入口。
 *
 * 三段式：装得下 → 原样全量（retrieved=false）；超预算 → 按相关度检索并显式标注取舍；
 * 严格预算下连一条完整条目都装不下 → 返回空文本但 retrieved=true、noFit=true。
 *
 * @param {Map<number,string>} digests  day → 纪要文本
 * @param {object} opts  { nowDay, query, budgetTokens, label }
 * @returns {{ text, kept, total, omitted, tokens, retrieved }}
 */
function selectMemory(digests, opts = {}) {
  const nowDay = opts.nowDay || 0;
  const budgetTokens = budgetOf(opts);
  const entries = toEntries(digests, opts);
  const en=opts.locale==='en-US',header = en?MEMORY_HEADER_EN:MEMORY_HEADER;
  if (!entries.length) return { text: '', kept: 0, total: 0, omitted: 0, tokens: 0, retrieved: false };

  // 约束 2：装得下就原样全给（与重构前逐字一致，短局零行为变化）
  const fullText = `${header}\n${renderByDay(entries,opts)}`;
  const fullTokens = estimateTokens(fullText);
  if (fullTokens <= budgetTokens) return fullMemoryResult(fullText, entries.length, fullTokens);

  // 超预算 → 按相关度检索，逐条放入直到装不下
  const ranked = rankEntries(entries, { nowDay, query: opts.query });
  const headerTokens = estimateTokens(header);
  if (headerExceedsBudget(opts, budgetTokens, headerTokens)) return emptyMemoryResult(entries.length);
  // 渲染元信息：标题、总条数、语言与渲染选项，供标注行与按天渲染共用
  const meta = { header, total: entries.length, en, opts };
  // 单条开销口径与最终文本一致：预算判断与实际渲染不能各算各的
  const cost = (e) => entryCost(e, en);
  const limits = { budgetTokens, baseTokens: headerTokens, strict: !!opts.strictBudget };
  const picked = collectWithinBudget(ranked, limits, cost);
  // 标注行也占预算：按同一份标题/标注重建文本，直到真的装得下
  const built = shrinkToBudget(picked.kept, (arr) => buildMemoryText(meta, arr, picked.noFit), budgetTokens);
  if (stillOverBudget(opts, built.text, budgetTokens)) return emptyMemoryResult(entries.length);
  // 一条都没省下来时不许标"已检索"——那会让人以为做了取舍（不静默降级的反面同样是"不虚报"）
  if (built.kept.length === entries.length) return fullMemoryResult(fullText, entries.length, fullTokens);
  return {
    text: built.text,
    kept: built.kept.length,
    total: entries.length,
    omitted: entries.length - built.kept.length,
    tokens: estimateTokens(built.text),
    retrieved: true,
    noFit: picked.noFit,
  };
}

module.exports = {
  IMPORTANCE_HINTS, WEIGHTS,
  splitDigest, toEntries, seatsIn, importanceOf, recencyOf, relevanceOf, scoreOf, rankEntries, renderByDay, selectMemory, MEMORY_HEADER, MEMORY_HEADER_EN,
};
