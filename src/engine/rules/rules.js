/**
 * rules.js — 规则开关系统（唯一事实来源见 docs/rules.md §五）
 * DEFAULT_RULES = 公开规则核验后的兼容默认值；未核细则仍按项目约定。
 * RULE_META 供设置页自动生成开关控件，也在开局"本局生效规则"里渲染。
 */
'use strict';

const DEFAULT_RULES = {
  // 1. 警长竞选
  sheriff: true,
  // 2. 吞警徽模式：off=自爆不影响竞选 / single=一次自爆取消竞选 / double=两次自爆才取消（12人守卫局官方为双爆）
  badgeSwallow: 'double',
  // 3. 警长票权
  sheriffVoteWeight: 1.5,
  // 4. 女巫自救：never=全程不可（网易12人场）/ firstNight=仅首夜可（网易10人场）/ always=全程可
  witchSelfSave: 'never',
  // 5. 同守同救：die=奶穿死亡(视同被狼袭,猎人可开枪) / cancel=技能互相无效(目标存活) / guardDies=目标为守卫则守卫死,否则存活
  milkThrough: 'die',
  // 6. 守卫禁止连续两晚守护同一人
  guardNoRepeat: true,
  // 7. 狼人允许空刀
  allowEmptyKill: true,
  // 7.5 狼队夜间讨论轮数（每轮每只 AI 狼发言一次并给出建议刀口与理由；人类狼可随时插话、可加轮、可提前结束）
  wolfChatRounds: 2,
  // 8. 允许狼人白天自爆
  allowSelfExplode: true,
  // 9. 狼人自爆遗言：firstDay=仅首日有 / none=无
  explodeLastWords: 'firstDay',
  // 10. 遗言开关组
  lastWords: {
    night1: true,    // 首夜死者有遗言（之后夜晚死者无）
    exiled: true,    // 被放逐者有遗言
    shotVictim: false, // 被枪带走者无遗言（白狼王带走者官方明确无）
    explodeFirstDay: true, // 狼自爆仅首日有遗言
  },
  // 11. 夜晚行动顺序（每晚固定；暗恋者仅首夜行动，守墓人第二夜起，板子里不存在的步骤自动跳过）
  nightOrder: ['admirer', 'gravedigger', 'guard', 'dreamer', 'gargoyle', 'wolf', 'wolfbeauty', 'seer', 'witch', 'crow'],
  // 12. 经典 10/12 人暗牌规则；训练明牌可显式开启。
  revealOnDeath: false,
  crowVoteBonus: 1,
  crowNoRepeat: true,
  hiddenWolfTakeover: true,
  // 13. 无警长时发言起点：afterDeath=死者下家顺时针（平安夜随机）/ random=随机
  noSheriffSpeechStart: 'afterDeath',
  // 14. 警长压轴最后发言
  sheriffFinalSpeech: true,
};

// Missing version in an existing save means pre-2026-10-01 behavior, never new defaults.
const LEGACY_RULES = { ...DEFAULT_RULES, revealOnDeath: true, crowVoteBonus: 0.5,
  crowNoRepeat: false, hiddenWolfTakeover: false };

const NIGHT_STEPS = [
  { key: 'admirer', label: '暗恋者心动' },
  { key: 'gravedigger', label: '守墓人行动' },
  { key: 'guard', label: '守卫行动' },
  { key: 'dreamer', label: '摄梦人行动' },
  { key: 'gargoyle', label: '石像鬼查验' },
  { key: 'wolf', label: '狼人行动' },
  { key: 'wolfbeauty', label: '狼美人行动' },
  { key: 'seer', label: '预言家查验' },
  { key: 'witch', label: '女巫用药' },
  { key: 'crow', label: '乌鸦诅咒' },
];

