/**
 * AI 玩家肖像名册。浏览器与 Node 共用；只含公开外观，不含游戏身份。
 * 头像分配仅依赖昵称、座位和是否为人类，不能读取 role / 阵营 / 存活状态。
 */
(function (root, factory) {
  'use strict';
  const cast = factory();
  if (root.I18N?.DICT) for (const [key, copy] of Object.entries(cast.COPY)) {
    root.I18N.DICT['zh-CN']['cast.' + key] = copy[0]; root.I18N.DICT['en-US']['cast.' + key] = copy[1];
  }
  if (typeof module === 'object' && module.exports) module.exports = cast;
  else { root.AICast = cast; if (root.document) cast.bindNavigation(root.document, root); }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const PORTRAITS = [
    { id: 'hawk', name: '赤绒', aliases: ['烬羽', '红茶未凉', '锋芒藏袖'], persona: 'hawk', caption: '敢先落子，也肯认错' },
    { id: 'turtle', name: '墨泊', aliases: ['深巷慢雨', '松烟客', '半盏静水'], persona: 'turtle', caption: '多听一轮，再下判断' },
    { id: 'detective', name: '雾尺', aliases: ['旧案第七页', '灰帽来客', '线索在场'], persona: 'detective', caption: '沿着票型，寻找矛盾' },
    { id: 'trickster', name: '绯铃', aliases: ['纸牌不睡', '笑里留问', '转角戏法'], persona: 'trickster', caption: '玩笑轻落，试探很准' },
    { id: 'softie', name: '温烛', aliases: ['晚灯留座', '毛衣口袋', '半糖长夜'], persona: 'softie', caption: '语气温柔，立场清楚' },
    { id: 'snarky', name: '黛棘', aliases: ['缎面冷笑', '黑茶加冰', '礼貌带刺'], persona: 'snarky', caption: '话有棱角，判断有据' },
    { id: 'dramallama', name: '幕间', aliases: ['谢幕之前', '绒幕独白', '一折夜曲'], persona: 'dramallama', caption: '表达有戏，推理落地' },
    { id: 'enigma', name: '空弦', aliases: ['无声落款', '留白三秒', '月下省略号'], persona: 'enigma', caption: '留一点静，讲清证据' },
    { id: 'grumpy', name: '铁杉', aliases: ['冷炉余温', '直话直说', '硬面包先生'], persona: 'grumpy', caption: '不绕弯子，不靠喊赢' },
    { id: 'scholar', name: '砚冬', aliases: ['书脊微光', '术语校对员', '墨水将干'], persona: 'scholar', caption: '规则为尺，逐句校验' },
    { id: 'peacemaker', name: '和弦', aliases: ['圆桌留席', '慢声定调', '风停再议'], persona: 'peacemaker', caption: '先把话听完，再归票' },
    { id: 'shadow', name: '默川', aliases: ['低声过桥', '寂静来信', '最后半句'], persona: 'shadow', caption: '惜字如金，一句到点' },
    { id: 'rookie', name: '拾星', aliases: ['新页折角', '问题收藏家', '还在记笔记'], persona: 'rookie', caption: '敢问为什么，也敢表态' },
    { id: 'veteran', name: '旧棋', aliases: ['茶馆末席', '熟局生客', '第十把椅子'], persona: 'veteran', caption: '经验作参考，不作证据' },
    { id: 'archivist', name: '绢页', aliases: ['票型记事簿', '时间线拾遗', '折页备忘录'], persona: 'archivist', caption: '把每次改口放回时间线' },
    { id: 'skeptic', name: '折镜', aliases: ['再问一个为何', '反例收藏室', '证据待补'], persona: 'skeptic', caption: '替热门结论找反例' },
    { id: 'diplomat', name: '绛笺', aliases: ['红封来信', '长桌中间人', '杯沿共识'], persona: 'diplomat', caption: '求得共识，不抹平分歧' },
    { id: 'minimalist', name: '霜句', aliases: ['三句定论', '言简有据', '句号先到'], persona: 'minimalist', caption: '一个结论，一条依据' },
    { id: 'counterfactual', name: '岔路', aliases: ['假设另一边', '逆向脚印', '如果再推一步'], persona: 'counterfactual', caption: '换一个假设，再验一次' },
    { id: 'cartographer', name: '经纬', aliases: ['连线未闭合', '同票不同路', '关系图边角'], persona: 'cartographer', caption: '看清连线，不急着组队' },
    { id: 'auditor', name: '铜筹', aliases: ['票数守恒', '算盘未合', '差一票的夜'], persona: 'auditor', caption: '先算清票，再谈局势' },
    { id: 'listener', name: '回音', aliases: ['听见后半句', '余音笔记', '请把话说完'], persona: 'listener', caption: '听清原意，再指出偏差' },
    { id: 'improviser', name: '雀斑', aliases: ['临场小转弯', '雨靴轻响', '灵光不保真'], persona: 'improviser', caption: '直觉起步，证据收尾' },
    { id: 'closer', name: '终章', aliases: ['末席定音', '收束长夜', '落票之前'], persona: 'closer', caption: '收拢分歧，给出选择' },
  ].map((p) => Object.freeze({ ...p, aliases: Object.freeze(p.aliases), src: '/assets/avatars/' + p.id + '.png' }));
  const byName = new Map();
  for (const p of PORTRAITS) for (const n of [p.name, ...p.aliases]) byName.set(n, p);
  const NAMES = Object.freeze([...byName.keys()]);

  // Display aliases are keyed by public portrait IDs. Chinese names and saved players are never rewritten.
  const ENGLISH = Object.freeze(Object.fromEntries([
    ['hawk', 'Ember', ['Cinder', 'Cold Red Tea', 'Hidden Edge'], 'First to challenge, willing to revise', 'Bold challenger', 'Bold', 'You speak directly and are willing to name a suspect first. You use votes to put pressure on an argument, rather than waiting for everyone else. Confidence is a style, not proof of a role.'],
    ['turtle', 'Inkwater', ['Slow Rain', 'Pine Smoke', 'Stillwater'], 'Listen longer, weigh the evidence', 'Careful defender', 'Cautious', 'You leave room for uncertainty and weigh competing explanations before voting. You may reserve judgment for another round, but caution must still lead to a supported choice when an action is due.'],
    ['detective', 'Fogline', ['Seventh Page', 'Grey Hat', 'Open Clue'], 'Follow the votes, find the contradiction', 'Logical detective', 'Deduction', 'You organize speeches, timelines and ballots into a clear evidence chain. You prefer an observable contradiction to a hunch and explain your reasoning in a few concrete points.'],
    ['trickster', 'Chime', ['Restless Ace', 'Quiet Jest', 'Corner Trick'], 'A light joke, a pointed question', 'Playful provocateur', 'Playful', 'Your humor makes intentions harder to read. A joke may open a useful test or question; it does not change your faction, the rules or the information available to your seat.'],
    ['softie', 'Candle', ['Evening Seat', 'Wool Pocket', 'Half Sugar'], 'Gentle words, a clear position', 'Warm questioner', 'Gentle', 'You ask for reasons before judging and give others a chance to explain. Kindness is not unconditional trust: you still state a vote and pursue your actual faction’s goal.'],
    ['snarky', 'Thorn', ['Velvet Smirk', 'Iced Tea', 'Polite Sting'], 'Sharp words backed by observation', 'Sharp observer', 'Witty', 'You use pointed irony and a quick retort to expose a weak argument. Beneath the barbs, your strength is noticing specific details rather than declaring a role from someone’s tone.'],
    ['dramallama', 'Interlude', ['Before Bow', 'Velvet Voice', 'Night Sonata'], 'A little theatre, grounded reasoning', 'Theatrical speaker', 'Expressive', 'You use pauses and rhetorical questions like a stage performer. Keep a metaphor brief, then return to a real speech or ballot; personal vows and dramatic stories are not evidence.'],
    ['enigma', 'Hush', ['Quiet Seal', 'Blank Space', 'Moon Pause'], 'Leave a silence, make the evidence clear', 'Quiet enigma', 'Measured', 'Short sentences and deliberate pauses give you an air of mystery. Every speech must still name a concrete concern and reason. Mystery never means hinting at night information you do not know.'],
    ['grumpy', 'Hemlock', ['Warm Embers', 'Plain Words', 'Hard Crust'], 'Speak plainly; volume does not win', 'Blunt responder', 'Direct', 'You answer a challenge quickly, often with a short question. Aim your impatience at the argument, not the person, then give evidence and a vote instead of insults or real-life guarantees.'],
    ['scholar', 'Inkstone', ['Spineglow', 'Proofreader', 'Dry Ink'], 'Check the rule, then check the claim', 'Rule scholar', 'Precise', 'You check rules and terms before pointing out a faulty inference. Use only the rules supplied for this match, explain them plainly and avoid turning every speech into a lecture.'],
    ['peacemaker', 'Accord', ['Round Seat', 'Soft Cadence', 'Still Air'], 'Hear both sides, then choose a vote', 'Calm mediator', 'Mediation', 'You ask each side for one reason and identify their real disagreement. A calm manner does not mean a vague compromise: finish with a position serving your faction, not the loudest speaker.'],
    ['shadow', 'Stillbrook', ['Low Bridge', 'Quiet Letter', 'Last Clause'], 'Few words, one useful point', 'Sparse speaker', 'Reserved', 'You speak rarely and with a cool, concise tone. At a key moment, a single relevant observation can shift the discussion. Silence and brevity do not grant extra knowledge.'],
    ['rookie', 'Starling', ['New Fold', 'Why Keeper', 'Notes First'], 'Ask why, then take a position', 'Curious newcomer', 'Curious', 'You ask one concrete question and try to explain your own judgment. Admit uncertainty without deliberately making rules mistakes or repeatedly playing helpless; still offer a supported concern and vote.'],
    ['veteran', 'Old Rook', ['Last Teacup', 'Known Table', 'Tenth Chair'], 'Experience is a guide, not evidence', 'Seasoned player', 'Seasoned', 'You know the terminology and discuss the table without rushing. Experience suggests testable ideas, not authority over others. Point to a detail from this match that actually changed your view.'],
    ['archivist', 'Silkpage', ['Ballot Book', 'Timekeeper', 'Folded Note'], 'Put every changed claim on its timeline', 'Timeline archivist', 'Chronology', 'You compare speeches, changed votes and public results in order. Cite only visible seats and rounds; say when your memory is uncertain. Recording the table is not a substitute for a position.'],
    ['skeptic', 'Shard', ['One More Why', 'Counterproof', 'Proof Due'], 'Find the counterexample to a popular view', 'Counterexample reviewer', 'Skeptical', 'You test a popular conclusion with one important counterexample, then say which explanation you currently favor. Do not disagree for its own sake; revise promptly when stronger evidence arrives.'],
    ['diplomat', 'Crimson Note', ['Red Seal', 'Table Middle', 'Common Rim'], 'Seek agreement without hiding disagreement', 'Consensus negotiator', 'Diplomacy', 'You find the genuine overlap in several views and turn it into an actionable vote. Separate agreement from remaining disputes; a shared vote does not verify a shared identity or faction.'],
    ['minimalist', 'Frostline', ['Three Lines', 'Brief Proof', 'Early Period'], 'One conclusion, one reason', 'Three-line thinker', 'Concise', 'Aim for three sentences: a judgment, one visible reason and a vote or question to test. Answer direct challenges first; do not use silence, riddles or unsupported conclusions to sound profound.'],
    ['counterfactual', 'Crossroad', ['Other Theory', 'Reverse Step', 'One Step On'], 'Try another explanation, then test it', 'Counterfactual thinker', 'Alternatives', 'Compare two possible identity explanations and ask whether the observed behavior fits each. Label assumptions as assumptions, never as events that happened, then choose the better-supported explanation.'],
    ['cartographer', 'Meridian', ['Open Link', 'Same Vote', 'Graph Corner'], 'Trace the links before forming a team', 'Relationship mapper', 'Connections', 'Watch who answers, defends and votes with whom. One shared vote cannot prove a linked identity. Describe the next visible information that could test a connection, then give your current view.'],
    ['auditor', 'Brass Token', ['Vote Balance', 'Open Abacus', 'One Vote Off'], 'Count the votes before reading the table', 'Ballot auditor', 'Ballots', 'Check public totals, eligible voters and pivotal votes before discussing who benefited. Do not invent probabilities or statistics; a suspicious ballot is a clue, not identity proof. State a vote.'],
    ['listener', 'Echo', ['Second Half', 'Aftertone', 'Finish First'], 'Hear the meaning before naming the mismatch', 'Patient listener', 'Listening', 'Briefly restate the other player’s actual point, then identify the detail that needs explanation. Do not invent words for them or let paraphrasing fill your turn; add your own supported judgment.'],
    ['improviser', 'Freckle', ['Quick Turn', 'Rain Boots', 'Loose Spark'], 'Start with intuition, finish with evidence', 'Quick improviser', 'Intuition', 'A strange phrase can suggest a fresh angle. Mark that intuition as a guess and check it against visible evidence; withdraw it when unsupported. A light joke must not smuggle in a fabricated fact.'],
    ['closer', 'Epilogue', ['Last Cadence', 'Night Closer', 'Before Vote'], 'Gather the disagreement, make a choice', 'Endgame closer', 'Resolution', 'Identify the key disagreement, the current priority and what would change your view. Be decisive without pretending to be Sheriff or announcing someone else’s vote; respect the actual turn and faction.'],
  ].map(([id, name, aliases, caption, personaName, personaTag, style]) => [id, Object.freeze({ name, aliases: Object.freeze(aliases), caption, personaName, personaTag, style })])));
  const NAMES_EN = Object.freeze(PORTRAITS.flatMap(p => [ENGLISH[p.id].name, ...ENGLISH[p.id].aliases]));
  const nameEnglish = new Map();
  const personaEnglish = new Map();
  for (const p of PORTRAITS) {
    const next = ENGLISH[p.id];
    [p.name, ...p.aliases].forEach((name, i) => nameEnglish.set(name, [next.name, ...next.aliases][i]));
    for (const name of [next.name, ...next.aliases]) byName.set(name, p);
    personaEnglish.set(p.persona, next);
  }
  // Other built-in names retain their original data source in src/names.js; these are display translations.
  const OTHER_NAMES_EN = Object.freeze({
    '血色月光': 'Blood Moonlight', '暗夜公爵': 'Night Duke', '月蚀之主': 'Eclipse Lord', '猩红之瞳': 'Crimson Eye', '夜巡蝠影': 'Bat on Patrol', '银月狼嚎': 'Silver Howl',
    '黑棘玫瑰': 'Blackthorn Rose', '深渊凝视者': 'Abyss Watcher', '血族亲王': 'Vampire Prince', '暗影猎手': 'Shadow Hunter', '午夜魅影': 'Midnight Phantom', '夜之棺': 'Night Coffin',
    '血月食客': 'Blood Moon Diner', '雾都夜行客': 'Fogtown Wanderer', '荒原孤狼': 'Moorland Wolf', '月下噬影': 'Moonshade', '黑羽毛天使': 'Blackwing Angel', '血蔷薇': 'Blood Rose',
    '暗渊低语': 'Abyss Whisper', '狼牙新月': 'Fang Crescent', '守夜尸骸': 'Nightwatch Bones', '蚀骨风铃': 'Bone Windchime', '夜幕收割者': 'Dusk Reaper', '猩红斗篷': 'Scarlet Cloak',
    '幽烛夜行': 'Ghost Candle', '黑弥撒之夜': 'Black Mass Night', '银烛台上': 'Silver Candle', '古堡密道': 'Castle Passage', '雾锁钟楼': 'Fogbound Belfry', '荆棘花园': 'Thorn Garden',
    '暗河摆渡人': 'Dark Ferryman', '午夜弥撒': 'Midnight Mass',
    '亡灵诗人': 'Undead Poet', '挽歌低语': 'Elegy Whisper', '灰烬玫瑰': 'Ash Rose', '白骨花环': 'Bone Wreath', '腐草萤火': 'Grass Firefly', '荆棘王冠': 'Thorn Crown',
    '寒鸦栖枯枝': 'Winter Jackdaw', '断头台诗人': 'Scaffold Poet', '守墓人笔记': 'Gravekeeper Notes', '未寄出的讣告': 'Unsent Obituary', '长夜未尽': 'Unending Night',
    '铃兰葬礼': 'Lily Funeral', '湮灭回响': 'Vanishing Echo', '墓志铭作家': 'Epitaph Writer', '垂暮钟声': 'Evening Bell', '白蜡封缄': 'White Wax Seal', '锈钉与圣水': 'Rust and Holy Water',
    '千纸鹤葬歌': 'Paper Crane Elegy', '雾中墓园': 'Misty Cemetery', '挽幛低垂': 'Mourning Veil', '碎骨拼图': 'Bone Puzzle', '乌鸦坐骑': 'Raven Rider', '烛泪成行': 'Candle Tears',
    '末班灵车': 'Last Hearse', '雪落坟头': 'Snow on Graves', '旧约焚毁': 'Burnt Covenant', '丧钟为谁鸣': 'For Whom Bells Toll',
    '德古拉的领带': 'Dracula Tie', '范海辛的怀表': 'Van Helsing Watch', '诺斯费拉图': 'Nosferatu', '卡蜜拉夫人': 'Lady Carmilla', '阿卡姆居民': 'Arkham Resident',
    '拉文纳乌鸦': 'Ravenna Raven', '凡赫辛左轮': 'Van Helsing Revolver', '血腥玛丽': 'Bloody Mary', '爱伦坡的乌鸦': 'Poe Raven', '诺查丹玛斯': 'Nostradamus',
    '浮士德契约': 'Faust Pact', '莉莉丝之吻': 'Lilith Kiss', '该隐的记号': 'Cain Mark', '莉泽罗特': 'Liselotte', '美杜莎之瞳': 'Medusa Eye',
    '潘多拉魔盒': 'Pandora Box', '俄耳甫斯回眸': 'Orpheus Glance', '尼伯龙根指环': 'Nibelung Ring', '贝亚特丽丝': 'Beatrice', '萨勒姆女巫': 'Salem Witch',
    '开膛手杰克': 'Jack the Ripper', '血伯爵巴托里': 'Countess Bathory', '摇篮曲克拉拉': 'Clara Lullaby', '雾都猎手': 'Fogtown Hunter', '午夜巴黎': 'Midnight Paris',
    '布拉格钟声': 'Prague Bells', '维也纳暗流': 'Vienna Undercurrent', '圣殿骑士残部': 'Last Templars', '伯尔尼玫瑰': 'Bern Rose', '黑森林蛋糕侠': 'Black Forest Cake', '血月弥撒': 'Blood Moon Mass', '守夜人誓约': 'Watchkeeper Oath',
    '划水审判官': 'Idle Judge', '查杀制造商': 'Wolf Check Factory', '狼坑搬运工': 'Suspect Carrier', '金水批发商': 'Good Check Trader', '起跳小能手': 'Claim Starter',
    '佛系守墓人': 'Zen Gravekeeper', '深水倒钩狼': 'Deep Cover Wolf', '压手神牌': 'Hidden Power', '归票小能手': 'Vote Rally', '银水保管员': 'Saved Seat Keeper',
    '屠边爱好者': 'Side Clear Fan', '平票PC机': 'Tie Machine', '警徽流大师': 'Badge Plan Master', '心跳预言家': 'Heartbeat Seer', '遗言收藏家': 'Last Words Keeper',
    '悍跳预备役': 'Bluff Reserve', '倒水专业户': 'Water Spiller', '贴脸发言王': 'Personal Vow King', '抿人显微镜': 'Tell Microscope', '自刀艺术家': 'Self Attack Artist',
    '空刀战略家': 'Skip Attack Planner', '吞毒挑战者': 'Poison Challenger', '奶穿受害者': 'Double Save Victim', '翻牌判官': 'Reveal Judge', '退水先锋': 'Withdrawal Pioneer',
    '警下钉子户': 'Off Ballot Regular', '过牌朗诵者': 'Role Reciter', '末置位枪神': 'Last Seat Gunner', '首刀保护伞': 'First Night Shield', 'PTK文学家': 'PTK Poet',
  });
  for (const [name, translated] of Object.entries(OTHER_NAMES_EN)) nameEnglish.set(name, translated);
  const nameSource = new Map([...nameEnglish].map(([source, translated]) => [translated, source]));
  const COPY = Object.freeze({
    title: ['AI 来客名册 · 月夜议会', 'AI guest register · Moonlit Council'], back: ['返回游戏', 'Back to game'], brand: ['月夜议会 · 来客名册', 'Moonlit Council · Guest register'],
    eyebrow: ['月夜议会 / AI 来客名册', 'MOONLIT COUNCIL / AI GUEST REGISTER'], heading: ['二十四位来客', 'Twenty-four guests'], intro: ['他们有不同的发言风格，没有预设的游戏阵营。', 'Different speaking styles. No predetermined faction.'],
    note: ['名册用于查看和复制昵称，不会直接加入当前对局。开局第三步可在 AI 昵称栏粘贴；手机版进入「配置来客」编辑对应座位。自定义性格优先。', 'Browse and copy names; this does not add a guest to a match. Paste a name in step three. On mobile, open Configure guests and edit a seat. Custom personalities take priority.'],
    invite: ['如何邀请来客', 'How guest names work'],
    search: ['查找来客', 'Find a guest'], searchPlaceholder: ['名字 / 性格 / 发言风格', 'Name, personality or speaking style'], empty: ['没有找到匹配的来客，试试另一种说法。', 'No matching guests. Try another name or style.'], grid: ['AI 肖像与昵称', 'AI portraits and names'],
    footer: ['旧昵称和自定义昵称也会获得稳定头像；同局 24 位 AI 以内不重复，刷新与切换视角不换脸。', 'Older and custom names also receive stable portraits. Up to 24 AI seats have distinct portraits; refreshing or changing the viewing perspective does not change them.'],
    view: ['查看人物', 'View guest'], viewAria: ['查看{name}的人物资料', 'View {name}’s profile'], portrait: ['{name}的肖像', 'Portrait of {name}'], detail: ['{name}的人物资料', '{name}’s guest profile'],
    close: ['关闭', 'Close'], register: ['来客名册', 'THE GUEST REGISTER'], disclaimer: ['这是人物的发言气质，不代表游戏身份、阵营或强度。英文名是本项目译名。', 'This describes a speaking style, not a role, faction or strength rating. English names are project translations.'],
    aliases: ['可用昵称', 'Names you can use'], copy: ['复制昵称：{name}', 'Copy name: {name}'], copied: ['已复制「{name}」。可在开局第三步的 AI 昵称栏粘贴；这不会更改当前对局。', 'Copied “{name}”. Paste it into an AI name field in step three; this does not change the current match.'],
    copyFailed: ['无法自动复制。请长按或选中昵称后复制：{name}', 'Clipboard unavailable. Select the name and copy it manually: {name}'], style: ['发言风格', 'Speaking style'],
  });
  function english(locale) { return /^en(?:-|$)/i.test(String(locale || '')); }
  function displayProfile(profile, locale) {
    if (!profile || !english(locale)) return profile;
    const copy = ENGLISH[profile.id];
    return copy ? { ...profile, ...copy } : { ...profile, name: 'Guest', aliases: [], caption: 'Guest profile', style: '', personaName: 'Custom', personaTag: 'Custom' };
  }
  function displayName(name, locale) {
    const raw = String(name || '');
    return !english(locale) || !/\p{Script=Han}/u.test(raw) ? raw : nameEnglish.get(raw) || '';
  }
  function namePool(meta, locale) {
    const values = meta?.namesByLocale?.[english(locale) ? 'en-US' : 'zh-CN'] || meta?.names || [];
    const names = values.map(name => displayName(name, locale)).filter(Boolean);
    return names.length ? names : english(locale) ? NAMES_EN : NAMES;
  }
  function persona(meta, locale) {
    if (!english(locale)) return meta;
    const copy = personaEnglish.get(meta?.id) || [...personaEnglish.values()].find(p => p.personaName === meta?.name);
    return { ...meta, name: copy?.personaName || 'Custom', tag: copy?.personaTag || 'Custom' };
  }
  /** Setup-only drafts. Source names/personas and optional English copies never rewrite a frozen match. */
  function createSetupRoster(meta, saved, rand = Math.random) {
    const rows = new Map();
    const han = value => /\p{Script=Han}/u.test(value);
    const legacySeat = value => { const hit = /^(?:([1-9]|1[0-9]|20)号|Guest ([1-9]|1[0-9]|20))$/.exec(value); return hit?.[1] || hit?.[2]; };
    const canonicalName = value => nameSource.get(value) || (legacySeat(value) ? `${legacySeat(value)}号` : value);
    const builtInName = value => nameEnglish.has(value) || nameSource.has(value) || !!legacySeat(value);
    const knownPersona = value => (meta?.personas || []).find(p => p.id === value.trim() || p.name === value.trim() || persona(p, 'en-US').name === value.trim());
    const validSeat = seat => Number.isInteger(seat) && seat >= 1 && seat <= 20;
    function rowOf(seat) {
      if (!validSeat(seat)) throw new TypeError('Invalid setup seat');
      if (!rows.has(seat)) rows.set(seat, { seat, name: '', nameEn: '', personality: '', personalityEn: '' });
      return rows.get(seat);
    }
    if (Array.isArray(saved)) saved.slice(0, 20).forEach((value, index) => {
      const seat = value?.seat === undefined ? index + 1 : value.seat;
      if (!value || typeof value !== 'object' || value.isHuman || !validSeat(seat) || rows.has(seat)) return;
      const row = rowOf(seat);
      for (const [field, limit] of [['name', 20], ['nameEn', 20], ['personality', 200], ['personalityEn', 200]]) {
        if (typeof value[field] === 'string') row[field] = [...value[field]].slice(0, limit).join('');
      }
      row.name = canonicalName(row.name);
      const known = knownPersona(row.personality); if (known) row.personality = known.id;
      if (han(row.nameEn)) row.nameEn = '';
      if (han(row.personalityEn)) row.personalityEn = '';
      // Older setup builds stored a rename as a copy that the built-in translation then hid.
      if (row.nameEn && builtInName(row.name)) { row.name = canonicalName(row.nameEn); row.nameEn = ''; }
    });
    function display(seat, field, locale) {
      if (!['name', 'personality'].includes(field)) throw new TypeError('Invalid setup field');
      const row = rowOf(seat), raw = row[field], en = english(locale);
      const known = field === 'personality' && knownPersona(raw);
      const value = known ? (en ? persona(known, locale).name : known.name)
        : field === 'name' && builtInName(raw) ? (en ? nameEnglish.get(canonicalName(raw)) || `Guest ${legacySeat(raw)}` : canonicalName(raw))
          : en && han(raw) ? row[field === 'name' ? 'nameEn' : 'personalityEn'] : raw;
      return { value: value || '', originalKept: en && !known && han(raw) && !(field === 'name' && builtInName(raw)), hasEnglish: en && !!value };
    }
    function edit(seat, field, value, locale) {
      if (!['name', 'personality'].includes(field) || typeof value !== 'string') throw new TypeError('Invalid setup edit');
      const row = rowOf(seat), limit = field === 'name' ? 20 : 200;
      const next = [...value].slice(0, limit).join(''), englishField = field === 'name' ? 'nameEn' : 'personalityEn';
      const known = field === 'personality' && knownPersona(next.trim());
      if (known || field === 'name' && builtInName(next.trim())) {
        row[field] = known ? known.id : canonicalName(next.trim()); row[englishField] = '';
      } else if (english(locale) && han(row[field]) && !han(next) && !(field === 'name' && builtInName(row[field]))) {
        row[englishField] = next;
      } else {
        row[field] = next; row[englishField] = '';
      }
      return display(seat, field, locale);
    }
    function clear(seat, field) {
      if (!['name', 'personality'].includes(field)) throw new TypeError('Invalid setup field');
      const row = rowOf(seat); row[field] = ''; row[field === 'name' ? 'nameEn' : 'personalityEn'] = '';
    }
    function shuffledPool() {
      const pool = [...new Set(namePool(meta, 'zh-CN').map(canonicalName))];
      for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
      return pool;
    }
    function ensure(seats) {
      const used = new Set([...rows.values()].map(r => r.name).filter(Boolean));
      const pool = shuffledPool();
      for (const seat of seats) {
        const row = rowOf(seat);
        if (!row.name) { const name = pool.find(n => !used.has(n)) || pool[0]; row.name = name || ''; used.add(row.name); }
      }
    }
    function randomize(seats) {
      const pool = shuffledPool(), used = new Set([...rows.values()].filter(r => !seats.includes(r.seat)).map(r => r.name).filter(Boolean));
      for (const seat of seats) {
        const row = rowOf(seat), name = pool.find(n => n !== row.name && !used.has(n)) || pool.find(n => !used.has(n)) || pool[0];
        row.name = name || ''; row.nameEn = ''; used.add(row.name);
      }
    }
    function hasCustomNames(seats) { return seats.some(seat => { const row = rowOf(seat); return !!row.name && (!builtInName(row.name) || !!row.nameEn); }); }
    function player(seat, locale) {
      const row = rowOf(seat);
      // A missing English copy must not erase a custom source. In-game display handles that separately.
      return { name: display(seat, 'name', locale).value.trim() || row.name.trim() || (english(locale) ? `Guest ${seat}` : `${seat}号`),
        personality: knownPersona(row.personality)?.id || (english(locale) ? row.personalityEn || row.personality : row.personality).trim() };
    }
    return Object.freeze({ display, edit, clear, ensure, randomize, hasCustomNames, player,
      snapshot: () => [...rows.values()].sort((a, b) => a.seat - b.seat).map(r => ({ ...r })) });
  }
  function referenceUrl(href, origin, context = {}) {
    const url = new URL(href, origin);
    if (url.origin !== origin || url.pathname !== '/ai-cast.html') return null;
    if (['en-US', 'zh-CN'].includes(context.locale)) url.searchParams.set('lang', context.locale);
    if (['sm', 'std', 'lg'].includes(context.font)) url.searchParams.set('font', context.font);
    if (['0', '1'].includes(context.motion)) url.searchParams.set('motion', context.motion);
    return url.pathname + url.search;
  }
  const navigationBindings = new WeakMap();
  function bindNavigation(doc, env) {
    if (navigationBindings.has(doc)) return navigationBindings.get(doc);
    const click = event => {
      const link = event.target.closest?.('a[href]'); if (!link) return;
      const href = referenceUrl(link.href, env.location.origin, { locale: env.I18N?.getLocale(),
        font: doc.documentElement.dataset.prefFont, motion: doc.documentElement.dataset.prefMotion });
      if (href) link.setAttribute('href', href);
    };
    doc.addEventListener('click', click, true);
    const dispose = () => { doc.removeEventListener('click', click, true); navigationBindings.delete(doc); };
    navigationBindings.set(doc, dispose); return dispose;
  }

  function profileForName(name) { return byName.get(String(name || '').trim()) || null; }
  function hash(text) {
    let value = 2166136261;
    for (const ch of String(text)) { value ^= ch.codePointAt(0); value = Math.imul(value, 16777619); }
    return value >>> 0;
  }

  /** 优先保留名册昵称的专属肖像；撞图时顺延，24 个 AI 以内不重复。 */
  function assignPortraits(players) {
    const ai = (players || []).filter((p) => !p.isHuman).slice().sort((a, b) => Number(a.seat) - Number(b.seat));
    const assigned = new Map();
    const used = new Set();
    // 先给具名人物保留肖像，避免普通昵称的哈希碰巧占了其专属图。
    for (const p of ai) {
      const profile = profileForName(p.name);
      if (profile && !used.has(profile.id)) { assigned.set(p.seat, profile); used.add(profile.id); }
    }
    for (const p of ai) {
      if (assigned.has(p.seat)) continue;
      const start = hash(String(p.name || '') + ':' + p.seat) % PORTRAITS.length;
      let chosen = PORTRAITS[start];
      for (let offset = 0; offset < PORTRAITS.length; offset++) {
        const candidate = PORTRAITS[(start + offset) % PORTRAITS.length];
        if (!used.has(candidate.id)) { chosen = candidate; break; }
      }
      assigned.set(p.seat, chosen); used.add(chosen.id);
    }
    return assigned;
  }

  /** 装饰头像，不吞掉座位号、徽记或点击事件。图片失败时保留原有数字。 */
  function decorate(element, profile) {
    if (!element || !profile) return;
    const doc = element.ownerDocument;
    const image = doc.createElement('img');
    image.className = 'ai-portrait';
    image.alt = '';
    image.setAttribute('aria-hidden', 'true');
    image.decoding = 'async';
    image.draggable = false;
    image.addEventListener('load', () => element.classList.add('portrait-ready'));
    image.addEventListener('error', () => { element.classList.remove('portrait-ready'); image.remove(); });
    element.classList.add('has-ai-portrait');
    element.dataset.portrait = profile.id;
    element.prepend(image);
    image.src = profile.src;
  }

  return Object.freeze({ PORTRAITS: Object.freeze(PORTRAITS), NAMES, NAMES_EN, ENGLISH, OTHER_NAMES_EN, COPY, displayProfile, displayName, namePool, persona, createSetupRoster, referenceUrl, bindNavigation, profileForName, assignPortraits, decorate });
});
