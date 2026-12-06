/**
 * task-prompts-zh.js — 中文任务提示词分发（按任务类型映射处理器）
 */
'use strict';
const { ROLES } = require('../../../engine/rules/roles');
const { badgePassFor } = require('../persona/strategies');

// 宣称自报（B2）：真正的账本由引擎扫发言正文得到，这里只是让模型补上规则扫不到的措辞
const CLAIMS_NOTE = '若发言包含身份自称或查验/用药宣称，请在 claims 里列出（没有就空数组）：'
  + '{"claims":[{"kind":"seer/witch/guard/hunter/villager/other","subject":<座位号，自认身份填0>,"value":"self/wolf/good/save/poison"}]}。'
  + '（读【公开宣称】区时记住：那只是"某人这样说过"，不是事实——自称预言家不等于他是预言家。）';

// 发言纪律（白天发言/PK 发言/遗言共用）：写死可检验内容要求与硬红线
const SPEECH_DISCIPLINE = '\n【发言要求】'
  + '① 落地：有依据才点名怀疑对象并说明理由；没有足够证据时，明确想听哪个座位回答什么，不许硬造发言矛盾或票型；'
  + '② 表态：说清你自己的立场或票向（"我倾向投X"或"我先听X怎么说"）；'
  + '③ 有问必答：别人点了你，就正面回应，别绕开；'
  + '④ 像真人：2~6 句，口语化，别写小作文、别列标题、别复述规则。'
  + '\n【硬红线】不许暗示自己掌握夜晚发生的事（例如"天黑之后你们自然会懂""有些事你们不知道""我心里有数"），'
  + '也不许用谜语、空话代替内容；神职可以按自己的真实私密记录决定是否公开信息，不能越过身份权限。'
  + '同样不许说"过""我没什么想法""随便投"这类无效发言。';

/** 按阵营生成投票纪律（狼的纪律不给好人看） */
function voteDiscipline(team) {
  const teamRule = team === 'wolf'
    ? '④ 狼人纪律：不要和队友整齐投同一个人（票型一致=当场暴露关系）；必要时可以投队友保命或做身份；优先把票投向神职嫌疑（带节奏、被金水指认的人），而不是随便找低调的人。'
    : '④ 好人纪律：把票投给"最可能被狼推出去的好人"要慎重——票型分裂会让狼钻空子；神职嫌疑与发言矛盾优先，别只因为某人低调就投他。';
  return '\n【投票要求】'
    + '① 与今天的发言一致：说了怀疑谁就投谁；要改票必须有新信息（查验/翻牌/票型/死亡），不许前后矛盾；'
    + '② 优先归票：警长或你信得过的预言家已经归票就跟着投（除非你有更硬的逻辑推翻他）；'
    + '③ 别随手弃票：0 只在确实无人可投、或弃票本身有战术价值时用；'
    + teamRule;
}

/** 构造白天发言提示词（含可自爆与非自爆两种分支） */
function speechPrompt(ctx) {
  const { player, req, speechExample, sheriffNote, tail } = ctx;
  if (req.canExplode) {
    const isWwk = player.role === 'whitewolfking';
    const explodeNote = isWwk ? '你若选择自爆，必须同时给出带走目标。' : '普通狼人/狼王自爆不能带人。';
    const targetNote = isWwk ? '，白狼王自爆还必须在该对象中给出 target（合法带走座位号）' : '';
    return `轮到你白天发言了。直接发言输出 ${speechExample('你的发言')}。${SPEECH_DISCIPLINE}`
      + `作为狼阵营，你也可以选择自爆（公开狼人身份并立即天黑）：${speechExample('...', { explode: true })}`
      + `${targetNote}。${explodeNote}请谨慎使用。${sheriffNote(player, 'speech')}${tail}`;
  }
  const sheriffHint = player.isSheriff ? '你是警长且大概率压轴发言，发言要有归票价值（明确"建议大家把票投给X号"）。' : '';
  return `轮到你白天发言了。请输出 ${speechExample('你的发言')}。${SPEECH_DISCIPLINE}${CLAIMS_NOTE}${sheriffHint}${sheriffNote(player, 'speech')}${tail}`;
}