/** 设置页开关元数据：key → 控件定义 */
const RULE_META = [
  {
    key: 'sheriff', label: '警长竞选', type: 'bool', default: true,
    desc: '首夜后、宣布死讯前进行警长竞选；关闭则本局无警长。',
  },
  {
    key: 'badgeSwallow', label: '吞警徽模式', type: 'enum', default: 'double',
    options: [
      { value: 'off', label: '关（自爆不影响竞选）' },
      { value: 'single', label: '单爆吞警徽' },
      { value: 'double', label: '双爆吞警徽（12人守卫局官方）' },
    ],
    desc: '警长竞选阶段狼人自爆对警徽的影响。',
  },
  {
    key: 'sheriffVoteWeight', label: '警长票权', type: 'enum', default: '1.5',
    options: [
      { value: '1', label: '1 票' },
      { value: '1.5', label: '1.5 票（官方）' },
      { value: '2', label: '2 票' },
    ],
    desc: '警长在放逐投票中的票权。',
  // 规则项解析：把外部值转成数字（非法值交由后续校验拒绝，不在此处抛错）
    parse: (v) => Number(v),
  },
  {
    key: 'witchSelfSave', label: '女巫自救', type: 'enum', default: 'never',
    options: [
      { value: 'never', label: '全程不可自救（网易12人场）' },
      { value: 'firstNight', label: '仅首夜可自救（网易10人场）' },
      { value: 'noFirstNight', label: '仅首夜不可自救（其余夜可）' },
      { value: 'always', label: '全程可自救' },
    ],
    desc: '女巫能否用解药救自己。',
  },
  {
    key: 'milkThrough', label: '同守同救（奶穿）', type: 'enum', default: 'die',
    options: [
      { value: 'die', label: '奶穿死亡，视同被狼袭（官方）' },
      { value: 'cancel', label: '技能互相无效，目标存活' },
      { value: 'guardDies', label: '目标是守卫则守卫死，否则存活' },
    ],
    desc: '守卫守护与女巫解药同夜作用于同一被袭者时。',
  },
  {
    key: 'guardNoRepeat', label: '守卫禁止连守', type: 'bool', default: true,
    desc: '守卫不能连续两晚守护同一名玩家（官方）。',
  },
  {
    key: 'allowEmptyKill', label: '狼人允许空刀', type: 'bool', default: true,
    desc: '狼人夜晚可以放弃袭击。',
  },
  {
    key: 'wolfChatRounds', label: '狼队夜间讨论轮数', type: 'enum', default: '2',
    options: [
      { value: '0', label: '不讨论（直接投刀）' },
      { value: '1', label: '1 轮' },
      { value: '2', label: '2 轮' },
      { value: '3', label: '3 轮' },
      { value: '4', label: '4 轮' },
    ],
    desc: '每轮每只 AI 狼基于记忆发言一次（建议刀口+理由）；你是狼时可随时插话，可临时 +1 轮（立即生效）或提前结束讨论。',
  // 同上：数字型规则项的解析器
    parse: (v) => Number(v),
  },
  {
    key: 'allowSelfExplode', label: '狼人允许自爆', type: 'bool', default: true,
    desc: '白天轮到狼阵营发言时可自爆立即天黑；白狼王自爆可带走一人。',
  },
  {
    key: 'explodeLastWords', label: '自爆遗言', type: 'enum', default: 'firstDay',
    options: [
      { value: 'firstDay', label: '仅首日自爆有遗言（官方）' },
      { value: 'none', label: '自爆无遗言' },
    ],
    desc: '狼人自爆后的遗言规则。',
  },
  {
    key: 'revealOnDeath', label: '死亡翻牌', type: 'bool', default: false,
    desc: '开启为训练明牌；经典官方暗牌局死亡不公开身份。',
  },
  {
    key: 'crowVoteBonus', label: '乌鸦附加票', type: 'enum', default: '1',
    options: [{ value: '1', label: '1 票（网易公开规则）' }, { value: '0.5', label: '0.5 票（旧版变体）' }],
  // 同上：该规则只作用于放逐投票，警长竞选不加票
    parse: (v) => Number(v), desc: '只作用于放逐投票，警长竞选不加票。',
  },
  {
    key: 'crowNoRepeat', label: '乌鸦禁止连续同目标', type: 'bool', default: true,
    desc: '不能连续两晚诅咒同一玩家。',
  },
  {
    key: 'hiddenWolfTakeover', label: '隐狼接管夜刀', type: 'bool', default: true,
    desc: '其他狼人全部出局后，隐狼获得夜刀；查验结果仍为好人。',
  },
  {
    key: 'noSheriffSpeechStart', label: '无警长时发言起点', type: 'enum', default: 'afterDeath',
    options: [
      { value: 'afterDeath', label: '死者下家顺时针（平安夜随机）' },
      { value: 'random', label: '随机起点' },
    ],
    desc: '无警长（或警长已死）时白天发言顺序的起点。',
  },
  {
    key: 'sheriffFinalSpeech', label: '警长压轴发言', type: 'bool', default: true,
    desc: '警长每天最后发言并归票。',
  },
  {
    key: 'lw.night1', label: '首夜死者遗言', type: 'bool', path: 'lastWords.night1', default: true,
    desc: '仅首夜死亡的玩家有遗言，之后夜晚死者无遗言（官方）。',
  },
  {
    key: 'lw.exiled', label: '被放逐者遗言', type: 'bool', path: 'lastWords.exiled', default: true,
    desc: '被投票放逐的玩家有遗言（官方：白天死亡均有遗言）。',
  },
  {
    key: 'lw.shotVictim', label: '被枪带走者遗言', type: 'bool', path: 'lastWords.shotVictim', default: false,
    desc: '被开枪带走的玩家是否有遗言（默认无：白狼王带走者官方明确无遗言）。',
  },
  {
    key: 'nightOrder', label: '夜晚行动顺序', type: 'nightOrder', default: ['admirer', 'guard', 'dreamer', 'wolf', 'wolfbeauty', 'seer', 'witch', 'crow'],
    desc: '每晚固定的行动顺序，可调整先后（板子里不存在的角色自动跳过）。',
  },
];

