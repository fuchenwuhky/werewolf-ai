/** Bounded explicit contradictions, not a general natural-language truth classifier. No IO/model. */
'use strict';
const VERSION = 'speech-guard-1';
const MAX_ZH_CHARS = 320;
const MAX_SCAN_CHARS = 4096;
const HYPOTHETICAL = /(?:如果|假如|假设|要是|倘若|可能|也许|据称|引述|转述|\b(?:if|unless|suppose|imagine|assuming|perhaps|maybe|might|could|would|quoted|reportedly)\b)/i;
const REPORTED = /(?:他说|她说|有人说|又说|还说|\d{1,2}\s*号.{0,5}(?:声称|说(?:过|了)?[：:]|说自己)|\b(?:seat|player)\s*#?\d{1,2}\s+(?:(?:falsely|mistakenly)\s+)?(?:claims?\b|claimed\b|(?:said|says)\s+(?:that\b|:)))/i;
const NEGATION = /(?:并非|不是|没有|还没|未曾|不能说|别说|不代表|不意味着|不曾|\b(?:not|never|hasn't|haven't|didn't|cannot|can't)\b)/i;
const HISTORY = /(?:昨天|前天|上一轮|上轮|前一轮|之前那轮|此前那轮|上次|上一局|上局|首轮|第一轮|\b(?:yesterday|previous|last round|last game|first ballot|first round|earlier campaign)\b)/i;
const CURRENT = /(?:本轮|这一轮|这轮|刚才|刚刚|今天|\b(?:this round|today|just)\b)/i;

/**
 * 剥离引号包装，得到"真正由本人说出"的扫描文本。
 *
 * 约定（守卫判据的一部分，不得改动）：
 *  · 配对引号（英文双引号、中文双引号、直角引号、双直角引号）内的文字，
 *    只有**转述他人**（前缀带"X号说/声称"或英文 seat N said/claims）或**被反驳的宣称**
 *    （后缀带"不成立/不符合时间线/is false"）时才整段替换为等长空格，即不参与后续断言判定；
 *  · 其余配对引号只去掉引号符、内容照旧参与判定（把自己的断言塞进引号不构成豁免）；
 *  · 未配对的起始引号**不享有豁免**，否则一句没闭合的引号就能把后文全部藏起来。
 * 替换文本与原文长度相同，保证调用方基于下标计算的偏移量仍然有效。
 *
 * @param {string} text 原始发言正文
 * @returns {string} 长度与输入相同、已去掉引号包装的扫描文本
 */
function unquoted(text) {
  // Only balanced quotations are data. An unmatched opener must not mask the remaining speech.
  return text.replace(/"[^"]*"|“[^”]*”|「[^」]*」|『[^』]*』/g, (quoted, index) => {
    const prefix = text.slice(0, index).split(/[。！？.!?\n]/).pop();
    const suffix = text.slice(index + quoted.length, index + quoted.length + 80);
    const attributed = /(?:\d{1,2}\s*号.{0,8}(?:说|声称)|他说|她说|有人说|\b(?:seat|player)\s*#?\d{1,2}\s+(?:said|says|claims?|claimed)\b)/i.test(prefix);
    const rebuttal = /(?:这句话不成立|不符合时间线|不成立|这是.{0,5}宣称|\b(?:is not true|is false|conflicts? with|contradicts?)\b)/i.test(suffix);
    // Putting one's own assertion inside quotation marks is not evidence or an exemption.
    return attributed || rebuttal ? ' '.repeat(quoted.length) : ' ' + quoted.slice(1, -1) + ' ';
  });
}
/**
 * 按句末标点把正文切成句子，作为逐句判定的单位。
 *
 * 约定：切句前先经 `unquoted` 处理，因此被判定为转述/被反驳的引号内容不会被当作句子扫描；
 * 句末标点缺失的残句同样作为一句返回；无任何匹配时返回空数组（调用方按"没有可判定的句子"处理）。
 *
 * @param {string} text 原始发言正文
 * @returns {string[]} 句子数组，无内容时为空数组
 */
function sentences(text) { return unquoted(text).match(/[^。！？.!?\n]+[。！？.!?]?/g) || []; }

