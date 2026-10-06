/** Display-only translations of implemented content. IDs, rules and evidence status stay authoritative. */
'use strict';
(function (root) {
  const ROLES_EN = Object.freeze({
    villager: 'Villager', wolf: 'Werewolf', wolfking: 'Wolf King', whitewolfking: 'White Wolf King',
    seer: 'Seer', witch: 'Witch', hunter: 'Hunter', guard: 'Guard', idiot: 'Idiot',
    knight: 'Knight', dreamer: 'Dreamer', wolfbeauty: 'Wolf Beauty', crow: 'Crow', hiddenwolf: 'Hidden Wolf', admirer: 'Admirer',
    gargoyle: 'Gargoyle', gravedigger: 'Gravedigger',
  });
  // Project translations, not official English role names. Display copies never change engine metadata.
  const ROLE_COPY_EN = Object.freeze({
    villager: ['No special ability. Use reasoning and speeches to help the good team win.', 'You have no special ability and take no action at night. During the day, identify wolves through reasoning, share your evidence and vote to help the good team win.'],
    wolf: ['Attack one player each night with your team. A daytime self-reveal ends the day.', 'Choose a victim with your wolf teammates each night. Hide your identity and mislead the good team during the day. On your speaking turn you may self-reveal, immediately ending the day, if this match allows it.'],
    wolfking: ['A wolf with a final shot after eligible deaths; poison and an ordinary self-reveal do not permit the shot.', 'You are a wolf and participate in the team attack. After a wolf attack, exile or shot eliminates you, you may shoot a living player. Poison does not permit a shot, and an ordinary self-reveal cannot take another player with you. See the rulebook for other ineligible deaths.'],
    whitewolfking: ['Only a daytime self-reveal can eliminate another player. Other deaths do not activate this ability.', 'You are a wolf and participate in the team attack. Only a daytime self-reveal activates your ability to eliminate another living player. That victim receives no last words by default. No other type of elimination activates your ability.'],
    seer: ['Check one player each night and privately learn whether they register as wolf or good.', 'Each night, check another living player. Only you receive the result, which says good or wolf, not their exact role. The Hidden Wolf and Admirer always register as good. Use your results to help the good team during the day.'],
    witch: ['One antidote saves the wolf victim; one poison eliminates a player. At most one potion per night.', 'You have one antidote and one poison for the entire match. Each night you learn whom the wolves attacked. You may save that night\u2019s victim with the antidote, poison a living player, or use neither. You may use at most one potion per night. Self-save permission follows this match\u2019s rules.'],
    hunter: ['An eligible attack, exile or shot death allows a final shot. Poison prevents it. You may decline to shoot.', 'After a wolf attack, exile or shot eliminates you, you may reveal your role and shoot a living player. Poison does not permit a shot. You may choose not to shoot. Other ineligible deaths and chained shots are explained in the rulebook.'],
    guard: ['Protect one player from wolf attacks each night, including yourself. Repeat targets follow the match rules; protection does not stop poison.', 'Each night, protect a player, including yourself, or skip protection. The target is protected from the wolf attack, not poison. Consecutive protection of the same player is prohibited by default. If the Witch also saves the wolf victim, the result follows this match\u2019s Guard + antidote setting.'],
    idiot: ['Reveal your role to survive your first exile. You can keep speaking but lose your vote.', 'When first exiled, reveal your role to survive. Afterward you may still speak and be voted for, but permanently lose your voting rights. This protection works only once. Night attacks, poison and shots still eliminate you normally.'],
    knight: ['Duel during the day outside the Sheriff election. A wolf target dies and night begins; a good target makes you die instead.', 'During daytime speeches, outside the Sheriff election, reveal your role to duel another living player. If their role card is a wolf, they are eliminated and night begins. If it is good, you die instead. You cannot duel yourself. The result uses the role card, not the Admirer\u2019s bonded winning team.'],
    dreamer: ['Choose another player nightly. The dreamwalker resists attack and poison; two consecutive dreams kill them. Your night death also kills that night\u2019s dreamwalker.', 'Every night you must choose another player as the dreamwalker. That player is immune to the wolf attack and poison that night; a Witch potion is still consumed. Dreaming the same player on two consecutive nights kills them, and your death at night also eliminates that night\u2019s dreamwalker. Neither protection nor the antidote can prevent these deaths; a Hunter or Wolf King killed this way cannot shoot.'],
    wolfbeauty: ['Charm a non-teammate each night. Your elimination can eliminate the charmed player; a Knight duel breaks the charm. You cannot self-reveal.', 'You participate in wolf discussion and the team attack. Separately, you may charm another non-wolf player each night. If poison, exile, a shot or a dream-related death eliminates you, the current charmed player immediately dies with no last words or death ability. A Knight duel cancels the charm. You cannot self-reveal.'],
    crow: ['Curse another player to add exile votes the next day. Vote weight and repeat-target restrictions follow this match\u2019s rules.', 'Curse another player each night to add votes against them in the next day\u2019s exile vote. The Sheriff election is unaffected. Use the match\u2019s effective vote bonus and consecutive-target restriction: new matches default to one extra vote and no consecutive repeat, while older saves retain their original rules. Runoff and all-abstain details use project conventions pending official verification.'],
    hiddenwolf: ['You know the wolves, but they do not know you. Checks register good; no self-reveal. Taking over the attack follows this match\u2019s rules.', 'You are a concealed wolf. While other wolves remain, you know them but they do not know you; you do not join wolf discussion, vote on the attack or see the victim. When all other wolves are eliminated, you gain a night attack only if this match enables takeover. Legacy matches may never grant an attack. Seer checks always register you as good. You win with the wolves and cannot self-reveal.'],
    admirer: ['Privately choose a player on the first night. Your winning team follows that player for the match; checks always register you as good.', 'Act first on the first night and secretly choose another player to admire. They are not told. Your win-condition category follows theirs for the entire match: power role, villager or wolf. The bond persists after their death. Regardless of the bond, Seer checks always register you as good. You have no other active ability.'],
    gargoyle: ['Check one player\u2019s exact role each night. You do not know wolves at start and cannot self-reveal. You take over the attack when ordinary wolves die.', 'You are in the wolf faction. Each night, check another living player and privately learn their exact role card. At the start, wolves do not know you and you do not know them. Seer checks register you as a wolf. You cannot self-reveal. When all ordinary wolves are eliminated, you take over the wolf attack each night.'],
    gravedigger: ['From Night 2, privately learn whether the previous day\u2019s exiled player was good or wolf.', 'You are a power role on the good team. You take no action on the first night. From Night 2 onwards, you privately learn whether the player exiled by voting on the preceding day was good or wolf (or that no one was exiled). You do not learn about deaths from night attacks, poison or shots.'],
  });
  // Stable strategy IDs from /api/meta. These are examples used by this project, not official rules.
  const STRATEGIES_EN = Object.freeze({
    'wolf-hantiao': ['False Seer claim', 'Run for Sheriff pretending to be the Seer. Report invented checks: good on teammates or wolf on the real Seer. Give a future check plan and a consistent account of your reasoning; continue the claim with new reports each day.'],
    'wolf-chongfeng': ['Direct pressure', 'Firmly support the teammate making a false claim. Attack gaps in the real Seer\u2019s reasoning and persuade good players to vote against suspected power roles.'],
    'wolf-shenshui': ['Quiet infiltration', 'Stay low-profile, establish a good-player image and follow majority votes. Avoid attention and benefit when good players turn on one another.'],
    'wolf-daogou': ['Earn trust by distancing', 'Support the real Seer publicly and, when useful, question a teammate. Earn trust before switching sides later.'],
    'wolf-haorenbang': ['Good-player shortlist', 'Name a shortlist containing roughly equal numbers of good players and teammates, differing by at most one. Put teammates in the middle. Give the list without explaining its construction.'],
    'wk-hantiao': ['False Seer claim', 'Claim Seer forcefully. If you are exposed, use your eligible final shot to eliminate the real Seer or Witch.'],
    'wk-chongfeng': ['Aggressive support', 'Lead pressure in support of the wolf team. If exiled, aim your eligible final shot at a high-value good role.'],
    'wk-shenshui': ['Concealed final shot', 'Stay quiet and appear good, preserving your final shot for a high-value target late in the match.'],
    'wwk-bibao': ['Trade by self-reveal', 'Identify an important power role and use a daytime self-reveal to eliminate them, shortening the day and removing their influence.'],
    'wwk-shenshui': ['Patient concealment', 'Stay concealed until you have a valuable target for your self-reveal. Do not waste the ability on an uncertain target.'],
    'wwk-hantiao': ['Claim, then reveal', 'Use a false Seer claim to draw out the real Seer, then consider eliminating them with your self-reveal.'],
    'seer-shangjing': ['Lead the Sheriff election', 'Run for Sheriff. State your actual check, explain why you chose it and give a future check plan. Ask the good team to support your badge.'],
    'seer-qiangyan': ['Prioritize influential suspects', 'Check outspoken players or those supporting a suspicious side. Do not waste checks on players you already consider certainly good.'],
    'seer-houzhi': ['Reveal from a later seat', 'If an earlier speaker makes a false Seer claim, stay composed and reveal on your later turn. Use the fuller information to earn the good team\u2019s trust.'],
    'witch-shouye': ['Flexible potion use', 'You may save or pass on the first night: saving preserves a key player; passing keeps the antidote for later wolf self-attacks or important victims. In the middle and late game, poison only your strongest wolf read.'],
    'witch-jinshen': ['Careful potion use', 'Do not spend poison on weak suspicion. Compare speeches, votes and check claims before choosing a target.'],
    'witch-qitiao': ['Reveal to lead', 'After the Seer dies, reveal as the Witch and report your information, such as the last night\u2019s victim and useful check targets. Take over leadership as a credible good role.'],
    'hunter-shenshui': ['Concealed Hunter', 'Appear ordinary and avoid revealing too early. Preserve your shot as a threat to the wolves.'],
    'hunter-tiaoshen': ['Reveal as a deterrent', 'When the timing is right, claim Hunter to deter the wolves: the threat of your shot can discourage them from attacking you.'],
    'hunter-guoduan': ['Decisive final shot', 'If an eligible death allows a shot, choose the strongest wolf suspect from the public evidence rather than retaliating emotionally.'],
    'guard-shoushen': ['Protect key roles', 'Prioritize exposed power roles such as the Seer or Witch. If the Witch still has the antidote, beware of the lethal Guard + antidote interaction.'],
    'guard-zishou': ['Rotate protection', 'Consider protecting yourself on the first night, then rotate between other players and power roles. Do not repeat a prohibited target; change targets to outguess the wolf attack.'],
    'k-zhencha': ['Evidence-based duel', 'Use speeches and votes to identify a strong wolf suspect before dueling. Do not spend the duel on a weak read.'],
    'k-weishe': ['Public deterrent', 'In a critical position, claim Knight to discourage aggressive wolf claims and self-reveals and clarify the good team\u2019s reads. The deterrent itself can reveal information.'],
    'k-shenshui': ['Hidden Knight', 'Stay concealed and gather evidence. Duel when it can break a deadlock or remove a dangerous wolf.'],
    'idiot-dibiao': ['Keep a low profile', 'Speak like an ordinary good Villager. A reveal after your first exile proves your role but costs your voting rights, so avoid being exiled early.'],
    'idiot-kangtui': ['Absorb a mistaken exile', 'Do not fear being pushed for exile: revealing proves your role and redirects wolf pressure, helping the good team absorb another round.'],
    'v-luoji': ['Logical deduction', 'Compare claims, speeches and votes. Build a wolf shortlist from contradictions rather than role powers you do not have.'],
    'v-dangdao': ['Draw the night attack', 'Use confident good-player speeches to attract a wolf attack and protect important power roles.'],
    'v-zhatiao': ['Seer bluff', 'If nobody claims Seer or the real Seer has died, consider a false claim to draw a wolf attack. Report an invented good check on a trusted player and a badge plan. If a Seer claim already exists, do not compete with it and confuse the table.'],
    'v-biaoshui': ['Explain your good read', 'Clearly explain your reasoning and vote history when suspected. Help the good team distinguish you from wolves.'],
    'dr-humeng': ['Protect by dreaming', 'Dream a key good player when they may be attacked, remembering that dreaming them again the next night would kill them.'],
    'dr-shameng': ['Eliminate by repeat dream', 'If you strongly suspect a wolf, consider dreaming them on consecutive nights to eliminate them.'],
    'dr-zisha': ['Trade your life', 'Late in the game, if you expect the wolves to attack you, deliberately dream your strongest wolf suspect. Your night death then eliminates the dreamwalker, trading your life for theirs.'],
    'wb-bangshen': ['Charm an important role', 'Charm an important good role so your elimination can also eliminate them.'],
    'wb-shenshui': ['Concealed charm', 'Keep a low profile among the wolves and charm a quiet good player. If you are exiled, take that player with you to preserve your teammates\u2019 chances.'],
    'wb-fangjue': ['Avoid the Knight', 'Avoid attracting a Knight duel: a duel death cancels your charm rather than taking its target with you.'],
    'cr-zhureng': ['Curse the leading suspect', 'Curse your strongest wolf suspect to focus the good team\u2019s pressure. Respect repeat-target restrictions and rotate between legal suspects. Do not invent evidence to justify the extra votes.'],
    'cr-yinshen': ['Concealed Crow', 'Keep your role hidden and use curses to help the good team without drawing a night attack.'],
    'cr-poju': ['Challenge a false claim', 'Prioritize the most suspicious false claimant and use the extra votes to break an exile tie. If repeat curses are prohibited, choose another wolf suspect.'],
    'hw-hantiao': ['False Seer claim', 'You genuinely register as good to checks. Boldly claim Seer with invented checks; the real Seer cannot check you as wolf. Your wolf teammates do not know you, so do not expect coordinated support.'],
    'hw-shenshui': ['Deep infiltration', 'Reason like a Villager and vote for the good team\u2019s consensus target. Before takeover you do not know the wolf victim; afterward, do not present private attack information as public evidence.'],
    'hw-jiepan': ['Take over public leadership', 'After the real Seer is attacked, claim to continue their badge plan. Use your good check registration to take over the good team\u2019s direction and steer votes toward power roles.'],
    'ad-haoren': ['Start with good-player reasoning', 'The template assumes a roughly two-thirds chance of choosing a good bond. Reason seriously and help identify wolves; even with a wolf bond, good check registration can help you survive before changing sides. This is a board-dependent tactic, not a fixed game probability.'],
    'ad-guicha': ['Watch check claims', 'Follow public check reports to infer the side of your bond. If someone reports your admired player as wolf, consider that you may follow the wolves and adjust carefully rather than immediately giving them strong public support.'],
    'ad-zangpai': ['Conceal your bond', 'Keep both your role and your chosen bond hidden. Adjust your public play to the winning team you actually follow.'],
    'gg-toushen': ['Probe power roles', 'Prioritize checking suspected power roles at night to learn their exact role cards. This gives you information to guide attacks late in the match or recognize wolf teammates when checked.'],
    'gg-hantiao': ['Precise false claim', 'Use knowledge of exact roles to make an informed false Seer or Gravedigger claim and disrupt the good team. Remember you cannot self-reveal, so ensure your speeches leave room to adapt.'],
    'gg-canju': ['Late-game attack takeover', 'Disguise yourself as an ordinary villager early on. When ordinary wolves are eliminated, take over the night attack and use accumulated role knowledge to eliminate remaining power roles.'],
    'gd-panzhen': ['Identify exile camps', 'Learn the true camp of each day’s exiled player at night. In the day, compare this with competing Seer claims and the table state. If no one was exiled, record that fact accurately.'],
    'gd-qitiao': ['Timely reveal', 'Reveal your role when an exile result can decisively verify a real Seer or resolve a critical conflict, reporting the exiled player’s camp to lead the good team.'],
    'gd-shenshui': ['Hidden Gravedigger', 'Quietly accumulate exile camp information early to avoid drawing a wolf attack, saving your reveal for a game-deciding round.'],
  });
  const BOARDS_EN = Object.freeze({
    adv12: ['12-player Wolf King & Guard', 'Public tournament composition; some rule details use project compatibility settings.'],
    guard12: ['12-player Guard', 'Standard wolves instead of a Wolf King. A project variant.'],
    std12: ['12-player Standard · Idiot', 'Public tournament composition; some rule details use project compatibility settings.'],
    quick10: ['10-player Quick Match', 'Project configuration; the complete official composition is not yet verified.'],
    wwknight12: ['12-player White Wolf King & Knight', 'Project configuration; the official composition is not yet verified.'],
    wwkguard12: ['12-player White Wolf King & Guard', 'Historical public composition verified; some rule details use compatibility settings.'],
    dreamer12: ['12-player Wolf King & Dreamer', 'Public tournament composition; some rule details use project compatibility settings.'],
    wolfbeautyknight12: ['12-player Wolf Beauty & Knight', 'Project configuration; official composition pending verification. The Witch cannot save herself.'],
    crowhidden12: ['12-player Crow & Hidden Wolf', 'Project configuration; the official composition is not yet verified.'],
    admirer12: ['12-player Admirer', 'Project configuration; the official composition is not yet verified.'],
    gargoyle12: ['12-player Gargoyle & Gravedigger', 'Standard tournament composition: 3 Werewolves, 1 Gargoyle, 4 Villagers, Seer, Witch, Hunter, Gravedigger.'],
    custom: ['Custom board', 'Choose the number of each role to create your own composition.'],
  });
  // Translations describe the current engine, not a claim that every option is official.
  // Nested lastWords fields use the stable metadata key, not their translated label.
  const RULES_EN = Object.freeze({
    sheriff: ['Sheriff election', 'After the first night, elect the Sheriff before announcing deaths. Disable for a match without a Sheriff.'],
    badgeSwallow: ['Cancel the election on wolf reveal', 'How wolf self-reveals affect the badge during the Sheriff election.', {
      off: 'Off · continue the election', single: 'Cancel after one self-reveal', double: 'Cancel after two self-reveals',
    }],
    sheriffVoteWeight: ['Sheriff vote weight', 'The weight of the Sheriff’s vote in exile voting.', { '1': '1 vote', '1.5': '1.5 votes', '2': '2 votes' }],
    witchSelfSave: ['Witch self-save', 'When the Witch may use the antidote to save herself.', {
      never: 'Never', firstNight: 'First night only', noFirstNight: 'Every night except the first', always: 'Every night',
    }],
    milkThrough: ['Guard + antidote interaction', 'When both protect the same wolf victim on the same night.', {
      die: 'Victim dies · treated as a wolf attack', cancel: 'Both effects cancel · victim survives', guardDies: 'Guard victim dies; other victims survive',
    }],
    guardNoRepeat: ['No consecutive Guard target', 'The Guard cannot protect the same player on two consecutive nights.'],
    allowEmptyKill: ['Wolves may skip the attack', 'The wolf team may choose not to attack at night.'],
    wolfChatRounds: ['Wolf discussion rounds', 'Each AI wolf speaks once per round. Human wolves may interject, add a round or end the discussion early.', {
      '0': 'No discussion · choose a victim', '1': '1 round', '2': '2 rounds', '3': '3 rounds', '4': '4 rounds',
    }],
    allowSelfExplode: ['Allow wolf self-reveal', 'On its daytime speaking turn, a wolf may reveal itself to end the day. The White Wolf King may also eliminate a player.'],
    explodeLastWords: ['Last words after self-reveal', 'Whether a wolf gets last words after revealing itself.', {
      firstDay: 'First day only', none: 'No last words',
    }],
    revealOnDeath: ['Reveal roles on death', 'Training mode reveals roles. Classic hidden-role play does not disclose roles on death.'],
    crowVoteBonus: ['Crow vote penalty', 'Extra exile votes against the cursed player. Does not affect the Sheriff election.', {
      '1': '1 vote · public NetEase rule', '0.5': '0.5 votes · legacy variant',
    }],
    crowNoRepeat: ['No consecutive Crow target', 'The Crow cannot curse the same player on two consecutive nights.'],
    hiddenWolfTakeover: ['Hidden Wolf takes over the attack', 'After all other wolves are eliminated, the Hidden Wolf gains a night attack. Seer checks still return good.'],
    noSheriffSpeechStart: ['Speaking order without a Sheriff', 'Where daytime speeches begin when there is no living Sheriff.', {
      afterDeath: 'Clockwise after the victim · random if none', random: 'Random starting seat',
    }],
    sheriffFinalSpeech: ['Sheriff speaks last', 'The Sheriff speaks last each day and recommends an exile target.'],
    'lw.night1': ['First-night victims’ last words', 'Only victims of the first night receive last words; later night victims do not.'],
    'lw.exiled': ['Exiled player’s last words', 'A player eliminated by exile voting receives last words.'],
    'lw.shotVictim': ['Shot victim’s last words', 'Whether a player eliminated by a shot receives last words. Default: off.'],
    nightOrder: ['Night action order', 'Roles not present in the board are skipped. The order can be adjusted in the desktop editor.'],
  });
  const PHASES_EN = Object.freeze({ setup: 'Preparation', night: 'Night', dawn: 'Dawn', sheriff: 'Sheriff election',
    speech: 'Daytime speeches', vote: 'Exile vote', pk: 'Runoff', over: 'Results' });
  const en = locale => String(locale || '').startsWith('en');
  function safeId(id) { return String(id || 'unknown').replace(/[^a-z0-9_.-]/gi, '').slice(0, 64) || 'unknown'; }
  function roleName(id, meta, locale) { return en(locale) ? ROLES_EN[id] || `Role ${safeId(id)}` : meta?.name || id; }
  function role(id, meta, locale) {
    if (!en(locale)) return meta || {};
    const copy = ROLE_COPY_EN[id];
    return { ...meta, name: roleName(id, meta, locale), short: copy?.[0] || 'Role summary not available.', description: copy?.[1] || 'Role description not available.' };
  }
  function strategy(meta, locale) {
    if (!en(locale)) return meta;
    const copy = STRATEGIES_EN[meta.id];
    return { ...meta, name: copy?.[0] || 'Untranslated strategy', text: copy?.[1] || 'This strategy has not been translated.' };
  }
  function board(id, meta, locale) {
    if (!en(locale)) return { name: meta?.name || (id === 'custom' ? '自定义' : id), desc: meta?.desc || (id === 'custom' ? '自由调配每种身份的数量，打造你自己的板子' : '') };
    const entry = BOARDS_EN[id];
    return { name: entry?.[0] || `Board ${safeId(id)}`, desc: entry?.[1] || 'Translation unavailable for this board. Check its composition below.' };
  }
  function rule(meta, locale) {
    if (!en(locale)) return meta;
    const entry = RULES_EN[meta.key];
    return { ...meta, label: entry?.[0] || `Rule ${safeId(meta.key)}`, desc: entry?.[1] || 'Translation unavailable for this rule.',
      options: meta.options?.map(o => ({ ...o, label: entry?.[2]?.[String(o.value)] || `Option ${safeId(o.value)}` })) };
  }
  function boardCaption(name) {
    return String(name || '').replace(/^\d+\s*(?:人|[- ]*player\b)\s*/i, '').replace(/^[\s·—\-]+/, '');
  }
  function composition(counts, roles, locale) {
    return Object.entries(counts || {}).filter(([, n]) => n > 0).map(([id, n]) => `${roleName(id, roles?.[id], locale)} × ${n}`).join(' · ');
  }
  function phase(id, labels, locale) { return en(locale) ? PHASES_EN[id] || `Phase ${safeId(id)}` : labels?.[id] || id; }
  function date(value, locale) {
    if (value === null || value === undefined || value === '') return '';
    const d = new Date(value);
    if (!Number.isFinite(d.getTime())) return '';
    return new Intl.DateTimeFormat(en(locale) ? 'en-US' : 'zh-CN', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
  }
  const api = { ROLES_EN, ROLE_COPY_EN, STRATEGIES_EN, BOARDS_EN, RULES_EN, PHASES_EN, roleName, role, strategy, board, boardCaption, rule, composition, phase, date };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.WWContentLocale = api;
})(typeof window !== 'undefined' ? window : globalThis);