/** 递归合并用户规则到默认值（仅接受已知键） */
function mergeRules(partial, defaults = DEFAULT_RULES) {
  const out = JSON.parse(JSON.stringify(defaults));
  if (!partial || typeof partial !== 'object') return out;
  if (typeof partial.lastWords === 'object' && partial.lastWords) {
    Object.assign(out.lastWords, pickKnown(partial.lastWords, out.lastWords));
  }
  const top = pickKnown(partial, out);
  delete top.lastWords;
  Object.assign(out, top);
  if (![0.5, 1].includes(out.crowVoteBonus)) out.crowVoteBonus = defaults.crowVoteBonus;
  // nightOrder 兼容：老版本存档/前端缓存缺新步骤时自动补齐（保留用户已有相对顺序）
  if (Array.isArray(out.nightOrder)) {
    for (const s of DEFAULT_RULES.nightOrder) {
      if (!out.nightOrder.includes(s)) out.nightOrder.push(s);
    }
  }
  return out;
}

  // 从 src 里挑出 ref 中出现过的键（用于把用户规则与默认规则求交集）
function pickKnown(src, ref) {
  const out = {};
  for (const k of Object.keys(ref)) {
    if (Object.hasOwn(src, k) && typeof src[k] === typeof ref[k]) out[k] = JSON.parse(JSON.stringify(src[k]));
  }
  return out;
}

/**
 * 警长相关的生效描述行（没开警长时只有一行）。
 * 约定：第一行永远给出"有/无警长"；开了警长才追加吞警徽模式与票权说明；
 * 票权数值直接取本局 rules，不做四舍五入或单位换算。
 *
 * @param {object} rules 生效规则
 * @returns {string[]} 描述行（1 行或 3 行）
 */