/**
 * 取断言之前、最近一个转折词之后的片段，即断言真正所属的"当前子句"。
 *
 * 约定：转折词（但是/不过/然而/but/however）之后才是说话人当下的立场，
 * 转折之前的内容不参与"假设、转述、否定"判定；没有转折词时返回整段前缀。
 *
 * @param {string} sentence 整句
 * @param {number} index 断言在句中的下标
 * @returns {string} 断言所在的子句前缀
 */
function scopePrefix(sentence, index) {
  return sentence.slice(0, index).split(/但是|不过|然而|\bbut\b|\bhowever\b/i).pop();
}

/**
 * 判定某处断言是否属于**肯定陈述**，也就是"可以被当作事实来检查"。
 *
 * 约定：以下四种情况一律不算肯定陈述，因而不做违规判定——
 * 疑问句结尾、当前子句前缀含假设/推测措辞、前缀含转述措辞、断言所在子句前缀含否定措辞。
 * 这是守卫的放行判据之一，直接决定误伤率，不得放宽或收紧。
 *
 * @param {string} sentence 整句
 * @param {number} index 断言在句中的下标
 * @param {string} [clausePrefix] 断言所在子句的前缀（用于否定判定）
 * @returns {boolean} 是否按肯定陈述处理
 */
function affirmative(sentence, index, clausePrefix = '') {
  const prefix = scopePrefix(sentence, index);
  return !/[?？]\s*$/.test(sentence) && !HYPOTHETICAL.test(prefix) && !REPORTED.test(prefix) && !NEGATION.test(clausePrefix);
}

/**
 * 判定断言讲的是**历史轮次**而不是本轮。
 *
 * 约定：前缀范围内出现历史措辞且没有本轮措辞，或整句范围内出现历史措辞且没有本轮措辞，
 * 才算历史；历史与本轮措辞同时出现时**不**按历史处理（宁可判违规，也不放过伪装成本轮的断言）。
 *
 * @param {string} clause 断言所在子句
 * @param {number} index 断言在子句中的下标
 * @returns {boolean} 是否属于历史轮次
 */
function historical(clause, index) {
  const prefix = clause.slice(0, index);
  return HISTORY.test(prefix) && !CURRENT.test(prefix) || HISTORY.test(clause) && !CURRENT.test(clause);
}
/**
 * 抽取子句里**被声称已经发过言**的座位号。
 *
 * 约定：只认两类句式——中文"X号已经/刚才说|发言|表示|指出|声称|同意|认可|支持"，
 * 英文"seat(s)/player(s) N [and M] has/have already spoke|said|stated|announced|agreed"；
 * 一条匹配里若并列了两个座位，两个都要产出；每条结果都带 index/end，
 * 供调用方把断言位置回算到整句坐标上（用于肯定陈述与历史轮次判定）。
 *
 * @param {string} clause 待扫描的子句
 * @returns {Array<{seat: number, index: number, end: number}>} 被声称已发言的座位及其位置
 */
function statedSpeakers(clause) {
  const patterns = [
    /(\d{1,2})\s*号(?:(?:刚才|刚刚)(?:都|也)?(?:已经|已)?(?:说|发言|表示|指出|声称|同意|认可|支持)|(?:(?:本轮|这一轮|这轮)?(?:都|也)?(?:已经|已|确实已经)|(?:都|也)(?:已经|已)?)(?:说|发言|表示|指出|声称|同意|认可|支持)|(?:说了|说过|发言了|发言过|发言过了))/g,
    /\b(?:seats?|players?)\s*#?(\d{1,2})(?:\s+and\s+(?:(?:seat|player)\s*#?)?(\d{1,2}))?\s+(?:(?:has|had|have)\s+)?(?:(?:already|just|indeed|also)\s+)?(?:spoke|spoken|said|stated|announced|agreed)\b/gi,
  ];
  // 逐模式展开：外层遍历两种句式，内层把一条匹配拆成并列座位条目
  return patterns.flatMap(re => [...clause.matchAll(re)].flatMap(m => {
    const list = [m[1], m[2]].filter(Boolean);
    // 单个匹配转条目：座位号转数字，位置沿用原匹配在子句中的下标
    return list.map(s => ({ seat: Number(s), index: m.index, end: m.index + m[0].length }));
  }));
}