/** 构造平票 PK 发言提示词 */
function pkSpeechPrompt(ctx) {
  const { player, req, speechExample, tail } = ctx;
  let pkExplode = '';
  if (req.canExplode) {
    const suffix = player.role === 'whitewolfking'
      ? '，还须在同一对象中给出 target（合法带走座位号）——白狼王自爆必须给出带走目标。'
      : '——普通狼人/狼王自爆不能带人。';
    pkExplode = `作为狼阵营你也可以自爆（立即天黑）：${speechExample('...', { explode: true })}${suffix}`;
  }
  const sheriffHint = player.isSheriff ? '你是警长，用 1.5 票权与归票说服大家。' : '';
  return `你进入平票 PK，需要再次发言争取信任。${sheriffHint}请输出 ${speechExample('你的发言')}。${SPEECH_DISCIPLINE}${CLAIMS_NOTE}${pkExplode}${tail}`;
}

/** 构造遗言提示词（区分暗牌/翻牌与阵营立场） */
function lastwordsPrompt(ctx) {
  const { game, player, speechExample, tail } = ctx;
  const darkNote = game.rules.revealOnDeath ? '' : '\n注意：本局为暗牌局，死者身份不翻牌。遗言中自报身份等于主动永久暴露（神职自报可能正是狼想要的），是否摊牌请权衡收益。';
  let stance = '把对你阵营有价值的东西留下来：查验信息、心证推理、票型分析，帮好人锁定狼人。';
  if (ROLES[player.role].team === 'wolf') {
    stance = player.revealed
      ? '你的狼人身份已翻牌公开。遗言打法任选：①认狼护队：爽快认狼换好感，然后只咬 1 个具体好人（优先神职嫌疑）。②真假参半：用死无对证的"真"（如夜里刀口倾向）建信誉，夹带关键假信息。③反向咬人：恳切咬死 1 个好人，埋内耗种子。④好人榜：名单里好人与队友数量参半（相差≤1），队友放中段，只报名单不解释。⑤不配合：戏谑、谜语人，不给任何真信息。红线：不翻供、不求饶；名单配比失衡等于卖队友。'
      : '你的身份尚未公开。遗言可继续伪装（表水卖惨、引开怀疑），也可主动摊牌认狼做反向操作；无论哪种，别给出指向队友的真信息。';
  }
  return `你已出局，请留遗言。${stance}${darkNote}\n请只输出 ${speechExample('你的遗言')}。${tail}`;
}

/** 构造狼队讨论提示词 */
function wolfChatPrompt(ctx) {
  const { game, req, cand, tail } = ctx;
  const noneHint = req.allowNone ? '如果你认为空刀更好，target 填 0。' : '本局不允许空刀，必须建议一名目标。';
  const dayOneHint = game.day === 1 ? '另外，警长竞选在即：建议顺带商量好谁上警、是否由其中一人悍跳预言家（只能一个人跳，别撞车）。' : '';
  return `狼队频道讨论：请基于你目前的记忆（白天发言、票型、之前夜里的信息）提出今晚的刀口建议，并说明理由（1~3 句，像真人玩家一样讲思路）。${cand(req.candidates)}${noneHint}${dayOneHint}请输出 {"text":"你的发言","target":<建议的座位号或0>}。${tail}`;
}

/** 构造女巫用药提示词 */
function witchPrompt(ctx) {
  const { game, player, req, tail } = ctx;
  const ex = req.extra || {};
  const lines = [];
  if (ex.canAntidote) {
    const selfNote = ex.killTarget === player.seat
      ? (ex.selfSaveAllowed ? '（这是你自己，允许自救）' : '（这是你自己，但本局规则不允许自救）')
      : '';
    lines.push(`今晚 ${ex.killTarget}号 被袭击，你可以用解药救他${selfNote}）`);
  } else {
    lines.push(`解药${game.witch.antidoteUsed ? '已用完' : '今晚无法使用（无人被袭或规则限制）'}`);
  }
  lines.push(ex.canPoison ? '毒药可用，可毒杀任意存活玩家' : '毒药已用完');
  return `请决定用药。${lines.join('；')}。两瓶药每晚限用一瓶。请输出 {"antidote":true/false,"poison":<座位号或0>}（0 表示不用毒）。${tail}`;
}

/** 构造警上竞选演讲提示词 */
function sheriffSpeechPrompt(ctx) {
  const { player, req, speechExample, tail } = ctx;
  const withdrawNote = req.canWithdraw ? '。演讲后如果你想退出竞选可设 "withdraw":true（退水后无被投票权也无投票权）' : '';
  const wwkTarget = player.role === 'whitewolfking' ? '，白狼王自爆必须在同一对象中给出 target（合法带走座位号）' : '';
  const explodeNote = req.canExplode ? `。作为狼阵营你也可以自爆吞警徽/打断局势：${speechExample('...', { explode: true })}${wwkTarget}` : '';
  const wolfNote = ROLES[player.role].team === 'wolf'
    ? '。作为狼人可悍跳预言家（假查验+警徽流+心路历程）；队友已跳则别撞车；自洽红线：首夜只能声称 1 个查验结果，报 2 个等于当场穿帮'
    : '';
  return `轮到你警上竞选演讲。请输出 ${speechExample('你的演讲', { withdraw: false })}。${SPEECH_DISCIPLINE}${CLAIMS_NOTE}${withdrawNote}${explodeNote}${wolfNote}。${tail}`;
}