function describeSheriffLines(rules) {
  const lines = [`警长竞选：${rules.sheriff ? '有（首夜后进行）' : '无（本局无警长）'}`];
  if (rules.sheriff) {
    lines.push(`吞警徽：${{ off: '自爆不影响竞选', single: '竞选阶段狼人自爆一次即取消警长', double: '竞选阶段狼人自爆两次才取消警长（双爆吞警徽）' }[rules.badgeSwallow]}`);
    lines.push(`警长票权：放逐投票中警长算 ${rules.sheriffVoteWeight} 票；警长每天决定发言方向并压轴最后发言`);
  }
  return lines;
}

/**
 * 女巫与守卫相关的生效描述行（自救口径、同守同救、连守限制）。
 * 约定：固定按"女巫自救 → 同守同救 → 守卫连守"三行输出，模式代号一律翻译成人话，
 * 不做省略也不随板子变化（这三条对所有板子都生效）。
 *
 * @param {object} rules 生效规则
 * @returns {string[]} 描述行
 */
function describeWitchGuardLines(rules) {
  return [
    `女巫自救：${{ never: '全程不可自救', firstNight: '仅第一夜可以用解药自救', noFirstNight: '仅第一夜不可自救，之后每晚都可以', always: '全程可自救' }[rules.witchSelfSave]}`,
    `同守同救：${{ die: '守卫守护与解药同夜作用于同一人时，该玩家死亡（奶穿，视同被狼袭）', cancel: '守卫与解药互相抵消，目标存活', guardDies: '若同守同救目标正是守卫，守卫死亡；否则目标存活' }[rules.milkThrough]}`,
    `守卫连守：${rules.guardNoRepeat ? '不能连续两晚守护同一人' : '可以连续守护同一人'}`,
  ];
}

/**
 * 狼人相关的生效描述行（空刀、讨论轮数、自爆与自爆遗言）。
 * 约定：固定按"空刀 → 讨论轮数 → 自爆"输出；自爆遗言行只在允许自爆时追加——
 * 不允许自爆时谈遗言没有意义，多写一行会让人以为该开关仍生效。
 *
 * @param {object} rules 生效规则
 * @returns {string[]} 描述行
 */
function describeWolfLines(rules) {
  const lines = [
    `狼人空刀：${rules.allowEmptyKill ? '允许' : '不允许（每晚必须袭击一人）'}`,
    `狼队讨论：每夜 ${rules.wolfChatRounds} 轮，按座位顺序轮流发言（轮到人类狼可选发言或跳过；AI 狼给建议刀口并说明理由）`,
    `狼人自爆：${rules.allowSelfExplode ? '允许（轮到自己白天发言时可自爆立即天黑）' : '不允许'}`,
  ];
  if (rules.allowSelfExplode) lines.push(`自爆遗言：${rules.explodeLastWords === 'firstDay' ? '仅首日自爆有遗言' : '自爆没有遗言'}`);
  return lines;
}

/**
 * 与板子相关的生效描述行（死亡翻牌、乌鸦诅咒、隐狼夜刀）。
 * 约定：死亡翻牌行永远输出；乌鸦与隐狼两行只在"未指定板子"或"板子确实含该角色"时输出——
 * 板子里没有的角色不该出现在本局规则说明里，否则玩家会以为本局有这些角色。
 *
 * @param {object} rules 生效规则
 * @param {object} [board] 板子角色数量表
 * @returns {string[]} 描述行
 */
function describeBoardLines(rules, board) {
  const lines = [`死亡翻牌：${rules.revealOnDeath ? '玩家死亡时公开身份' : '暗牌局，死亡不公开身份'}`];
  if (!board || board.crow) lines.push(`乌鸦诅咒：次日放逐额外+${rules.crowVoteBonus}票；${rules.crowNoRepeat ? '不可连续两晚同目标' : '允许连续同目标'}，竞选不加票`);
  if (!board || board.hiddenwolf) lines.push(`隐狼夜刀：${rules.hiddenWolfTakeover ? '其他狼人全出局后接刀；此前不知刀口' : '全局不接刀（旧版变体）'}`);
  return lines;
}