/**
 * 解析一次"本人查验"断言的结果值与紧随其后的夜次措辞。
 *
 * 约定：先按中文结果句式、再按英文结果句式取结果词；结果词属狼/查杀类记 'wolf'，
 * 否则记 'good'；结果段内出现否定（不是/并非/not）时把 wolf 与 good **取反**
 * （"不是狼人"要记成好人，不能当成没报结果）。识别不到结果词时 value 为 null，
 * 但 tail 仍照常提取——调用方即使只报了目标没报结果，也要照常登记这条断言。
 *
 * @param {string} after 断言匹配之后的剩余文本
 * @returns {{value: (string|null), tail: string}} 结果值（wolf/good/null）与夜次措辞片段
 */
function checkOutcome(after) {
  const result = /^(?:[，,；;\s]*(?:结果|查验结果|是|为|验出|不是|并非))*[，,；;\s]*(狼人|狼|查杀|金水|好人)/.exec(after)
    || /^(?:\s+(?:on the first night|last night|on night \d{1,2}))?(?:[，,；;\s]*(?:and found|the result|a|the|good result was|he|they|as|is|was|to be|not))*[，,；;\s]+(werewolf|wolf|good|innocent|villager)\b/i.exec(after);
  const tail = /^\s+(?:on the first night|last night|on night \d{1,2})/i.exec(after)?.[0] || '';
  if (!result) return { value: null, tail };
  let value = /^(?:狼人?|查杀|werewolf|wolf)$/i.test(result[1]) ? 'wolf' : 'good';
  if (/(?:不是|并非|\bnot\b)/i.test(result[0])) value = value === 'wolf' ? 'good' : 'wolf';
  return { value, tail };
}

/**
 * 由查验断言的措辞推出**夜次**。
 *
 * 约定：优先"首夜/首验/第一夜/first night|check"记 1；其次"第N夜/on night N"记 N；
 * 再次"昨晚/昨夜/last night"记当天；三种都认不出记 null（表示未声明夜次，
 * 后续"首夜只能有一个查验"与"私密查验比对"都不会把它算作首夜）。
 *
 * @param {string} timing 断言措辞（子句前缀＋匹配文本＋夜次片段）
 * @param {number} day 当前天数（"昨晚"解析为当天）
 * @returns {number|null} 夜次；未声明为 null
 */
function nightOf(timing, day) {
  if (/(?:首夜|首验|第一夜|\bfirst (?:night|check)\b)/i.test(timing)) return 1;
  const numbered = /第(\d{1,2})夜|\bon night (\d{1,2})\b/i.exec(timing);
  if (numbered) return Number(numbered[1] || numbered[2]);
  return /(?:昨晚|昨夜|\blast night\b)/i.test(timing) ? day : null;
}

/**
 * 抽取"本人查验"类断言。
 *
 * 约定：三种句式（中文"我查验X号"、"首验X号"、英文"I checked seat N"）逐条匹配；
 * 只收肯定陈述——假设、转述、否定、疑问句一律跳过，避免把"如果我是预言家"当成真的报了查验；
 * 一条断言可并列两个目标，两个目标各产出一条 { target, result, nightDay, index }，
 * 其中 result 可能为 null（只报了目标）、nightDay 可能为 null（未声明夜次）。
 *
 * @param {string} sentence 整句
 * @param {object} c 决策合同（提供当天 day）
 * @returns {Array<{target: number, result: (string|null), nightDay: (number|null), index: number}>} 断言清单
 */
