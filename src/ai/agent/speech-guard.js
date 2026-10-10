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
function sentences(text) { return unquoted(text).match(/[^。！？.!?\n]+[。！？.!?]?/g) || []; }
function scopePrefix(sentence, index) {
  return sentence.slice(0, index).split(/但是|不过|然而|\bbut\b|\bhowever\b/i).pop();
}
function affirmative(sentence, index, clausePrefix = '') {
  const prefix = scopePrefix(sentence, index);
  return !/[?？]\s*$/.test(sentence) && !HYPOTHETICAL.test(prefix) && !REPORTED.test(prefix) && !NEGATION.test(clausePrefix);
}
function historical(clause, index) {
  const prefix = clause.slice(0, index);
  return HISTORY.test(prefix) && !CURRENT.test(prefix) || HISTORY.test(clause) && !CURRENT.test(clause);
}
function statedSpeakers(clause) {
  const patterns = [
    /(\d{1,2})\s*号(?:(?:刚才|刚刚)(?:都|也)?(?:已经|已)?(?:说|发言|表示|指出|声称|同意|认可|支持)|(?:(?:本轮|这一轮|这轮)?(?:都|也)?(?:已经|已|确实已经)|(?:都|也)(?:已经|已)?)(?:说|发言|表示|指出|声称|同意|认可|支持)|(?:说了|说过|发言了|发言过|发言过了))/g,
    /\b(?:seats?|players?)\s*#?(\d{1,2})(?:\s+and\s+(?:(?:seat|player)\s*#?)?(\d{1,2}))?\s+(?:(?:has|had|have)\s+)?(?:(?:already|just|indeed|also)\s+)?(?:spoke|spoken|said|stated|announced|agreed)\b/gi,
  ];
  return patterns.flatMap(re => [...clause.matchAll(re)].flatMap(m => {
    const list = [m[1], m[2]].filter(Boolean);
    return list.map(s => ({ seat: Number(s), index: m.index, end: m.index + m[0].length }));
  }));
}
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
    const result = /^(?:[，,；;\s]*(?:结果|查验结果|是|为|验出|不是|并非))*[，,；;\s]*(狼人|狼|查杀|金水|好人)/.exec(after)
      || /^(?:\s+(?:on the first night|last night|on night \d{1,2}))?(?:[，,；;\s]*(?:and found|the result|a|the|good result was|he|they|as|is|was|to be|not))*[，,；;\s]+(werewolf|wolf|good|innocent|villager)\b/i.exec(after);
    let value = result ? /^(?:狼人?|查杀|werewolf|wolf)$/i.test(result[1]) ? 'wolf' : 'good' : null;
    if (result && /(?:不是|并非|\bnot\b)/i.test(result[0])) value = value === 'wolf' ? 'good' : 'wolf';
    const timing = prefix + m[0] + (/^\s+(?:on the first night|last night|on night \d{1,2})/i.exec(after)?.[0] || '');
    const numbered = /第(\d{1,2})夜|\bon night (\d{1,2})\b/i.exec(timing);
    const nightDay = /(?:首夜|首验|第一夜|\bfirst (?:night|check)\b)/i.test(timing) ? 1
      : numbered ? Number(numbered[1] || numbered[2]) : /(?:昨晚|昨夜|\blast night\b)/i.test(timing) ? c.day : null;
    for (const n of [m[1], m[2]].filter(Boolean)) out.push({ target: Number(n), result: value, nightDay, index: m.index });
  }
  return out;
}
function futureBallot(clause, c, sentence, offset) {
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
function reversedCause(sentence, c) {
  const cause = /(?:因为|由于|依据|\bbecause\b|\bbased on\b)/i.exec(sentence);
  if (!cause || !affirmative(sentence, cause.index)) return false;
  const left = sentence.slice(0, cause.index), right = sentence.slice(cause.index + cause[0].length);
  const checks = ownChecks(left, c);
  const night = /(?:昨晚|昨夜|首夜|首验|第一夜|\blast night\b|\bfirst night\b|\bfirst check\b)/i.test(left);
  const choice = /(?:我.{0,8}(?:选了|选择了)|\bI\s+(?:chose|selected)\b)/i.test(left);
  if (!night || !checks.length && !choice) return false;
  // The cause of DISCLOSURE today is not the cause of CHOOSING a target last night.
  if (/(?:公开|报告|报出|分享|\b(?:reporting|sharing|revealing|disclosing)\b)/i.test(left)) return false;
  if (/(?:今天|\btoday\b)\s*$/i.test(left) && /(?:决定|选择|准备).{0,5}公开/.test(right)) return false;
  const later = /(?:今天.{0,18}(?:上警|发言|投票)|(?:上警|发言|投票).{0,18}今天|本轮.{0,18}(?:上警|发言|投票)|\b(?:today|this round)\b.{0,45}\b(?:speech|campaign|votes?|spoke|voted)\b|\b(?:speech|campaign|votes?|spoke|voted)\b.{0,45}\b(?:today|this round)\b)/i.test(right);
  const firstNightCampaign = c.day === 1 && /(?:上警|警上发言|\bsheriff campaign\b)/i.test(right) && !HISTORY.test(right);
  return later || firstNightCampaign;
}

function inspect(payload, c) {
  if (typeof payload?.text !== 'string' || !['speech','sheriff_speech','pk_speech','lastwords'].includes(c.task)) return null;
  const text = payload.text.trim();
  if (c.contentLocale !== 'en-US' && [...text].length > MAX_ZH_CHARS) return { code: 'speech_length' };
  if (text.length > MAX_SCAN_CHARS) return { code: 'speech_length' };
  const checks = [];
  for (const sentence of sentences(text)) {
    if (/[?？]\s*$/.test(sentence)) continue;
    if (reversedCause(sentence, c)) return { code: 'reversed_cause' };
    checks.push(...ownChecks(sentence, c));
    for (const part of sentence.matchAll(/[^，,；;]+/g)) {
      const clause = part[0], offset = part.index;
      if (futureBallot(clause, c, sentence, offset)) return { code: 'future_ballot' };
      for (const match of statedSpeakers(clause)) {
        if (!affirmative(sentence, offset + match.index, clause.slice(0, match.index)) || historical(clause, match.index) || (c.said || []).includes(match.seat)) continue;
        if (CURRENT.test(clause) || !(c.previousSpeakers || []).includes(match.seat)) return { code: 'future_speaker', seat: match.seat };
      }
    }
  }
  if (new Set(checks.filter(x => c.day === 1 || x.nightDay === 1).map(x => x.target)).size > 1) return { code: 'multiple_first_checks' };
  if (c.role === 'seer') for (const check of checks) {
    if (!(c.privateChecks || []).some(known => known.target === check.target && (!check.result || known.result === check.result)
      && (!check.nightDay || known.day === check.nightDay))) return { code: 'false_private_check' };
  }
  return null;
}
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