/**
 * 遗言开关的生效描述行。
 * 约定：一行内按"首夜死者 → 被放逐者 → 被枪带走者"给出"有/无"，用分号连接，不拆成多行。
 *
 * @param {object} rules 生效规则
 * @returns {string} 描述行
 */
function describeLastWordsLine(rules) {
  return `遗言：首夜死者${rules.lastWords.night1 ? '有' : '无'}遗言；被放逐者${rules.lastWords.exiled ? '有' : '无'}遗言；被枪带走者${rules.lastWords.shotVictim ? '有' : '无'}遗言`;
}

/** 夜晚步骤代号 → 中文名（板子过滤后展示用；未知代号由调用方原样输出） */
const NIGHT_STEP_NAMES = {
  admirer: '暗恋者', gravedigger: '守墓人', guard: '守卫', dreamer: '摄梦人', gargoyle: '石像鬼',
  wolf: '狼人', wolfbeauty: '狼美人', seer: '预言家', witch: '女巫', crow: '乌鸦',
};

/**
 * 判断夜晚顺序里的某一步在当前板子下是否真的有角色可执行。
 * 约定：未指定板子时一律算"有"（说明按全量步骤输出）；狼人步骤只要板子里存在任一狼阵营角色
 * 就算存在（含狼王/白狼王/狼美人/隐狼/石像鬼），其余步骤按该角色数量是否大于 0 判定。
 *
 * @param {object} [board] 板子角色数量表
 * @param {string} s 夜晚步骤代号
 * @returns {boolean} 该步骤本局是否会执行
 */
function nightStepExists(board, s) {
  if (!board) return true;
  // 狼人步骤：板子上存在任一狼阵营角色即算存在
  if (s === 'wolf') return Object.keys(board).some((k) => ['wolf', 'wolfking', 'whitewolfking', 'wolfbeauty', 'hiddenwolf', 'gargoyle'].includes(k) && board[k] > 0);
  return (board[s] || 0) > 0;
}

/**
 * 夜晚行动顺序的生效描述行。
 * 约定：按 rules.nightOrder 的既定顺序，只列出本板子实际会执行的步骤（过滤掉没有角色的步骤），
 * 代号一律翻成中文名、用 ` → ` 连接；表里没有的代号原样输出，不猜中文名。
 *
 * @param {object} rules 生效规则
 * @param {object} [board] 板子角色数量表
 * @returns {string} 描述行
 */
function describeNightOrderLine(rules, board) {
  // 夜晚顺序行：只列出本板子实际会执行的步骤（过滤掉无角色的步骤）
  return `夜晚顺序：${rules.nightOrder.filter((s) => nightStepExists(board, s)).map((s) => NIGHT_STEP_NAMES[s] || s).join(' → ')}`;
}

/**
 * 规则 → 中文生效描述（AI 提示词与本局规则页共用）。
 * 约定：行顺序固定为 警长 → 女巫/守卫 → 狼人 → 死亡翻牌/乌鸦/隐狼 → 遗言 → 夜晚顺序；
 * 每行统一加 `· ` 项目符号后用换行符连接（不追加结尾换行）；未传 board 时按全量角色输出。
 *
 * @param {object} rules 已合并的生效规则
 * @param {object} [board] 板子角色数量表（可选；缺失时不筛角色相关行）
 * @returns {string} 多行中文说明
 */
function describeRules(rules, board) {
  const lines = [
    ...describeSheriffLines(rules),
    ...describeWitchGuardLines(rules),
    ...describeWolfLines(rules),
    ...describeBoardLines(rules, board),
    describeLastWordsLine(rules),
    describeNightOrderLine(rules, board),
  ];
  // 统一加上项目符号，便于直接展示给人看
  return lines.map((l) => '· ' + l).join('\n');
}

module.exports = { DEFAULT_RULES, LEGACY_RULES, RULE_META, NIGHT_STEPS, mergeRules, describeRules };