function ownChecks(sentence, c) {
  const patterns = [
    /(?:我(?:在)?(?:首夜|第一夜|昨晚|昨夜|第\d{1,2}夜)?|(?:首夜|第一夜|昨晚|昨夜|第\d{1,2}夜))(?:查验(?:了|过)?|验(?:了|过|的)?|首验)\s*(\d{1,2})\s*号(?:\s*(?:和|、|以及)\s*(\d{1,2})\s*号)?/g,
    /(?:^|[，,；;：:\s])首验\s*(\d{1,2})\s*号(?:\s*(?:和|、|以及)\s*(\d{1,2})\s*号)?/g,
    /\b(?:I\s+(?:(?:have|had)\s+)?(?:(?:already|just|first)\s+)?(?:checked|inspected)|My first check\s+(?:was|is))\s+(?:seats?|players?)\s*#?(\d{1,2})(?:\s+and\s+(?:(?:seat|player)\s*#?)?(\d{1,2}))?\b/gi,
  ];
  const out = [];
  for (const re of patterns) for (const m of sentence.matchAll(re)) {
    const prefix = sentence.slice(0, m.index).split(/[，,；;]/).pop();
    if (!affirmative(sentence, m.index, prefix)) continue;
    const after = sentence.slice(m.index + m[0].length);
    const outcome = checkOutcome(after);
    const nightDay = nightOf(prefix + m[0] + outcome.tail, c.day);
    for (const n of [m[1], m[2]].filter(Boolean)) out.push({ target: Number(n), result: outcome.value, nightDay, index: m.index });
  }
  return out;
}

/**
 * 判定子句是否把**尚未发生的票型或结果**说成已经发生。
 *
 * 约定（按本轮类型分档，判据不得改动）：
 *  · campaign/sheriff_pk：不得声称警长已当选；
 *  · campaign/sheriff_pk/day：不得声称今天放逐投票/票型/结果已出，也不得声称本人已投票
 *    （本人投票一项仅在"子句带本轮措辞"或"本人确实还没投票"时才算违规）；
 *  · sheriff_pk/exile_pk：不得声称重投结果已出。
 * 一处断言要同时满足：模式命中、紧接其后**没有**否定/未定措辞、该处是肯定陈述、且不属于历史轮次。
 *
 * @param {string} clause 断言所在子句
 * @param {object} c 决策合同（提供本轮 round 与本人是否已投票）
 * @param {string} sentence 子句所属整句
 * @param {number} offset 子句在整句中的起始下标
 * @returns {boolean} 是否属于"未来票型"违规
 */