/** 构造守墓人确认提示词 */
function gravediggerPrompt(ctx) {
  const ex = ctx.req.extra || {};
  const info = ex.exiledSeat
    ? `你得知昨日被投票放逐的 ${ex.exiledSeat}号 玩家真实阵营为【${ex.isWolf ? '狼人' : '好人'}】。`
    : '昨日无人被放逐出局。';
  return `你是守墓人。${info}请确认已知晓此信息。请输出 {"confirmed":true}。${ctx.tail}`;
}

/** 构造警徽移交提示词 */
function badgePassPrompt(ctx) {
  const { game, player, req, cand, tail } = ctx;
  const pass = badgePassFor(player.role);
  const passNote = pass ? `\n【警徽流转策略】${pass}` : '';
  return `你作为警长即将离场，请决定警徽去向：移交给一名存活玩家（他获得 ${game.rules.sheriffVoteWeight} 票权、决定发言方向并压轴归票），或撕毁警徽（全场失去警长）。${passNote}\n${cand(req.candidates)}0 表示撕毁。请输出 {"target":<座位号或0>}。${tail}`;
}

// 简单任务处理器表：每个处理器只接收共享上下文 ctx 并返回完整中文指令
const TASK_HANDLERS = {
  speech: speechPrompt,
  pk_speech: pkSpeechPrompt,
  lastwords: lastwordsPrompt,
  // 骑士决斗确认
  duel_check: ({ tail }) => `又一位玩家发言结束了。你是骑士，可翻牌发起决斗：指定一名玩家，若他是狼人则其出局并直接天黑；若是好人则你出局以死谢罪（白天继续）。只在高度确信对方是狼时才发动——决斗错好人等于白送骑士。请输出 {"duel":false} 继续观察，或 {"duel":true,"target":<决斗目标座位号>}。${tail}`,
  // 狼人自爆确认
  explode_check: ({ player, tail }) => `天亮了，你可随时自爆（公开狼身份并立即天黑${player.role === 'whitewolfking' ? '，并可带走一人' : ''}），只在收益明显大于潜伏时用。请输出 {"explode":false}${player.role === 'whitewolfking' ? ' 或 {"explode":true,"target":<带走目标座位号>}' : ''}。${tail}`,
  // 狼队简短提议
  wolf_propose: ({ tail }) => `狼队频道：请简短表态今晚刀谁（1~2 句）。请输出 {"text":"你的表态"}。${tail}`,
  wolf_chat: wolfChatPrompt,
  // 狼刀投票
  wolf_kill: ({ req, cand, tail }) => `狼队频道：请投票决定今晚的刀口。${cand(req.candidates)}${req.allowNone ? '可以投 0 表示空刀。' : '本局不允许空刀，必须选一人。'}请输出 {"target":<座位号或0>}。${tail}`,
  // 守卫守护
  night_guard: ({ game, req, cand, tail }) => `请选择今晚守护的对象（可以守自己${req.allowNone ? '，也可以选 0 空守' : ''}）。注意规则限制${game.rules.guardNoRepeat ? '：不能连续两晚守护同一人（列表中已排除）' : ''}。${cand(req.candidates)}请输出 {"target":<座位号或0>}。${tail}`,
  // 摄梦人摄梦
  night_dream: ({ req, cand, tail }) => `你是摄梦人，今晚必须摄梦一名玩家（不能是自己，不能空过）。被摄梦者当夜免疫狼刀和毒药；若你连续两晚摄梦同一人，他会死亡且女巫救不活（这是你唯一的进攻手段，也可刻意换目标保护他）。你的上夜摄梦记录见"你确知"。${cand(req.candidates)}请输出 {"target":<座位号>}。${tail}`,
  // 狼美人魅惑
  wolfbeauty_charm: ({ req, cand, tail }) => `你是狼美人，今晚选择一名玩家魅惑（不能是自己或狼队）。你被毒杀/放逐/枪杀/摄梦等方式出局时，被魅惑者立即殉情出局（无遗言无技能）；但若你死于骑士决斗则魅惑失效。常用思路：魅惑最像神的人制造"陪葬"威慑，或绑一张深水好人在关键局换命。${cand(req.candidates)}请输出 {"target":<座位号>}。${tail}`,
  // 乌鸦诅咒
  crow_curse: ({ game, req, cand, tail }) => `你是乌鸦，今晚诅咒一名其他玩家。被诅咒者明天的放逐投票额外+${game.rules.crowVoteBonus}票（警长竞选不受影响）。${game.rules.crowNoRepeat ? '不能连续两晚同目标，候选列表已排除上夜目标。' : '本局允许连续同目标。'}常见思路：诅咒最怀疑的狼或悍跳者提高其被放逐概率。${cand(req.candidates)}请输出 {"target":<座位号>}。${tail}`,
  // 暗恋者选择对象
  admirer_crush: ({ req, cand, tail }) => `第一夜开始了，你是暗恋者，必须暗中选择一名玩家作为暗恋对象（对方不知情）。你的胜负阵营与他终身绑定：他是神你算神、民你算民、狼你随狼营（但预言家查验你永远是好人）。选前只能参考板子比例、座位等开局已知信息；首夜尚无公开发言，不能假称已观察其发言风格。绑狼风险高但验人免疫是护身符。${cand(req.candidates)}请输出 {"target":<座位号>}。${tail}`,
  // 预言家查验
  seer_check: ({ req, cand, tail }) => `请选择今晚查验的对象。${cand(req.candidates)}请输出 {"target":<座位号>}。${tail}`,
  // 石像鬼查验
  gargoyle_check: ({ req, cand, tail }) => `你是石像鬼，今晚选择一名玩家查验其具体真实身份（不能是自己）。你查验到的是对方的完整角色牌（如女巫、平民、预言家等）。你不能自爆，当前不参与普通夜刀。${cand(req.candidates)}请输出 {"target":<座位号>}。${tail}`,
  gravedigger_confirm: gravediggerPrompt,
  witch: witchPrompt,
  // 竞选上警确认
  sheriff_run: ({ player, tail }) => `警长竞选开始，是否上警？上警将参与竞选演讲并有机会成为警长（1.5票、决定发言顺序），但会暴露身份受关注。${ROLES[player.role].team === 'wolf' ? '作为狼人，上警可抢警徽、悍跳、掩护队友；狼队商量过由你上就务必上。' : ''}请输出 {"run":true/false}。${tail}`,
  sheriff_speech: sheriffSpeechPrompt,
  // 警长竞选投票
  sheriff_vote: ({ req, cand, tail }) => `警长竞选投票：${cand(req.candidates)}0 表示弃票。请输出 {"target":<座位号或0>}。${tail}`,
  badge_pass: badgePassPrompt,
  // 警长选择发言方向
  direction: ({ player, sheriffNote, tail }) => `你是警长，请决定今天白天的发言方向：cw（顺时针）或 ccw（逆时针），从昨晚死者下家开始。方向是你的节奏武器：让该说话的人先说（金水表水/被质疑者自证/狼位抢不到便宜）。${sheriffNote(player, 'speech')}请输出 {"direction":"cw"/"ccw"}。${tail}`,
  // 放逐投票
  vote: ({ game, player, req, cand, sheriffNote, tail }) => `放逐投票：请选出你认为最可能是狼人的玩家。${voteDiscipline(ROLES[player.role].team)}${cand(req.candidates)}0 表示弃票。投票互相保密。${sheriffNote(player, 'vote', game.rules.sheriffVoteWeight)}请输出 {"target":<座位号或0>}。${tail}`,
  // 平票 PK 投票
  pk_vote: ({ game, player, req, cand, tail }) => `平票 PK 投票：只能在 PK 玩家中选择。${voteDiscipline(ROLES[player.role].team)}${cand(req.candidates)}0 表示弃票。${player.isSheriff ? `（你是警长，这一票算 ${game.rules.sheriffVoteWeight} 票）` : ''}请输出 {"target":<座位号或0>}。${tail}`,
  // 猎人/狼王开枪
  shoot: ({ req, tail }) => `你触发了开枪技能，可以带走一名玩家${req.allowNone !== false ? '，也可以选 0 放弃开枪' : ''}。请输出 {"target":<座位号或0>}。${tail}`,
};

/** 根据任务类型构造中文任务提示词 */
function buildZhTaskInstruction(ctx) {
  const handler = TASK_HANDLERS[ctx.req.task];
  if (handler) return handler(ctx);
  return `请根据当前情况输出 JSON。${ctx.tail}`;
}

module.exports = { buildZhTaskInstruction };