function futureBallot(clause, c, sentence, offset) {
  // 单个模式的判定：命中、后文未否定、该处是肯定陈述、且不是历史轮次，四者同时成立才算断言
  const asserted = re => {
    const m = re.exec(clause);
    const denied = m && /^(?:[\s，,:：]*(?:还没|尚未|未|不|未知|待|not\b|unknown\b|pending\b|unavailable\b)|n['’]t\b)/i.test(clause.slice(m.index + m[0].length));
    return m && !denied && affirmative(sentence, offset + m.index, clause.slice(0, m.index)) && !historical(clause, m.index);
  };
  if (['campaign', 'sheriff_pk'].includes(c.round) && asserted(/(?:警长(?:已经|已)当选|\d{1,2}\s*号(?:已经|已)当选警长|\b(?:the\s+)?sheriff\s+(?:has\s+)?(?:already\s+)?(?:been\s+)?elected\b|\b(?:already\s+)?won the badge\b)/i)) return true;
  if (['campaign', 'sheriff_pk', 'day'].includes(c.round)) {
    if (asserted(/(?:(?:今天(?:的)?)?(?:放逐)?(?:投票|票型|票数|投票结果)(?:已经|已|结果是|是|结束了|已经证实|已证实)|今天(?:已经|已)放逐|\b(?:today['’]s\s+)?(?:exile\s+)?(?:ballot|votes?|tally|result)\s+(?:already\s+)?(?:was|is|shows|elected|exiled|concluded|ended|finished|eliminated|confirmed)\b)/i)) return true;
    const voted = asserted(/(?:我(?:已经|已|刚才)投(?:了|过)|本轮我投了|\bI\s+(?:(?:have|had)\s+)?(?:(?:already|just)\s+)?(?:voted|cast my (?:vote|ballot))\b)/i);
    if (voted && (CURRENT.test(clause) || !c.hasOwnVote)) return true;
  }
  return ['sheriff_pk', 'exile_pk'].includes(c.round) && asserted(/(?:重投(?:票)?(?:结果|票型|票数|投票结果)(?:已经|已|是|出来了)|\b(?:runoff|tie-break)\s+(?:ballot|vote|result|tally|outcome)\s+(?:already\s+)?(?:was|is|shows|elected|exiled|concluded|finished)\b)/i);
}
/**
 * 判定"原因"一侧是否只是在讲**今天的公开/报告行为**。
 *
 * 约定：原因一侧出现公开/报告/报出/分享（含英文 reporting/sharing/revealing/disclosing）措辞，
 * 或"今天…决定/选择/准备公开"这种句式，都属于"披露的理由"而不是"昨夜选人的理由"，
 * 命中即放行（不判因果倒置）。这是刻意留出的豁免，不得收紧。
 *
 * @param {string} left 因果词之前的文本（原因一侧）
 * @param {string} right 因果词之后的文本（结果一侧）
 * @returns {boolean} 是否属于"披露理由"豁免
 */
function disclosureOnly(left, right) {
  if (/(?:公开|报告|报出|分享|\b(?:reporting|sharing|revealing|disclosing)\b)/i.test(left)) return true;
  return /(?:今天|\btoday\b)\s*$/i.test(left) && /(?:决定|选择|准备).{0,5}公开/.test(right);
}

/**
 * 判定"结果"一侧是否把**今天或本轮的发言、上警、投票**当成了原因。
 *
 * 约定：中英文"今天/本轮 … 上警/发言/投票"在限定距离内相邻即算命中；
 * 首日把上警竞选当作昨夜依据也算命中，但该侧若已明确是历史轮次则不算
 * （引用旧轮次是允许的，不能误伤）。两者取或，命中即判因果倒置。
 *
 * @param {string} right 因果词之后的文本（结果一侧）
 * @param {object} c 决策合同（提供当天 day）
 * @returns {boolean} 是否属于"后置事件解释先前行动"
 */
function laterEventCause(right, c) {
  const later = /(?:今天.{0,18}(?:上警|发言|投票)|(?:上警|发言|投票).{0,18}今天|本轮.{0,18}(?:上警|发言|投票)|\b(?:today|this round)\b.{0,45}\b(?:speech|campaign|votes?|spoke|voted)\b|\b(?:speech|campaign|votes?|spoke|voted)\b.{0,45}\b(?:today|this round)\b)/i.test(right);
  const firstNightCampaign = c.day === 1 && /(?:上警|警上发言|\bsheriff campaign\b)/i.test(right) && !HISTORY.test(right);
  return later || firstNightCampaign;
}

/**
 * 判定整句是否构成**因果倒置**（拿今天才发生的事解释昨夜的选择）。
 *
 * 约定：句中须有因果词，且该处是肯定陈述；原因一侧须出现昨夜/首夜措辞，
 * 并伴随本人查验或"我选了"这类选人表述，否则放行；
 * 命中"披露理由"豁免（见 disclosureOnly）时放行；只有后置事件（上警/发言/投票）才算违规。
 * 判定顺序固定：因果词 → 肯定陈述 → 昨夜+选人 → 披露豁免 → 后置事件。
 *
 * @param {string} sentence 整句
 * @param {object} c 决策合同
 * @returns {boolean} 是否属于"因果倒置"违规
 */
function reversedCause(sentence, c) {
  const cause = /(?:因为|由于|依据|\bbecause\b|\bbased on\b)/i.exec(sentence);
  if (!cause || !affirmative(sentence, cause.index)) return false;
  const left = sentence.slice(0, cause.index), right = sentence.slice(cause.index + cause[0].length);
  const checks = ownChecks(left, c);
  const night = /(?:昨晚|昨夜|首夜|首验|第一夜|\blast night\b|\bfirst night\b|\bfirst check\b)/i.test(left);
  const choice = /(?:我.{0,8}(?:选了|选择了)|\bI\s+(?:chose|selected)\b)/i.test(left);
  if (!night || !checks.length && !choice) return false;
  // The cause of DISCLOSURE today is not the cause of CHOOSING a target last night.
  if (disclosureOnly(left, right)) return false;
  return laterEventCause(right, c);
}

/**
 * 公开发言的长度门槛判定。
 *
 * 约定：中文（非 en-US）按 Unicode 码点计数，超过 MAX_ZH_CHARS 即拒绝——用码点而不是
 * UTF-16 长度，emoji 才不会被算成两个字符；英文按 UTF-16 长度，超过 MAX_SCAN_CHARS 即拒绝。
 * 两条门槛都返回同一个拒绝原因码 speech_length（要求完整改写而不是截断）。
 *
 * @param {string} text 已 trim 的发言正文
 * @param {object} c 决策合同（提供内容语言）
 * @returns {{code: string}|null} 长度拒绝结论；未超限返回 null
 */
function lengthFinding(text, c) {
  if (c.contentLocale !== 'en-US' && [...text].length > MAX_ZH_CHARS) return { code: 'speech_length' };
  if (text.length > MAX_SCAN_CHARS) return { code: 'speech_length' };
  return null;
}

/**
 * 逐子句检查"未来票型"与"未发言者被说成已发言"两类时序断言。
 *
 * 约定：先判未来票型（命中即拒绝）；再逐条取被声称已发言的座位，
 * 该处不是肯定陈述、属于历史轮次、或该座位本轮**已经**发过言（c.said 命中）时跳过；
 * 否则只要子句带本轮措辞、或该座位不在"此前已发言"名单里，即拒绝并带上是哪个座位。
 *
 * @param {string} clause 子句文本
 * @param {string} sentence 子句所属整句
 * @param {number} offset 子句在整句中的起始下标
 * @param {object} c 决策合同（提供本轮已发言/此前发言名单）
 * @returns {{code: string, seat?: number}|null} 拒绝结论；通过返回 null
 */
function clauseFinding(clause, sentence, offset, c) {
  if (futureBallot(clause, c, sentence, offset)) return { code: 'future_ballot' };
  for (const match of statedSpeakers(clause)) {
    if (!affirmative(sentence, offset + match.index, clause.slice(0, match.index)) || historical(clause, match.index) || (c.said || []).includes(match.seat)) continue;
    if (CURRENT.test(clause) || !(c.previousSpeakers || []).includes(match.seat)) return { code: 'future_speaker', seat: match.seat };
  }
  return null;
}

/**
 * 扫描单个句子，返回该句的拒绝结论与本句收集到的本人查验断言。
 *
 * 约定：疑问句整句跳过（既不做违规判定，也不收集查验）；因果倒置优先于时序断言；
 * 本人查验在进入子句循环**之前**收集，因此即使同一句后段触发时序拒绝，
 * 拒绝结论也照旧优先返回（调用方拿到拒绝即终止，收集结果只用于不拒绝的句子）。
 *
 * @param {string} sentence 整句
 * @param {object} c 决策合同
 * @returns {{finding: (object|null), checks: Array<object>}} 拒绝结论与本句查验断言
 */
function scanSentence(sentence, c) {
  if (/[?？]\s*$/.test(sentence)) return { finding: null, checks: [] };
  if (reversedCause(sentence, c)) return { finding: { code: 'reversed_cause' }, checks: [] };
  const checks = ownChecks(sentence, c);
  for (const part of sentence.matchAll(/[^，,；;]+/g)) {
    const finding = clauseFinding(part[0], sentence, part.index, c);
    if (finding) return { finding, checks };
  }
  return { finding: null, checks };
}

/**
 * 判定是否声称了多个首夜查验。
 *
 * 约定：首日（day 为 1）时本句所有查验都算首夜；其他天数只算显式声明 nightDay 为 1 的；
 * 按目标座位去重后多于一个即拒绝——首夜只可能查验一个人，多报即为编造。
 *
 * @param {Array<object>} checks 收集到的查验断言
 * @param {number} day 当天天数
 * @returns {{code: string}|null} 拒绝结论；未命中返回 null
 */
function firstCheckFinding(checks, day) {
  // 首夜口径：第一天一律算首夜，其余天数只认显式声明夜次为 1 的断言
  const targets = checks.filter(x => day === 1 || x.nightDay === 1).map(x => x.target);
  return new Set(targets).size > 1 ? { code: 'multiple_first_checks' } : null;
}

/**
 * 判定预言家自报的查验是否与冻结的私密结果一致。
 *
 * 约定：只对 role 为 seer 的玩家生效（其他角色不做此项检查）；
 * 每条自报查验都必须能在私密结果里找到目标相同、且（未报结果或结果相同）、
 * 且（未声明夜次或天数相同）的记录，找不到即拒绝——可以藏信息，不能改报或编造。
 *
 * @param {Array<object>} checks 收集到的查验断言
 * @param {object} c 决策合同（提供角色与冻结私密结果）
 * @returns {{code: string}|null} 拒绝结论；未命中返回 null
 */
function privateCheckFinding(checks, c) {
  if (c.role !== 'seer') return null;
  for (const check of checks) {
    // 与冻结私密结果逐条比对：目标必须一致，已报结果与已报夜次都必须吻合
    const matched = (c.privateChecks || []).some(known => known.target === check.target && (!check.result || known.result === check.result)
      && (!check.nightDay || known.day === check.nightDay));
    if (!matched) return { code: 'false_private_check' };
  }
  return null;
}

/**
 * 公开发言守卫主入口：判断这条发言**能不能发出去**。
 *
 * 约定：任务不属于公开发言（speech/sheriff_speech/pk_speech/lastwords）或 text 不是字符串时，
 * 一律放行（返回 null），守卫不介入私聊与非发言任务；检查顺序固定为
 * 长度 → 逐句（因果倒置 → 子句时序断言）→ 首夜多查验 → 私密查验，命中即返回首个拒绝结论。
 * 拒绝结论形如 { code }，未发言者一项额外带 seat；返回 null 表示放行。
 *
 * @param {object} payload 模型输出载荷（取 text 字段）
 * @param {object} c 决策合同
 * @returns {{code: string, seat?: number}|null} 拒绝结论；放行返回 null
 */
function inspect(payload, c) {
  if (typeof payload?.text !== 'string' || !['speech','sheriff_speech','pk_speech','lastwords'].includes(c.task)) return null;
  const text = payload.text.trim();
  const length = lengthFinding(text, c);
  if (length) return length;
  const checks = [];
  for (const sentence of sentences(text)) {
    const scanned = scanSentence(sentence, c);
    if (scanned.finding) return scanned.finding;
    checks.push(...scanned.checks);
  }
  return firstCheckFinding(checks, c.day) || privateCheckFinding(checks, c);
}

/**
 * 把拒绝结论翻成给模型看的整改要求。
 *
 * 约定：先跑 inspect；放行（null）时返回 null，调用方据此判定发言通过；
 * 命中时按拒绝原因码返回对应的中英文文案（英文由 contentLocale 决定），
 * 文案要求"完整改写"而不是截断，且不得泄露被隐藏的信息。
 *
 * @param {object} payload 模型输出载荷
 * @param {object} c 决策合同
 * @returns {string|null} 整改要求文案；放行返回 null
 */
function error(payload, c) {
  const finding = inspect(payload, c); if (!finding) return null;
  const en = c.contentLocale === 'en-US';
  const messages = {
    speech_length: en ? 'Keep the complete speech short; do not truncate it.' : `公开发言最多 ${MAX_ZH_CHARS} 字符，请完整改写，不截断句子。`,
    reversed_cause: en ? 'An earlier night choice cannot be caused by today’s speech, campaign or vote. State its actual earlier basis or omit the reason.' : '昨夜行动不能由今天发言、上警或投票造成；说明当时依据或省略理由。',
    future_ballot: en ? 'This ballot or result has not happened. State a recommendation or clearly name a recorded earlier round.' : '本轮投票或结果尚未发生；可以建议票向，引用旧轮次须明确说明。',
    future_speaker: en ? `Seat ${finding.seat} has not spoken in this round. Ask a question or clearly refer to a recorded earlier round.` : `${finding.seat}号本轮尚未发言；可以提问，引用此前轮次须明确说明。`,
    multiple_first_checks: en ? 'Only one first-night check is possible. Do not claim multiple first checks.' : '首夜只可能有一个查验，不得声称首夜查验多人。',
    false_private_check: en ? 'Your reported check must match your frozen private results. You may withhold it, but not alter or invent it.' : '报出的本人查验须符合本次冻结私密结果；可藏信息，不能改报或编造。',
  };
  return messages[finding.code];
}
module.exports = { VERSION, MAX_ZH_CHARS, MAX_SCAN_CHARS, inspect, error };
