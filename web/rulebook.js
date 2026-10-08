/**
 * rulebook.js — 面向玩家的规则书内容模块（纯数据）
 *
 * 只有数据，没有 DOM 依赖：浏览器 <script> 直接加载后读 window.Rulebook.SECTIONS，
 * Node 里 require 可拿到同一份结构（便于单测校验章节与块结构）。
 *
 * 本项目玩家规则书：公开资料核验版，非网易官方出品；未核清细则单列。
 * 每个 block 只有五种形态：p / steps / ul / table / note。
 */
'use strict';
(function (root) {
  const SECTIONS = [
    {
      id: 'flow',
      title: '一局怎么走',
      blocks: [
        { t: 'note', text: '适用：2026-10-01 新局规则集。本项目非网易官方出品，只兼容已核验的部分公开规则。旧局与自定义局以「本局规则」为准：旧版可保留死亡翻牌、乌鸦半票与隐狼不接刀；未核清交互不会宣称完全官方兼容。' },
        { t: 'p', text: '一局由「夜晚 → 天亮 → 白天发言 → 放逐投票 → 夜晚」循环组成，直到一方达成胜利条件。' },
        {
          t: 'steps',
          items: [
            '① 发牌：身份随机分发。狼人当夜就知道队友是谁（隐狼例外：他认识狼队，狼队不认识他）。',
            '② 首夜：各角色按固定顺序睁眼行动（见「夜晚行动顺序」）。',
            '③ 警长竞选：首夜之后、死讯公布之前进行，可关掉。',
            '④ 天亮：公布这一夜谁出局；默认暗牌不公开死因和身份。平安夜就是无人出局。',
            '⑤ 白天发言：存活玩家依次发言，轮到自己时可以自爆。',
            '⑥ 放逐投票：存活玩家各投一票，最高票者被放逐；并列最高则上 PK 台重投。',
            '⑦ 结算：处理遗言、警徽移交、出局技能，然后判定胜负；未分胜负进入下一夜。',
            '⑧ 回到夜晚再来一轮，直到分出胜负（打到第 40 天仍未分出胜负，判平局）。',
          ],
        },
        {
          t: 'ul',
          items: [
            '夜晚：狼队决定袭击谁，其他角色各自动用技能；当夜过程不公开，结果天亮统一公布。',
            '白天：先公布死讯与遗言，再依次发言，最后投票放逐一名玩家。',
            '发言顺序：有警长时由警长选顺时针或逆时针，警长默认最后发言（压轴归票）；无警长时顺时针从起点开始。',
            '投票：存活玩家各投一票，可以弃票，警长一票算 1.5 票（默认）。最高票唯一就放逐，并列最高就 PK，全员弃票则当天无人出局。',
            'PK：平票者按当天发言顺序的逆序依次发言，然后由没上 PK 台的其他存活玩家重投，只能投平票者。再平票或全员弃票则当天无人出局。',
            '投票保密：每张票只有投票者本人和上帝视角可见，收齐后统一公开亮票与票型。',
          ],
        },
        {
          t: 'note',
          text: '警长竞选的时机很特别：它在首夜之后、死讯公布之前，所以首夜出局的人会照常参加竞选、照常投票——他此时还不知道自己已经出局。',
        },
      ],
    },

    {
      id: 'win',
      title: '胜负条件',
      blocks: [
        { t: 'p', text: '每次死亡结算之后立刻判定，顺序固定：先看狼人是否全灭，再看神职是否全灭，最后看平民是否全灭。' },
        {
          t: 'ul',
          items: [
            '好人获胜：狼人阵营全部出局。这条最优先——同一次结算里狼人和好人一起死光，算好人赢。',
            '狼人获胜（屠神）：场上所有神职出局。',
            '狼人获胜（屠民）：场上所有平民出局。',
            '「神职出局」指被算作神职的人全部出局：预言家、女巫、猎人、守卫、白痴、骑士、摄梦人、乌鸦，以及绑定到神职的暗恋者。',
            '「平民出局」指被算作平民的人全部出局：平民，以及绑定到平民的暗恋者。',
            '狼人阵营：狼人、狼王、白狼王、狼美人、隐狼，以及绑定到狼人的暗恋者（她查验永远是好人，但胜负算狼方）。',
            '判定在每次死亡结算后立即执行，包括夜里死亡还没公布的时候：例如夜里毒死最后一狼，对局会在天亮之前就结束。',
            '天数保险：打到第 40 天仍未分出胜负，判平局。',
            '对局被手动终止、且没有任何一方达成条件时，记为无胜负，不算任何一方赢。',
          ],
        },
        {
          t: 'note',
          text: '别把「狼全灭」和「屠边」搞反：好人只要杀光狼就赢；狼人则必须把神职清空或把平民清空，仅人数占优还不够。',
        },
      ],
    },

    {
      id: 'roles',
      title: '角色图鉴',
      blocks: [
        { t: 'p', text: '共 17 种身份。实际出现哪些、各几个，由开局前选的板子决定（狼人与平民通常有多名）。' },
        {
          t: 'table',
          head: ['角色', '阵营', '能力', '限制'],
          rows: [
            [
              '平民',
              '好人（平民）',
              '没有技能，靠发言、站边和投票帮好人赢。',
              '夜里没有行动；被算作平民，平民全灭狼人就屠民成功。',
            ],
            [
              '狼人',
              '狼人',
              '每晚与狼队共同袭击一名玩家；白天轮到自己发言时可以自爆，立即天黑。',
              '自爆不带人；只能袭击非狼阵营的存活玩家；能否空刀看设置（默认允许）。',
            ],
            [
              '狼王',
              '狼人',
              '出局时可以开枪带走一名存活玩家。',
              '能开枪：被狼人袭击、被放逐、被枪带走（含被白狼王自爆带走）；不能：毒杀、连摄致死、摄梦连带、殉情、自爆、决斗致死。',
            ],
            [
              '白狼王',
              '狼人',
              '白天自爆时必须带走一名存活玩家。',
              '只有自爆能带人：被放逐、被毒、被枪、被决斗致死都不发动技能；被带走者默认无遗言，但其若是猎人/狼王可以开枪。',
            ],
            [
              '预言家',
              '好人（神职）',
              '每晚查验一名存活玩家的阵营（好人 / 狼人）。',
              '不能查自己；隐狼与暗恋者的查验结果永远是「好人」；结果只有自己知道。',
            ],
            [
              '女巫',
              '好人（神职）',
              '每晚看到狼人袭击了谁；有一瓶解药（救当晚被袭击者）和一瓶毒药（毒任意存活玩家）。',
              '两瓶各只能用一次、每晚最多用一瓶；解药只能在当晚确实有人被袭击时用；能否自救看设置（默认全程不可）；目标是被摄梦的梦游者时药会落空但仍算用完。',
            ],
            [
              '猎人',
              '好人（神职）',
              '出局时可以开枪带走一名存活玩家。',
              '能开枪：被狼人袭击（含同守同救奶穿）、被放逐、被枪带走（含被白狼王自爆带走）；不能：毒杀、连摄致死、摄梦连带、殉情、自爆、决斗致死。',
            ],
            [
              '守卫',
              '好人（神职）',
              '每晚守护一人（可以守自己，也可以空守），被守护者当晚免于狼人袭击。',
              '默认不能连续两晚守同一个人；对毒药无效；守护与解药同夜作用在同一名被袭者身上时，按「同守同救」设置结算（默认奶穿死亡）。',
            ],
            [
              '白痴',
              '好人（神职）',
              '被放逐时翻牌免死，身份当场公开。',
              '只挡一次：之后再被放逐就正常出局，而且永久失去投票权（仍可发言、仍可被投）；夜里被刀、被毒、被枪、被连摄照常死亡。',
            ],
            [
              '骑士',
              '好人（神职）',
              '白天翻牌决斗一名玩家：对方是狼人则立即出局并直接天黑；是好人则骑士以死谢罪。',
              '只能在白天发言阶段用，警长竞选期间不能用；不能决斗自己；按牌面判定——决斗隐狼算成功，决斗暗恋者（哪怕她绑了狼）算失败。',
            ],
            [
              '摄梦人',
              '好人（神职）',
              '每晚必须摄梦一名其他玩家：他当夜免疫狼人袭击与毒药；连续两晚摄梦同一人则其死亡；摄梦人当夜死亡则梦游者连带出局。',
              '不能自摄、不能空过；连摄致死与连带出局都救不活也守不住；因此死掉的猎人/狼王不能开枪，也没有遗言。',
            ],
            [
              '狼美人',
              '狼人',
              '参与狼队刀人；每晚魅惑一名非狼玩家：她因毒杀、放逐、枪杀、摄梦系死亡时，被魅惑者殉情出局。',
              '不能魅惑自己或狼阵营成员；死于骑士决斗则魅惑直接作废；殉情者无遗言、不能发动技能；不能自爆；新魅惑覆盖旧魅惑。',
            ],
            [
              '乌鸦',
              '好人（神职）',
              '每晚诅咒一名其他玩家：他次日的放逐投票额外多 1 票，不可连续两晚同目标。',
              '不能自咒；只影响次日放逐投票，警长竞选投票不算；新诅咒覆盖旧诅咒。PK 重投沿用项目约定，官方作用范围尚待补证。',
            ],
            [
              '隐狼',
              '狼人',
              '知道全部狼队友，与狼队共享胜负；被查验永远是「好人」。',
              '其他狼人尚在时不参与狼聊、不投刀口，也看不到刀口；其他狼人全出局后接刀。狼队不知道他，查验恒为好人，不能自爆。',
            ],
            [
              '暗恋者',
              '好人（首夜绑定后随对象：神 / 民 / 狼）',
              '首夜最先行动，暗选一名玩家作暗恋对象（对方不知道）；胜负阵营与其终身绑定。',
              '没有其他技能；绑定对象死亡也不解绑；被查验永远是「好人」。',
            ],
            [
              '石像鬼',
              '狼人',
              '每晚查验一名存活玩家的具体身份牌；不能自爆；普通狼人死光后独自带刀。',
              '开局与狼队互不相认，不能自爆；被预言家查验为狼人；普通狼人全部出局后获得夜刀，每晚独自袭击一人。',
            ],
            [
              '守墓人',
              '好人（神职）',
              '每晚（第二夜起）得知前一天白天被投票放逐者的真实阵营（好人 / 狼人）。',
              '首夜不睁眼；仅获知白天被投票放逐者的阵营，夜死/毒杀/开枪等不报；若前一日无人被放逐则获知无放逐。',
            ],
          ],
        },
      ],
    },

    {
      id: 'night',
      title: '夜晚行动顺序',
      blocks: [
        { t: 'p', text: '夜里按固定顺序逐个睁眼；顺序可以在开局前调整。默认顺序：' },
        {
          t: 'steps',
          items: [
            '① 暗恋者心动（仅首夜）：暗选一名其他玩家绑定。',
            '② 守卫行动：选一人守护，可自守，也可空守。',
            '③ 摄梦人行动：必须选一名其他玩家摄梦。',
            '④ 狼人行动：狼队先讨论，再投票决定刀口。',
            '⑤ 狼美人行动：魅惑一名非狼玩家。',
            '⑥ 预言家查验：验一名玩家的阵营。',
            '⑦ 女巫用药：看刀口，决定救、毒或不用。',
            '⑧ 乌鸦诅咒：诅咒一人，其次日放逐投票多 1 票；不可连续同目标。',
          ],
        },
        {
          t: 'ul',
          items: [
            '板子里没有这个角色，整个步骤不会出现、也不会播报；角色还在板子里但已经出局，步骤照常播报（防止有人靠夜晚时长推断谁死了）。',
            '暗恋者只在第一夜行动，之后不再有她的步骤。',
            '狼队讨论默认 2 轮：按座位顺序，每人给一个建议刀口和理由。人类狼随时可以插话、加一轮、或提前结束讨论。',
            '讨论之后每只狼各投一刀，票多者当选，并列时随机；默认允许空刀，全员弃刀就没人被袭击。',
            '隐狼在其他狼人尚在时不参与讨论、不投刀口、不知刀口；新局在其他狼人全出局后接刀，旧局按本局规则执行。',
            '刀口只有狼队和上帝视角能看到；女巫每晚都会看到刀口，即使两瓶药都已经用完。',
          ],
        },
        {
          t: 'note',
          text: '当夜的一切技能结果都不公开。天亮只公布谁出局、以及死因（选了暗牌局则连死因都不公布）；被守护、被救、被摄梦这些过程，只能靠推理还原。',
        },
      ],
    },

    {
      id: 'day',
      title: '白天流程',
      blocks: [
        { t: 'p', text: '白天固定四件事：警长竞选（首夜之后进行）、公布死讯、按顺序发言、放逐投票。' },

        { t: 'p', text: '警长竞选（首夜之后、死讯公布之前）' },
        {
          t: 'steps',
          items: [
            '① 上警报名：所有存活玩家依次公开表态上警或不上警。',
            '② 警上演讲：上警者按座位顺序发言，发言结束前可以退水（退出竞选）；PK 发言时不能退水。',
            '③ 只剩一人上警：直接当选，不投票。',
            '④ 警下投票：只有从未上警的存活玩家能投票，可以弃票；投票秘密进行，收齐后公开亮票。',
            '⑤ 平票：平票者按首轮演讲的逆序 PK 发言，然后警下重投，只能投平票者。',
            '⑥ 再平票或全员弃票：本局没有警长，之后也不会再选。',
          ],
        },
        {
          t: 'ul',
          items: [
            '没人上警 → 本局没有警长，之后也不会再选。',
            '投票资格：只要报过名上警，就失去竞选投票权——退水的人、竞选期间自爆出局的人一样没有票。',
            '竞选期间狼人可以自爆：默认「双爆吞警徽」——第一次自爆打断竞选、当天直接天黑、次日重新竞选；第二次自爆则警徽被吞掉，本局不再有警长。设置可改成单爆一次就没警长，或改成不自爆吞警徽（但被打断的竞选仍然要次日重来）。',
            '首夜出局的人会照常参加竞选（死讯在竞选之后才公布）。',
          ],
        },

        { t: 'p', text: '警长权利' },
        {
          t: 'ul',
          items: [
            '放逐投票里一票算 1.5 票（默认，可调成 1 票或 2 票）。',
            '每天由警长决定发言方向：顺时针或逆时针。',
            '默认警长最后发言并归票（可关掉）。',
            '警长出局时（含夜里死亡）把警徽移交给任意一名存活玩家，或者直接撕毁——撕毁后本局没有警长。',
          ],
        },

        { t: 'p', text: '发言' },
        {
          t: 'ul',
          items: [
            '存活玩家依次发言，轮到的说、出局者跳过；轮到自己发言时可以选择自爆。',
            '平安夜：有警长时从警长的下家开始；无警长时随机挑一位存活玩家开始。',
            '夜里有人出局：顺时针从编号最小的存活玩家开始，逆时针从编号最大的存活玩家开始——出局者已经离场，起点不会落在他身上。',
          ],
        },

        { t: 'p', text: '放逐投票与平票 PK' },
        {
          t: 'ul',
          items: [
            '存活玩家各投一票（失去投票权的白痴除外），可以弃票；每张票只对本人和上帝视角可见，收齐后公开亮票与票型。',
            '警长 1.5 票（默认）；被乌鸦诅咒的人额外多 1 票（旧版变体为半票）。',
            '最高票唯一 → 该玩家被放逐；多人并列最高 → 进入 PK；全员弃票 → 当天无人出局。',
            'PK 流程：平票者按当天发言顺序的逆序依次发言（可以自爆），然后由没上 PK 台的其他存活玩家重投，只能投平票者；再平票或全员弃票则当天无人出局。',
          ],
        },

        { t: 'p', text: '放逐结算' },
        {
          t: 'ul',
          items: [
            '被放逐的是白痴：翻牌免死，只挡这一次，之后永久失去投票权。',
            '其他被放逐者出局，默认有遗言。',
            '出局者若是警长，先移交警徽。',
            '随后猎人/狼王可以开枪，枪下死者默认没有遗言；枪下若还是猎人/狼王，可以继续开枪。',
          ],
        },

        { t: 'p', text: '遗言（默认设置）' },
        {
          t: 'table',
          head: ['出局方式', '有没有遗言'],
          rows: [
            ['首夜被狼刀或被毒杀', '有'],
            ['第 2 夜起的夜间出局（含被刀、被毒、被连摄、被连带、殉情）', '无'],
            ['被放逐', '有'],
            ['被开枪带走（含被白狼王自爆带走）', '无'],
            ['自爆的狼', '仅首日有'],
            ['骑士决斗致死（决斗获胜的狼、决斗失败的骑士）', '无'],
          ],
        },
        { t: 'note', text: '以上遗言都可以在开局前逐项改。被枪带走的人默认没有遗言，白狼王带走的人也一样。' },
      ],
    },

    {
      id: 'skills',
      title: '技能与时机',
      blocks: [
        { t: 'p', text: '自爆' },
        {
          t: 'ul',
          items: [
            '能自爆的只有狼人、狼王、白狼王。狼美人与隐狼不能自爆。',
            '时机：白天轮到自己发言时（含警上演讲与 PK 发言）。人类狼在发言/投票阶段随时可以按自爆键，当前发言结束后立即生效。',
            '自爆后当天剩下的发言和投票全部作废，直接进入黑夜。',
            '警长竞选期间自爆按吞警徽流程处理（见「白天流程」）。',
            '白狼王自爆必须带走一名当场存活的玩家；其他狼自爆不带人。',
            '自爆的狼当场公开身份；默认仅首日自爆才有遗言。',
          ],
        },

        { t: 'p', text: '骑士决斗' },
        {
          t: 'ul',
          items: [
            '只能在白天、除警长竞选阶段以外的时间发起：也就是发言阶段。人类骑士在发言/投票阶段可以按决斗键，在最近的发言间隙生效。',
            '发起决斗即翻牌公开骑士身份；目标必须是存活的其他玩家，不能是自己。',
            '决斗对象是狼人牌 → 他立即出局，当天直接天黑：不再发言、不再投票，直接进入夜晚。',
            '决斗对象是好人牌 → 骑士出局，白天继续（继续发言、照常进入放逐投票）；若是在放逐投票过程中发起的，当天投票作废、直接天黑。',
            '按牌面阵营判定：隐狼算狼人（决斗成功），暗恋者算好人（决斗失败，哪怕她绑了狼人）。',
            '被决斗致死的人没有遗言，也不能发动出局技能：狼王不能开枪，狼美人的魅惑直接作废。',
          ],
        },

        { t: 'p', text: '猎人 / 狼王开枪' },
        {
          t: 'table',
          head: ['出局原因', '能不能开枪'],
          rows: [
            ['被狼人袭击（含同守同救奶穿）', '能'],
            ['被放逐', '能'],
            ['被开枪带走（含被白狼王自爆带走）', '能'],
            ['被女巫毒杀', '不能'],
            ['连续两晚被摄梦致死', '不能'],
            ['摄梦人出局连带', '不能'],
            ['狼美人殉情', '不能'],
            ['骑士决斗致死', '不能'],
            ['自己自爆', '不能'],
          ],
        },
        {
          t: 'ul',
          items: [
            '可以放弃开枪，也可以打任意一名存活玩家。',
            '枪下若还是猎人/狼王，他可以继续开枪，可以连锁。',
          ],
        },

        { t: 'p', text: '女巫用药' },
        {
          t: 'ul',
          items: [
            '解药和毒药各只有一次，每晚最多用一瓶。',
            '解药只能救「当晚被狼人袭击的那名玩家」；今晚没人被袭击时解药不能用。',
            '毒药可以毒场上任意一名存活玩家。',
            '能不能用解药救自己看设置：默认全程不可自救，另有「仅首夜可」「仅首夜不可」「全程可」三档。',
            '药落空也照样消耗：目标是当夜的梦游者（被摄梦免疫）时，解药和毒药都白用。',
          ],
        },

        { t: 'p', text: '守卫与同守同救' },
        {
          t: 'ul',
          items: [
            '每晚守护一人，可以守自己，也可以空守；被守护者当晚免于狼人袭击。',
            '守护对毒药无效——被守的人照样会被毒死。',
            '默认不能连续两晚守同一个人（被守过的人次夜不会出现在候选里，除非关掉这条限制）。',
          ],
        },
        {
          t: 'table',
          head: ['同守同救的设置', '结果'],
          rows: [
            ['奶穿死亡（默认）', '被守又被救的人当晚死亡；死因算作被狼人袭击，所以他是猎人/狼王可以开枪。'],
            ['技能互相无效', '守护和解药互相抵消，目标存活。'],
            ['守卫死', '只有「守卫自守、当晚被刀又被救」这一种情况守卫死亡，其他情况目标存活。'],
          ],
        },

        { t: 'p', text: '摄梦人' },
        {
          t: 'ul',
          items: [
            '每晚必须摄梦一名其他玩家：不能空过，也不能自摄。',
            '梦游者当夜免疫狼人袭击与毒药（女巫的药照常消耗）。',
            '连续两晚摄梦同一个人 → 他当场死亡；女巫救不活，守卫也守不住。',
            '摄梦人当夜死亡 → 当晚的梦游者连带出局，同样救不活、守不住。',
            '被连摄致死或被连带出局的人没有遗言，猎人/狼王也不能开枪。',
          ],
        },

        { t: 'p', text: '乌鸦' },
        {
          t: 'ul',
          items: [
            '每晚诅咒一名其他玩家，不能是自己；新局不可连续两晚同目标。',
            '只在次日的放逐投票里生效：新局额外多 1 票，旧版变体为半票。PK 重投沿用项目既有加成约定，其官方作用范围尚待补证。',
            '警长竞选投票不受诅咒影响。',
            '每晚重新诅咒会覆盖上一次的诅咒。',
            '全员弃票时是否仍按附加票放逐，是项目当前约定；本轮尚未核清官方处理，不能据此当作官方裁判标准。',
          ],
        },

        { t: 'p', text: '白痴' },
        {
          t: 'ul',
          items: [
            '被放逐时翻牌免死，只挡一次，身份当场公开。',
            '免疫之后永久失去投票权，但可以继续发言，也仍然可能被别人投。',
            '第二次被放逐就正常出局；夜里被刀、被毒、被枪、被连摄、殉情、被决斗都正常死亡，技能不会触发。',
          ],
        },
      ],
    },

    {
      id: 'mistakes',
      title: '常见误判',
      blocks: [
        { t: 'p', text: '下面这些是最容易记反的点，一条都别记错。' },
        {
          t: 'ul',
          items: [
            '被毒死的猎人、狼王不能开枪；被连摄致死、被摄梦连带、殉情、被决斗致死的也不能。',
            '白狼王只有自爆时能带人：被放逐、被毒、被枪、被决斗都不能发动技能。反过来，被他自爆带走的人算「被枪带走」，若是猎人/狼王反而可以开枪。',
            '隐狼查验恒为好人；其他狼人全部出局后新局隐狼接刀。他仍属于狼人阵营，不把他带走就不满足清狼胜利。旧局可保留不接刀规则。',
            '暗恋者被查验永远是好人，可她的胜负阵营跟着暗恋对象走：绑到狼人随狼人获胜，绑到神职就算神职（屠神时要算上她）。绑定不因对象死亡失效。',
            '「同守同救」默认是奶穿死亡，而且死因算作被狼人袭击，所以死者是猎人/狼王可以开枪。',
            '骑士决斗按牌面阵营判定：决斗隐狼算成功（直接天黑），决斗暗恋者算失败（骑士以死谢罪），跟她绑了谁无关。',
            '女巫的解药只能救当晚被袭击的人，今晚没人被刀就用不了解药；两瓶药各只有一次，每晚最多一瓶。',
            '守卫守不住毒药，默认也不能连续两晚守同一个人；守护和解药同时用在一个人身上，反而可能把他害死。',
            '白痴只能挡一次放逐，之后永久失去投票权；他夜里被杀、被毒都正常死亡，技能不会触发。',
            '报过名上警的人（含退水者、竞选期间自爆出局者）都失去警长竞选的投票权，只有全程没上警的存活玩家能投。',
            '首夜出局的人仍会参加警长竞选（死讯在竞选之后公布）；首夜死者有遗言，第 2 夜起的夜间死者没有遗言，被枪带走者默认也没有。',
            '乌鸦新局附加 1 票且禁止连续同目标；PK 与全员弃票的细则暂按项目约定，不冒称官方已核清。',
          ],
        },
      ],
    },

    {
      id: 'settings',
      title: '怎么调规则',
      blocks: [
        { t: 'p', text: '以下规则都能在开局前修改；括号里是默认值。' },
        {
          t: 'ul',
          items: [
            '警长竞选（开）：关掉则本局没有警长，没有警徽移交和 1.5 票，发言顺序改走无警长规则。',
            '吞警徽模式（双爆）：控制竞选期间狼人自爆的后果——双爆是第一次自爆当天直接天黑、次日重来，第二次自爆本局永久没有警长；单爆是一次自爆就没警长；关掉则不吞警徽，但被打断的竞选仍要次日重来。',
            '警长票权（1.5 票）：改警长在放逐投票里一票算几票，可选 1 票、1.5 票、2 票。',
            '女巫自救（全程不可）：只影响女巫能不能用解药救自己，可选仅首夜可、仅首夜不可、全程可。',
            '同守同救（奶穿死亡）：改「守护和解药同夜作用于同一名被袭者」的结果，可选互相无效、或只有守卫自守时才死。',
            '守卫禁止连守（禁止）：关掉后守卫可以连续两晚、甚至一直守同一个人。',
            '狼人允许空刀（允许）：关掉后狼队每晚必须在非狼玩家里选一个目标，不能弃刀。',
            '狼队夜间讨论轮数（2 轮）：改每晚狼队讨论几轮，0 轮就是不讨论直接投刀；人类狼始终可以随时插话、加一轮或提前结束。',
            '狼人允许自爆（允许）：关掉后白天没人能自爆，白狼王也不能带人。',
            '自爆遗言（仅首日有）：改自爆的狼有没有遗言，可选「无」。',
            '遗言开关（首夜有 / 放逐有 / 被枪带走无）：分别控制这三类死亡有没有遗言。',
            '死亡翻牌（默认关闭）：暗牌不公开普通死者身份及死因；自爆、开枪、骑士决斗、白痴免疫仍公开。开启时为训练明牌或自定义规则。',
            '乌鸦附加票（1 票）与禁止连续同目标（开）；隐狼接刀（开）。旧存档保留原有半票、连咒与不接刀行为。',
            '无警长时发言起点（固定起点）：默认有人出局的日子顺时针从编号最小的存活玩家开始、平安夜随机；改成「随机」则每天都随机挑一位存活玩家开始。',
            '警长压轴（开）：关掉后警长不再保证最后发言，按正常顺序轮到就说。',
            '夜晚行动顺序（暗恋者→守卫→摄梦人→狼人→狼美人→预言家→女巫→乌鸦）：可以调整各步骤先后；板子里没有的角色照样跳过。',
          ],
        },
      ],
    },
  ];

  // Same stable chapter/block structure as SECTIONS. These describe this implementation,
  // not an official English rulebook or unverified official interaction rules.
  const p = text => ({ t: 'p', text });
  const note = text => ({ t: 'note', text });
  const ul = (...items) => ({ t: 'ul', items });
  const steps = (...items) => ({ t: 'steps', items });
  const table = (head, rows) => ({ t: 'table', head, rows });
  const SECTIONS_EN = [
    { id: 'flow', title: 'How a match works', blocks: [
      note('Applies to the new-match ruleset dated 2026-10-01. This is an independent project, not a NetEase product. It implements only a verified subset of public rules. Older and custom matches use their effective match settings, which may retain death reveals, half-vote Crow curses or a Hidden Wolf without an attack. Unverified interactions are not claimed to be fully official-compatible.'),
      p('Repeat Night → Dawn → Daytime speeches → Exile vote → Night until a team meets its win condition.'),
      steps('1. Deal random role cards. Wolves learn their teammates at night, except that the Hidden Wolf knows the other wolves but they do not know the Hidden Wolf.',
        '2. First night: present roles act in the configured night order.',
        '3. Sheriff election: held after the first night but before deaths are announced; it can be disabled.',
        '4. Dawn: announce the eliminated players. Hidden-role play does not disclose their roles or death causes. A peaceful night means nobody was eliminated.',
        '5. Daytime speeches: living players speak in order. An eligible wolf may self-reveal on its speaking turn.',
        '6. Exile vote: eligible living players vote. A unique highest total eliminates that player; a highest-total tie leads to a runoff.',
        '7. Resolve last words, badge transfer and death abilities, then check the win conditions. If neither team wins, proceed to night.',
        '8. Continue until a team wins. This project declares a draw if no team has won by Day 40.'),
      ul('Night: wolves choose an attack and other roles use their abilities privately. Deaths are announced together at dawn.',
        'Day: announce deaths and last words, conduct speeches, then vote to exile a player.',
        'Speaking order: the Sheriff chooses clockwise or counterclockwise and speaks last by default. Without a Sheriff, speeches proceed clockwise from the starting seat.',
        'Voting: eligible living players may vote or abstain. The Sheriff has 1.5 votes by default. A unique highest total causes exile; a tie causes a runoff. Normally, all abstentions cause no exile; the Crow exception uses project conventions described below.',
        'Runoff: tied players speak in reverse order of the day’s speeches. Other eligible living players vote again, only for those tied players. Another tie or all abstentions normally means no exile that day; the Crow exception is not an official ruling.',
        'Votes are private to the voter and god view until all votes have been collected, then the votes and totals are revealed.'),
      note('The first Sheriff election precedes the first death announcement. First-night victims still participate and vote when eligible: their deaths have not yet been announced.'),
    ] },
    { id: 'win', title: 'Winning and draws', blocks: [
      p('After each death resolution, check in this fixed order: all wolves eliminated, all good power roles eliminated, then all villagers eliminated.'),
      ul('Good wins when all wolf-team players are eliminated. This check has priority: if both teams are wiped out in the same resolution, good wins.',
        'Wolves win by eliminating every player counted as a good power role.',
        'Wolves also win by eliminating every player counted as a villager.',
        'The power-role category includes Seer, Witch, Hunter, Guard, Idiot, Knight, Dreamer, Crow and an Admirer bonded to a power role.',
        'The villager category includes Villagers and an Admirer bonded to a villager.',
        'The wolf category includes Werewolf, Wolf King, White Wolf King, Wolf Beauty, Hidden Wolf and an Admirer bonded to a wolf. The Admirer still registers as good to checks.',
        'Checks happen immediately after a death resolution, including at night before the announcement. Poisoning the last wolf can end the match before dawn.',
        'If neither team has won by Day 40, the project declares a draw.',
        'Manually ending a match before either win condition is met produces no winner, not a win for either team.'),
      note('Good must eliminate all wolves. Wolves must clear either the entire power-role category or the entire villager category. Having a numerical majority alone is not enough.'),
    ] },
    { id: 'roles', title: 'Role reference', blocks: [
      p('There are 17 implemented roles. Your selected board determines which roles appear and how many of each are dealt; wolves and villagers often have several copies. English names are project translations, not official NetEase English names.'),
      table(['Role', 'Team', 'Ability', 'Restrictions'], [
        ['Villager', 'Good · villager', 'Reason, speak and vote to help good win; no active ability.', 'No night action. Counts toward the villager elimination win condition.'],
        ['Werewolf', 'Wolf', 'Join the team night attack. A self-reveal on an eligible daytime speaking turn ends the day.', 'An ordinary self-reveal takes no other player. Attack targets must be living non-wolf players. Skipping the attack is allowed by default.'],
        ['Wolf King', 'Wolf', 'May shoot a living player after an eligible elimination.', 'A wolf attack, exile or shot permits shooting, including a White Wolf King’s self-reveal victim. Poison, consecutive dreams, dream bonds, charm bonds, ordinary self-reveal and duels do not.'],
        ['White Wolf King', 'Wolf', 'Must eliminate another living player when self-revealing during the day.', 'Only self-reveal activates this ability, not exile, poison, shots or duels. Its victim has no last words by default, but a Hunter or Wolf King victim may shoot.'],
        ['Seer', 'Good · power role', 'Privately check whether another living player registers as good or wolf each night.', 'Cannot check yourself. Hidden Wolf and Admirer always register as good. Only you see your result.'],
        ['Witch', 'Good · power role', 'See the wolf victim each night. One antidote saves that night’s victim; one poison targets a living player.', 'Each potion is single-use, at most one per night. No attack means no antidote target. Self-save is disabled by default. Potions used on the dreamwalker are consumed even when they have no effect.'],
        ['Hunter', 'Good · power role', 'May shoot a living player after an eligible elimination.', 'Wolf attack, lethal Guard + antidote interaction, exile or a shot permits shooting, including a White Wolf King’s victim. Poison, dreams, dream or charm bonds, self-reveal and duels do not.'],
        ['Guard', 'Good · power role', 'Protect one player from the wolf attack, including yourself, or skip protection.', 'No consecutive target by default. Does not stop poison. Protecting and saving the same wolf victim follows the effective setting; default: that victim dies.'],
        ['Idiot', 'Good · power role', 'Reveal your role to survive the first exile.', 'Works only once, then permanently removes your voting rights. You may still speak and be voted for. Attacks, poison, shots and consecutive dreams still eliminate you normally.'],
        ['Knight', 'Good · power role', 'Reveal to duel: a wolf target dies and night starts; a good target makes the Knight die instead.', 'Daytime speeches only, outside the Sheriff election. Cannot duel yourself. Uses the role card: Hidden Wolf is wolf, Admirer is good even with a wolf bond.'],
        ['Dreamer', 'Good · power role', 'Choose another player nightly. They resist attack and poison. Consecutive dreams kill them; your night death also kills that night’s dreamwalker.', 'Cannot skip or choose yourself. Neither antidote nor protection prevents dream deaths. Those victims have no last words or final shots.'],
        ['Wolf Beauty', 'Wolf', 'Join the wolf attack and charm a non-wolf player nightly. Poison, exile, shots or dream-related death can take the charmed player with you.', 'Cannot charm yourself or a wolf-team player. A duel cancels the charm. A charm-bond victim has no last words or death ability. No self-reveal. A new charm replaces the old one.'],
        ['Crow', 'Good · power role', 'Curse another player to add one exile vote against them the next day; no consecutive target in new matches.', 'Cannot curse yourself. Sheriff election votes are unaffected; a new curse replaces the previous one. Runoff scope follows a project convention pending official evidence. Older matches retain their effective bonus and repeat settings.'],
        ['Hidden Wolf', 'Wolf', 'Know the wolves and win with them. Always register as good to checks.', 'While other wolves remain: no wolf discussion, attack vote or victim information. New matches grant an attack after all other wolves are eliminated; legacy matches follow their settings. Other wolves do not know you. No self-reveal.'],
        ['Admirer', 'Initially good; bond determines win category', 'Act first on the first night and secretly choose a bond. Follow that player’s power-role, villager or wolf win category.', 'No other active ability. The bond persists after the chosen player dies. That player is not told. Always register as good to checks.'],
        ['Gargoyle', 'Wolf', 'Check one living player’s exact role card each night. Cannot self-reveal. Takes over the night attack when ordinary wolves are eliminated.', 'Does not recognize wolf teammates at start; registers as wolf to Seer checks; cannot self-reveal. When all ordinary wolves are eliminated, attacks alone at night.'],
        ['Gravedigger', 'Good · power role', 'From Night 2 onwards, privately learn whether the previous day’s exiled player was good or wolf.', 'Does not act on Night 1. Only learns about daytime exile votes, not night attacks, poison or shots. Learns that no player was exiled if there was no exile.'],
      ]),
    ] },
    { id: 'night', title: 'Night actions', blocks: [
      p('Roles act in the configured order, which can be changed before starting. The default order is:'),
      steps('1. Admirer: secretly choose another player, first night only.',
        '2. Guard: protect a player, yourself or nobody.', '3. Dreamer: you must choose another player.',
        '4. Wolves: discuss and then vote on the attack.', '5. Wolf Beauty: charm a non-wolf player.',
        '6. Seer: check a player’s registration.', '7. Witch: view the victim; save, poison or pass.',
        '8. Crow: curse another player for one extra exile vote the next day; no consecutive target by default.'),
      ul('A role absent from the board has no step or announcement. A present role’s step is still announced after its player dies, so timing does not reveal which role died.',
        'The Admirer acts only on the first night.',
        'Wolf discussion defaults to two rounds. Each wolf gives an attack suggestion and reason in seat order. Human wolves can interject, add a round or finish early.',
        'Each eligible wolf then votes for a victim. The highest total wins; a tie is resolved randomly. Skipping is allowed by default; if all abstain, nobody is attacked.',
        'The Hidden Wolf does not join discussion, vote or see the victim while other wolves remain. New matches allow takeover after they are all eliminated; older matches use their effective rules.',
        'Only the wolf team and god view see the attack choice. The Witch learns the victim every night, even after both potions are used.'),
      note('Night ability results are not public. Dawn announces who died; hidden-role play withholds death causes and roles. Protection, rescue and dreams must be inferred from authorized information, not revealed by the UI.'),
    ] },
    { id: 'day', title: 'Daytime flow', blocks: [
      p('The day consists of the first Sheriff election where applicable, death announcements, ordered speeches and an exile vote.'),
      p('Sheriff election · after the first night, before death announcements'),
      steps('1. Sign-up: players publicly state whether they will run.',
        '2. Candidate speeches: candidates speak in seat order and may withdraw before finishing. Withdrawal is not allowed during runoff speeches.',
        '3. One remaining candidate wins immediately, without a vote.',
        '4. Only eligible players who never signed up may vote; abstention is allowed. Votes remain private until all are collected.',
        '5. Tied candidates speak in reverse order of their first speeches. Eligible non-candidates vote again, only for the tied candidates.',
        '6. Another tie or all abstentions leaves the match without a Sheriff; there is no later replacement election.'),
      ul('If nobody runs, the match has no Sheriff and does not hold a later election.',
        'Signing up removes election voting rights even if the candidate later withdraws or self-reveals during the election.',
        'Default badge cancellation requires two wolf self-reveals during elections. The first interrupts the election and ends the day; the election restarts the next day. The second cancels the badge for the match. Single-reveal mode cancels after one; Off never cancels the badge, but an interrupted election still restarts the next day.',
        'First-night victims still participate because deaths are announced after the election.'),
      p('Sheriff privileges'),
      ul('The Sheriff’s exile vote has weight 1.5 by default, adjustable to 1 or 2.',
        'Choose clockwise or counterclockwise daytime speeches.',
        'Speak last and recommend the exile target by default; this can be disabled.',
        'Upon elimination, including night death, pass the badge to a living player or destroy it. Destroying it leaves the match without a Sheriff.'),
      p('Speeches'),
      ul('Living players speak in order; eliminated players are skipped. An eligible wolf may self-reveal on its turn.',
        'After a peaceful night, start after the Sheriff when present; without a Sheriff, choose a random living starting seat.',
        'After a night with deaths, this implementation starts clockwise at the lowest-numbered living seat or counterclockwise at the highest-numbered living seat. The starting seat cannot be an eliminated player.'),
      p('Exile voting and runoff'),
      ul('Living players with voting rights may vote or abstain. An exposed Idiot without voting rights cannot vote. Votes are private to the voter and god view until collection ends.',
        'The Sheriff has 1.5 votes by default. A Crow curse adds one exile vote in new matches; legacy variants may add half a vote.',
        'A unique highest total causes exile. A highest-total tie causes a runoff. Normally all abstentions mean no exile; the Crow exception follows project conventions, not a verified official ruling.',
        'Tied players speak in reverse order of the day’s speeches and may self-reveal when eligible. Other eligible living players vote again, only for the tied players. Another tie or all abstentions normally means no exile; see the Crow convention.'),
      p('Resolving exile'),
      ul('The Idiot survives its first exile by revealing, then permanently loses voting rights.',
        'Other exiled players die and receive last words by default.',
        'An eliminated Sheriff transfers or destroys the badge first.',
        'An eligible Hunter or Wolf King may then shoot. Shot victims have no last words by default, but a Hunter or Wolf King victim may shoot again.'),
      p('Last words · default settings'),
      table(['Elimination', 'Last words'], [
        ['First-night wolf attack or poison', 'Yes'],
        ['Night deaths from Night 2 onward, including attack, poison, consecutive dream, dream bond or charm bond', 'No'],
        ['Exile', 'Yes'], ['Shot, including a White Wolf King’s self-reveal victim', 'No'],
        ['A self-revealing wolf', 'First day only'], ['Duel: the defeated wolf or the Knight who chose a good target', 'No'],
      ]),
      note('Use the effective last-word settings chosen before the match. Shot victims, including a White Wolf King’s victim, have no last words by default. Dream, charm and duel deaths have separate restrictions described in the abilities chapter.'),
    ] },
    { id: 'skills', title: 'Abilities and timing', blocks: [
      p('Wolf self-reveal'),
      ul('Only Werewolf, Wolf King and White Wolf King may self-reveal. Wolf Beauty and Hidden Wolf cannot.',
        'AI timing: its daytime speaking turn, including election and runoff speeches. A human wolf may request it during speeches or voting; it is applied at the next resolution boundary, not in the middle of a speech.',
        'The remaining speeches and votes of that day are discarded and night begins.',
        'A self-reveal during the Sheriff election follows the badge cancellation rules in Daytime flow.',
        'The White Wolf King must eliminate another living player. Other wolf self-reveals take no other player.',
        'The self-revealing wolf’s role is public immediately. Last words are limited to the first day by default.'),
      p('Knight duel'),
      ul('Use during daytime speeches outside the Sheriff election. A human may request a duel during speeches or voting; it takes effect at the next safe speech boundary.',
        'Starting a duel publicly reveals the Knight. Choose another living player, never yourself.',
        'A wolf role card loses the duel: that player dies, remaining speeches and votes are skipped, and night begins.',
        'A good role card makes the Knight die. During speeches the day continues; if requested while exile voting is underway, the vote is discarded and night begins in this implementation.',
        'Use the role card’s team: Hidden Wolf is wolf; Admirer is good even if bonded to a wolf.',
        'Duel deaths grant neither last words nor death abilities. A Wolf King cannot shoot, and a Wolf Beauty’s charm is cancelled.'),
      p('Hunter / Wolf King final shot'),
      table(['Death cause', 'May shoot?'], [
        ['Wolf attack, including lethal Guard + antidote interaction', 'Yes'], ['Exile', 'Yes'],
        ['Shot, including a White Wolf King’s self-reveal victim', 'Yes'], ['Witch poison', 'No'],
        ['Two consecutive dreams', 'No'], ['Dreamer’s night-death bond', 'No'],
        ['Wolf Beauty’s charm bond', 'No'], ['Knight duel', 'No'], ['Own self-reveal', 'No'],
      ]),
      ul('You may decline to shoot or choose any living player.', 'If the victim is another Hunter or Wolf King, an eligible final shot may chain into another shot.'),
      p('Witch potions'),
      ul('One antidote and one poison per match; at most one potion per night.',
        'The antidote can save only that night’s wolf victim. No attack means no antidote target.',
        'Poison may target any living player.',
        'Self-save is disabled by default. Other settings allow only the first night, every night except the first, or every night.',
        'A potion used on the immune dreamwalker is still consumed even if it does not change the outcome.'),
      p('Guard and antidote interaction'),
      ul('Protect a player, including yourself, or skip. Protection stops the wolf attack that night.',
        'Protection does not stop poison.', 'No consecutive target by default; the previous target is excluded unless this restriction is disabled.'),
      table(['Same victim protected and saved', 'Outcome'], [
        ['Lethal interaction · default', 'The victim dies with a wolf-attack cause. A Hunter or Wolf King may shoot.'],
        ['Both effects cancel', 'The target survives.'],
        ['Guard dies', 'Only a Guard who protects themself while attacked and saved dies. Other targets survive.'],
      ]),
      p('Dreamer'),
      ul('You must dream another player each night. Cannot skip or choose yourself.',
        'The dreamwalker is immune to attack and poison that night; Witch potions are still consumed.',
        'Two consecutive dreams on the same player kill them. Antidote and protection cannot prevent it.',
        'If the Dreamer dies at night, that night’s dreamwalker also dies. Antidote and protection cannot prevent this bond death.',
        'Consecutive-dream and dream-bond victims have no last words. Hunters and Wolf Kings killed this way cannot shoot.'),
      p('Crow'),
      ul('Curse another player, never yourself. New matches prohibit consecutive repeats.',
        'The curse adds one exile vote the following day in new matches, or half a vote in a legacy variant. Runoff application uses the existing project convention; its official scope still needs evidence.',
        'Sheriff election votes are unaffected.', 'A new curse replaces the previous one.',
        'Whether the bonus can cause exile when everyone abstains follows the current project convention. Official handling is not verified, so this is not an official adjudication standard.'),
      p('Idiot'),
      ul('Reveal to survive your first exile only. Your role becomes public.',
        'Permanently lose voting rights after immunity, but you may still speak and be voted for.',
        'A second exile eliminates you normally. Attacks, poison, shots, dreams, charm bonds and duels also eliminate you normally; immunity does not trigger.'),
    ] },
    { id: 'mistakes', title: 'Common mistakes', blocks: [
      p('Keep these easily confused interactions in mind.'),
      ul('A Hunter or Wolf King cannot shoot after poison, consecutive dreams, a dream bond, a charm bond or a duel.',
        'The White Wolf King eliminates another player only by self-reveal, never by exile, poison, a shot or a duel death. Its victim counts as shot, so a Hunter or Wolf King victim may shoot.',
        'Hidden Wolf always registers as good, but remains a wolf for victory. New matches grant attack takeover after other wolves die; older matches may retain no takeover. Good has not cleared the wolves while the Hidden Wolf lives.',
        'Admirer always registers as good. Its win category follows the bond: wolf wins with wolves, power-role counts toward power-role elimination, and villager counts toward villager elimination. The bond remains after the chosen player dies.',
        'The default Guard + antidote interaction kills the protected-and-saved victim with a wolf-attack cause, permitting an eligible Hunter or Wolf King shot.',
        'A Knight duel uses the role card, not a dynamic winning category: Hidden Wolf loses, while Admirer makes the Knight lose regardless of the bond.',
        'The Witch can save only that night’s wolf victim. No attack means no antidote use; each potion is single-use, at most one per night.',
        'The Guard does not stop poison and cannot repeat consecutive targets by default. Adding an antidote to protection can be lethal.',
        'Idiot immunity prevents only the first exile and permanently removes voting rights. Night attacks and poison still kill normally.',
        'Anyone who signed up for Sheriff, including withdrawn or self-revealed candidates, cannot vote in that election. Only eligible players who never ran may vote.',
        'First-night victims still participate in the Sheriff election because deaths are announced afterward. First-night attack/poison victims have last words by default; later night victims and shot victims do not.',
        'New-match Crow defaults are one extra vote and no consecutive target. Runoff and all-abstain handling remain project conventions, not verified official rulings.'),
    ] },
    { id: 'settings', title: 'Customizing rules', blocks: [
      p('Change these settings before starting. The values in parentheses are new-match defaults; existing saves retain their own effective settings.'),
      ul('Sheriff election (On): Off removes the election, badge transfer and weighted Sheriff vote; use the no-Sheriff speaking order.',
        'Badge cancellation (Two self-reveals): the first interrupts the election until the next day; the second removes the badge for the match. Single-reveal mode removes it after one. Off keeps the badge available, but interrupted elections still restart the next day.',
        'Sheriff vote weight (1.5): choose 1, 1.5 or 2 exile votes.',
        'Witch self-save (Never): choose never, first night only, every night except the first, or every night.',
        'Guard + antidote (Victim dies): alternatives let the target survive or kill only a Guard who protects themself while attacked and saved.',
        'No consecutive Guard target (On): Off permits repeated protection, including always protecting the same player.',
        'Wolves may skip attack (On): Off requires a living non-wolf target each night.',
        'Wolf discussion (Two rounds): zero skips discussion and goes directly to the attack vote. Human wolves can still interject, add a round or finish early.',
        'Wolf self-reveal (On): Off prevents all self-reveals, including the White Wolf King’s elimination ability.',
        'Self-reveal last words (First day only): can be set to none.',
        'Last words (First-night attack/poison: On; exile: On; shot victims: Off): configure these categories individually. Other death types retain their ability-specific restrictions.',
        'Reveal roles on death (Off): hidden-role play withholds ordinary death roles and causes. Self-reveals, shots, duels and Idiot immunity are still public. On is training/open-role or a custom setting.',
        'Crow bonus (One vote), no consecutive Crow target (On), Hidden Wolf takeover (On): legacy saves retain half-vote, repeated-curse or no-takeover behavior where applicable.',
        'No-Sheriff starting seat (Fixed): after a death, clockwise speeches begin at the lowest living seat; a peaceful night uses a random seat. Random mode picks a living starting seat each day.',
        'Sheriff speaks last (On): Off places the Sheriff in normal speaking order.',
        'Night order (Admirer → Guard → Dreamer → Wolves → Wolf Beauty → Seer → Witch → Crow): reorder steps before starting. Roles absent from the board are skipped.'),
    ] },
  ];
  const COPY = {
    title: ['规则书', 'Rulebook'], close: ['关闭', 'Close'], back: ['返回资料卡', 'Back to role'],
    guide: ['规则指南', 'Rules guide'], codex: ['角色图鉴', 'Role reference'], effective: ['本局生效规则', 'Effective match rules'],
    draft: ['自定义规则', 'Setup draft rules'], frozen: ['以此对局保存的规则为准；下方指南描述新局默认值，可能与本局不同。', 'Use the settings saved in this match. The guide below describes new-match defaults, which may differ.'],
    draftHint: ['这是自定义规则，不是进行中对局的规则快照。', 'These are custom settings, not a running match’s saved rules.'],
    version: ['规则集版本', 'Ruleset version'], legacy: ['旧版或未记录版本', 'Legacy or unrecorded version'],
    unset: ['未记录', 'Not recorded'], on: ['开', 'On'], off: ['关', 'Off'],
    table: ['可横向滚动的规则表格', 'Scrollable rule table'], chapters: ['规则书章节', 'Rulebook chapters'],
    tableHint: ['左右滑动表格查看其余列。', 'Swipe sideways to read the other columns.'],
    projectNames: ['角色英文名为项目译名；战术是本项目示例，不是官方规则。', 'English role names are project translations. Tactics are project examples, not official rules.'],
    missing: ['规则书资源未加载，请刷新重试。', 'The rulebook is not loaded. Refresh and try again.'],
    toc: ['目录', 'Contents'],
    tocTitle: ['规则书目录', 'Rulebook Contents'],
    closeToc: ['关闭目录', 'Close Contents'],
    prevChapter: ['‹ 上一章', '‹ Prev'],
    nextChapter: ['下一章 ›', 'Next ›'],
    readingBadge: ['阅读中', 'Reading'],
    customSnapshot: ['开局配置快照', 'Match setup snapshot'],
  };
  function localeOf() { return root.I18N?.getLocale?.() || 'zh-CN'; }
  function text(key, locale = localeOf()) { return COPY[key]?.[String(locale).startsWith('en') ? 1 : 0] || ''; }
  function sections(locale = localeOf()) { return String(locale).startsWith('en') ? SECTIONS_EN : SECTIONS; }

  /**
   * 两端共用渲染器（桌面 #modal-root 与手机 #m-modal 都调它，避免各写一份）。
   * @param {HTMLElement} host 承接内容的容器
   * @returns {object} in-place update/dispose controller; live language changes keep focus and chapter anchor
   */
  let serial = 0;
  const readers = new Set();
  const mounts = new WeakMap();
  function render(host, options = {}) {
    const d = root.document;
    if (!host || !d) return;
    for (const reader of readers) if (!reader.host.isConnected) { readers.delete(reader); mounts.delete(reader.host); }
    if (mounts.has(host)) {
      const reader = mounts.get(host);
      if ([...host.children].includes(reader.body) && !!reader.options.effective === !!options.effective) {
        reader.options = options; reader.update(options.locale); return reader;
      }
      reader.dispose(); // The caller may have cleared the host or switched from a guide to effective settings.
    }
    host.innerHTML = '';
    host.style.overflowAnchor = 'none'; // We own the reading anchor; do not also apply browser scroll anchoring.
    const prefix = `rb-${++serial}-`;
    const bindings = [];
    const bind = (node, value, attr) => bindings.push(locale => {
      const next = value(locale); if (attr) node.setAttribute(attr, next); else node.textContent = next;
    });

    const isPaged = !!(options.paged || options.mode === 'paged');

    if (isPaged) {
      host.classList.add('rb-paged-mode');

      const cards = [];
      SECTIONS.forEach((sec, i) => {
        const card = d.createElement('section');
        card.className = 'rb-sec rb-paged-card';
        card.id = prefix + sec.id;
        card.dataset.chapter = sec.id;
        cards.push(card);
        const h = d.createElement('h3');
        h.className = 'rb-h';
        h.tabIndex = -1;
        bind(h, l => `${i + 1}. ${sections(l)[i].title}`);
        card.appendChild(h);
        sec.blocks.forEach((b, j) => card.appendChild(blockEl(d, b, bind, l => sections(l)[i].blocks[j])));
      });

      let effectiveCard = null;
      if (options.effective) {
        effectiveCard = d.createElement('section');
        effectiveCard.className = 'rb-sec rb-effective rb-paged-card';
        effectiveCard.id = prefix + 'effective';
        effectiveCard.dataset.chapter = 'effective';
        const h = d.createElement('h3');
        h.className = 'rb-h';
        h.tabIndex = -1;
        bind(h, l => text(reader.options.effective.active ? 'effective' : 'draft', l));
        const hint = d.createElement('p');
        hint.className = 'rb-p';
        bind(hint, l => text(reader.options.effective.active ? 'frozen' : 'draftHint', l));
        const version = d.createElement('p');
        version.className = 'hint';
        bind(version, l => `${text('version', l)}: ${/^[a-z0-9._-]+$/i.test(String(reader.options.effective.version || '')) ? reader.options.effective.version : text('legacy', l)}`);
        const list = d.createElement('dl');
        list.className = 'rb-settings';
        for (const meta of options.effective.meta || []) {
          const dt = d.createElement('dt'), dd = d.createElement('dd');
          bind(dt, l => root.WWContentLocale.rule(meta, l).label);
          bind(dd, l => effectiveValue(meta, reader.options.effective.rules, l, reader.options.effective.roles));
          list.append(dt, dd);
        }
        effectiveCard.append(h, hint);
        if (options.effective.active) effectiveCard.appendChild(version);
        const details = d.createElement('details');
        details.className = 'rb-effective-details';
        details.open = true;
        const summary = d.createElement('summary');
        bind(summary, l => text(reader.options.effective.active ? 'effective' : 'draft', l));
        details.append(summary, list);
        effectiveCard.appendChild(details);
      }

      const allPages = effectiveCard ? [effectiveCard, ...cards] : cards;

      const body = d.createElement('div');
      body.className = 'rb-body rb-paged-body';
      for (const card of allPages) body.appendChild(card);

      const header = d.createElement('div');
      header.className = 'rb-reader-header';
      const titleWrap = d.createElement('div');
      titleWrap.className = 'rb-reader-title-wrap';
      const headTitle = d.createElement('span');
      headTitle.className = 'rb-reader-title';
      const headBadge = d.createElement('span');
      headBadge.className = 'rb-reader-badge';
      titleWrap.append(headTitle, headBadge);

      const topTocBtn = d.createElement('button');
      topTocBtn.type = 'button';
      topTocBtn.className = 'btn ghost small rb-toc-btn';
      bind(topTocBtn, l => `📑 ${text('toc', l)}`);
      topTocBtn.addEventListener('click', () => openToc());
      header.append(titleWrap, topTocBtn);

      const pagerBar = d.createElement('nav');
      pagerBar.className = 'rb-pager-bar';
      pagerBar.setAttribute('role', 'navigation');
      bind(pagerBar, l => text('chapters', l), 'aria-label');

      const prevBtn = d.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'btn ghost rb-pager-btn rb-pager-prev';
      bind(prevBtn, l => text('prevChapter', l));
      prevBtn.addEventListener('click', () => prevChapter());

      const centerBtn = d.createElement('button');
      centerBtn.type = 'button';
      centerBtn.className = 'btn ghost rb-pager-btn rb-pager-center';
      const centerIcon = d.createElement('span');
      centerIcon.className = 'rb-pager-icon';
      centerIcon.textContent = '📑';
      const centerLabel = d.createElement('span');
      centerLabel.className = 'rb-pager-label';
      bind(centerLabel, l => text('toc', l));
      const centerCount = d.createElement('span');
      centerCount.className = 'rb-pager-count';
      centerBtn.append(centerIcon, centerLabel, centerCount);
      centerBtn.addEventListener('click', () => openToc());

      const nextBtn = d.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'btn primary rb-pager-btn rb-pager-next';
      bind(nextBtn, l => text('nextChapter', l));
      nextBtn.addEventListener('click', () => nextChapter());

      pagerBar.append(prevBtn, centerBtn, nextBtn);

      const tocOverlay = d.createElement('div');
      tocOverlay.className = 'rb-toc-overlay hidden';
      tocOverlay.setAttribute('role', 'dialog');
      tocOverlay.setAttribute('aria-modal', 'true');
      bind(tocOverlay, l => text('tocTitle', l), 'aria-label');

      const tocScrim = d.createElement('div');
      tocScrim.className = 'rb-toc-scrim';
      tocScrim.addEventListener('click', () => closeToc());

      const tocSheet = d.createElement('div');
      tocSheet.className = 'rb-toc-sheet';

      const tocHead = d.createElement('div');
      tocHead.className = 'rb-toc-head';
      const tocHeadTitle = d.createElement('h3');
      tocHeadTitle.className = 'rb-toc-head-title';
      bind(tocHeadTitle, l => `📑 ${text('tocTitle', l)}`);
      const tocCloseBtn = d.createElement('button');
      tocCloseBtn.type = 'button';
      tocCloseBtn.className = 'btn ghost small rb-toc-close';
      tocCloseBtn.textContent = '✕';
      bind(tocCloseBtn, l => text('closeToc', l), 'aria-label');
      tocCloseBtn.addEventListener('click', () => closeToc());
      tocHead.append(tocHeadTitle, tocCloseBtn);

      const tocList = d.createElement('div');
      tocList.className = 'rb-toc-list';
      tocList.setAttribute('role', 'list');

      const tocItems = [];
      allPages.forEach((page, idx) => {
        const item = d.createElement('button');
        item.type = 'button';
        item.className = 'rb-toc-item';
        item.setAttribute('role', 'listitem');

        const numSpan = d.createElement('span');
        numSpan.className = 'rb-toc-num';
        const textSpan = d.createElement('span');
        textSpan.className = 'rb-toc-title';
        const badgeSpan = d.createElement('span');
        badgeSpan.className = 'rb-toc-badge';
        bind(badgeSpan, l => text('readingBadge', l));

        if (effectiveCard && idx === 0) {
          numSpan.textContent = '⚙';
          bind(textSpan, l => text(reader.options.effective.active ? 'effective' : 'draft', l));
        } else {
          const secIndex = effectiveCard ? idx - 1 : idx;
          numSpan.textContent = String(secIndex + 1).padStart(2, '0');
          bind(textSpan, l => sections(l)[secIndex].title);
        }

        item.append(numSpan, textSpan, badgeSpan);
        item.addEventListener('click', () => {
          showPage(idx);
          closeToc();
        });
        tocList.appendChild(item);
        tocItems.push(item);
      });

      tocSheet.append(tocHead, tocList);
      tocOverlay.append(tocScrim, tocSheet);

      host.append(header, body, pagerBar, tocOverlay);

      let currentPage = options.initialChapter != null
        ? Math.max(0, Math.min(options.initialChapter, allPages.length - 1))
        : 0;

      function updatePageUi(loc = localeOf()) {
        const hasEffective = !!effectiveCard;
        const totalChapters = SECTIONS.length;
        if (hasEffective && currentPage === 0) {
          headTitle.textContent = text(reader.options.effective.active ? 'effective' : 'draft', loc);
          headBadge.textContent = '00';
          centerCount.textContent = text(reader.options.effective.active ? 'effective' : 'draft', loc);
        } else {
          const chNum = hasEffective ? currentPage : currentPage + 1;
          const chTitle = sections(loc)[chNum - 1].title;
          headTitle.textContent = `${chNum}. ${chTitle}`;
          headBadge.textContent = `${chNum} / ${totalChapters}`;
          centerCount.textContent = `${chNum} / ${totalChapters}`;
        }

        prevBtn.disabled = currentPage === 0;
        if (prevBtn.disabled) prevBtn.setAttribute('aria-disabled', 'true');
        else prevBtn.removeAttribute('aria-disabled');

        nextBtn.disabled = currentPage === allPages.length - 1;
        if (nextBtn.disabled) nextBtn.setAttribute('aria-disabled', 'true');
        else nextBtn.removeAttribute('aria-disabled');

        for (let i = 0; i < tocItems.length; i++) {
          if (i === currentPage) {
            tocItems[i].classList.add('active');
            tocItems[i].setAttribute('aria-current', 'true');
          } else {
            tocItems[i].classList.remove('active');
            tocItems[i].removeAttribute('aria-current');
          }
        }
      }

      function showPage(index) {
        if (index < 0 || index >= allPages.length) return;
        currentPage = index;
        for (let i = 0; i < allPages.length; i++) {
          const p = allPages[i];
          if (i === currentPage) {
            p.classList.add('active');
            p.style.display = 'block';
          } else {
            p.classList.remove('active');
            p.style.display = 'none';
          }
        }
        updatePageUi();
        body.scrollTop = 0;
        host.scrollTop = 0;
        const cardHead = allPages[currentPage].querySelector?.('.rb-h');
        cardHead?.focus?.({ preventScroll: true });
      }

      function nextChapter() {
        if (currentPage < allPages.length - 1) showPage(currentPage + 1);
      }

      function prevChapter() {
        if (currentPage > 0) showPage(currentPage - 1);
      }

      function openToc() {
        tocOverlay.classList.remove('hidden');
        const activeItem = tocItems[currentPage];
        activeItem?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
        tocCloseBtn.focus?.({ preventScroll: true });
      }

      function closeToc() {
        tocOverlay.classList.add('hidden');
        centerBtn.focus?.({ preventScroll: true });
      }

      let touchX = 0, touchY = 0, touchT = 0;
      const onTouchStart = (e) => {
        if (e.touches?.length === 1) {
          touchX = e.touches[0].clientX;
          touchY = e.touches[0].clientY;
          touchT = Date.now();
        }
      };
      const onTouchEnd = (e) => {
        if (e.changedTouches?.length === 1) {
          const dx = e.changedTouches[0].clientX - touchX;
          const dy = e.changedTouches[0].clientY - touchY;
          const dt = Date.now() - touchT;
          if (dt < 450 && Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.5) {
            if (dx < 0) nextChapter();
            else prevChapter();
          }
        }
      };
      body.addEventListener?.('touchstart', onTouchStart, { passive: true });
      body.addEventListener?.('touchend', onTouchEnd, { passive: true });

      const onKeydown = (e) => {
        if (e.key === 'ArrowLeft' || e.key === 'PageUp') prevChapter();
        else if (e.key === 'ArrowRight' || e.key === 'PageDown') nextChapter();
        else if (e.key === 'Escape' && !tocOverlay.classList.contains('hidden')) closeToc();
      };
      host.addEventListener?.('keydown', onKeydown);

      const reader = {
        host,
        body,
        options,
        currentPage: () => currentPage,
        showPage,
        nextChapter,
        prevChapter,
        openToc,
        closeToc,
        update(locale = localeOf()) {
          for (const apply of bindings) apply(locale);
          body.lang = String(locale).startsWith('en') ? 'en-US' : 'zh-CN';
          updatePageUi(locale);
        },
        dispose() {
          body.removeEventListener?.('touchstart', onTouchStart);
          body.removeEventListener?.('touchend', onTouchEnd);
          host.removeEventListener?.('keydown', onKeydown);
          readers.delete(reader);
          mounts.delete(host);
        }
      };
      mounts.set(host, reader);
      readers.add(reader);
      showPage(currentPage);
      reader.update(options.locale);
      return reader;
    }

    if (options.effective) {
      const effective = d.createElement('section'); effective.className = 'rb-sec rb-effective';
      const h = d.createElement('h3'); h.className = 'rb-h';
      bind(h, l => text(reader.options.effective.active ? 'effective' : 'draft', l));
      const hint = d.createElement('p'); hint.className = 'rb-p';
      bind(hint, l => text(reader.options.effective.active ? 'frozen' : 'draftHint', l));
      const version = d.createElement('p'); version.className = 'hint';
      bind(version, l => `${text('version', l)}: ${/^[a-z0-9._-]+$/i.test(String(reader.options.effective.version || '')) ? reader.options.effective.version : text('legacy', l)}`);
      const list = d.createElement('dl'); list.className = 'rb-settings';
      for (const meta of options.effective.meta || []) {
        const dt = d.createElement('dt'), dd = d.createElement('dd');
        bind(dt, l => root.WWContentLocale.rule(meta, l).label);
        bind(dd, l => effectiveValue(meta, reader.options.effective.rules, l, reader.options.effective.roles));
        list.append(dt, dd);
      }
      effective.append(h, hint); if (options.effective.active) effective.appendChild(version);
      const details = d.createElement('details'); details.className = 'rb-effective-details';
      const summary = d.createElement('summary'); bind(summary, l => text(reader.options.effective.active ? 'effective' : 'draft', l));
      details.append(summary, list); effective.appendChild(details); host.appendChild(effective);
    }
    const nav = d.createElement('div');
    nav.className = 'rb-nav';
    nav.setAttribute('role', 'navigation'); bind(nav, l => text('chapters', l), 'aria-label');
    const body = d.createElement('div');
    body.className = 'rb-body';
    const cards = [];
    SECTIONS.forEach((sec, i) => {
      const chip = d.createElement('button');
      chip.className = 'rb-chip';
      chip.type = 'button';
      bind(chip, l => `${i + 1}. ${sections(l)[i].title}`);
      chip.setAttribute('aria-controls', prefix + sec.id);
      chip.addEventListener('click', () => {
        for (const button of nav.children) button.removeAttribute('aria-current');
        chip.setAttribute('aria-current', 'true');
        card.style.scrollMarginTop = `${nav.offsetHeight + 16}px`;
        const reduced = root.WWPresentation?.reducedMotion?.() || root.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        card.scrollIntoView?.({ block: 'start', behavior: reduced ? 'instant' : 'smooth' });
        h.focus?.({ preventScroll: true });
      });
      nav.appendChild(chip);

      const card = d.createElement('section');
      card.className = 'rb-sec';
      card.id = prefix + sec.id; card.dataset.chapter = sec.id; cards.push(card);
      const h = d.createElement('h3');
      h.className = 'rb-h'; h.tabIndex = -1;
      bind(h, l => `${i + 1}. ${sections(l)[i].title}`);
      card.appendChild(h);
      sec.blocks.forEach((b, j) => card.appendChild(blockEl(d, b, bind, l => sections(l)[i].blocks[j])));
      body.appendChild(card);
    });
    host.append(nav, body);
    let scrollFrame = null;
    let activeChapter = -1;
    function markChapter() {
      scrollFrame = null;
      const edge = nav.getBoundingClientRect?.().bottom || 0;
      const index = cards.findIndex(card => card.getBoundingClientRect?.().bottom > edge + 1);
      for (const [i, chip] of [...nav.children].entries()) {
        if (i === index) chip.setAttribute('aria-current', 'true'); else chip.removeAttribute('aria-current');
      }
      if (index !== activeChapter && index >= 0) {
        const rect = nav.children[index].getBoundingClientRect(), rail = nav.getBoundingClientRect();
        if (rect.left < rail.left) nav.scrollLeft += rect.left - rail.left;
        else if (rect.right > rail.right) nav.scrollLeft += rect.right - rail.right;
      }
      activeChapter = index;
    }
    const onScroll = () => {
      if (scrollFrame != null) return;
      if (root.requestAnimationFrame) scrollFrame = root.requestAnimationFrame(markChapter); else markChapter();
    };
    host.addEventListener('scroll', onScroll, { passive: true });
    const reader = { host, body, options, update(locale = localeOf()) {
      const top = Math.max(host.getBoundingClientRect?.().top || 0, nav.getBoundingClientRect?.().bottom || 0);
      const focused = d.activeElement?.closest?.('[data-chapter]');
      const anchor = cards.includes(focused) && focused.getBoundingClientRect().bottom > top ? focused : cards.find(card => card.getBoundingClientRect?.().bottom > top + 1);
      const offset = anchor?.getBoundingClientRect?.().top || 0;
      const scroll = host.scrollTop;
      for (const apply of bindings) apply(locale);
      body.lang = String(locale).startsWith('en') ? 'en-US' : 'zh-CN';
      if (anchor && scroll > 0) host.scrollTop = scroll + anchor.getBoundingClientRect().top - offset;
      markChapter();
    }, dispose() {
      host.removeEventListener?.('scroll', onScroll);
      if (scrollFrame != null) root.cancelAnimationFrame?.(scrollFrame);
      readers.delete(reader); mounts.delete(host);
    } };
    mounts.set(host, reader); readers.add(reader); reader.update(options.locale);
    return reader;
  }
  function effectiveValue(meta, rules, locale, roles = {}) {
    const raw = (meta.path || meta.key).split('.').reduce((value, key) => value?.[key], rules);
    if (raw == null) return text('unset', locale);
    if (meta.type === 'bool') return text(raw ? 'on' : 'off', locale);
    if (meta.type === 'enum') return root.WWContentLocale.rule(meta, locale).options?.find(o => String(o.value) === String(raw))?.label || text('unset', locale);
    if (meta.type === 'nightOrder' && Array.isArray(raw)) return raw.map(id => root.WWContentLocale.roleName(id, roles[id], locale)).join(' → ');
    return typeof raw === 'number' ? String(raw) : text('unset', locale);
  }
  // One global listener, not one per opening. Detached readers are pruned; no accumulating dialog listeners.
  root.document?.addEventListener('ww:languagechange', event => {
    for (const reader of readers) {
      if (!reader.host.isConnected) reader.dispose(); else reader.update(event.detail?.locale);
    }
  });

  /** 单个内容块 → DOM（table 一律套横向滚动壳：390px 屏幕上 4 列表格必然超宽） */
  function blockEl(d, b, bind, current) {
    if (!b || !b.t) return d.createElement('div');
    if (b.t === 'p') {
      const p = d.createElement('p');
      p.className = 'rb-p';
      bind(p, l => current(l).text || '');
      return p;
    }
    if (b.t === 'note') {
      const n = d.createElement('p');
      n.className = 'rb-note';
      bind(n, l => current(l).text || '');
      return n;
    }
    if (b.t === 'steps' || b.t === 'ul') {
      const l = d.createElement(b.t === 'steps' ? 'ol' : 'ul');
      l.className = b.t === 'steps' ? 'rb-steps' : 'rb-ul';
      for (const [i] of (b.items || []).entries()) {
        const li = d.createElement('li');
        bind(li, l => current(l).items[i]);
        l.appendChild(li);
      }
      return l;
    }
    if (b.t === 'table') {
      const wrap = d.createElement('div');
      wrap.className = 'rb-tw';
      wrap.tabIndex = 0; wrap.setAttribute('role', 'region'); bind(wrap, l => text('table', l), 'aria-label');
      const t = d.createElement('table');
      t.className = 'rb-table';
      const thead = d.createElement('thead');
      const hr = d.createElement('tr');
      for (const [i] of (b.head || []).entries()) {
        const th = d.createElement('th');
        th.setAttribute('scope', 'col'); bind(th, l => current(l).head[i]);
        hr.appendChild(th);
      }
      thead.appendChild(hr);
      t.appendChild(thead);
      const tb = d.createElement('tbody');
      for (const [i, row] of (b.rows || []).entries()) {
        const tr = d.createElement('tr');
        for (const [j] of row.entries()) {
          const td = d.createElement(j === 0 ? 'th' : 'td');
          if (j === 0) td.setAttribute('scope', 'row');
          bind(td, l => String(current(l).rows[i][j] ?? ''));
          tr.appendChild(td);
        }
        tb.appendChild(tr);
      }
      t.appendChild(tb);
      const outer = d.createElement('div'); outer.className = 'rb-table-block';
      const hint = d.createElement('p'); hint.className = 'hint rb-table-hint'; bind(hint, l => text('tableHint', l));
      wrap.appendChild(t); outer.append(hint, wrap);
      return outer;
    }
    const p = d.createElement('p');
    p.className = 'rb-p';
    bind(p, l => current(l).text || '');
    return p;
  }

  const api = { SECTIONS, SECTIONS_EN, COPY, sections, text, render, effectiveValue };

  root.Rulebook = api;
  // In the browser this script may load after i18n.js; register the same shared UI copy then.
  if (root.I18N?.DICT) for (const [key, copy] of Object.entries(COPY)) {
    root.I18N.DICT['zh-CN']['reference.' + key] = copy[0];
    root.I18N.DICT['en-US']['reference.' + key] = copy[1];
  }
  if (root.module && root.module.exports) root.module.exports = api;
  // CommonJS：直接 require 时也要拿到 { SECTIONS }。
  // 被 require 的模块里 globalThis.module 是 undefined（浏览器同样没有 module），
  // 只靠上面那行的话 Node 侧 require 会得到空对象，所以用 typeof 守卫补一条；浏览器不执行这行。
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
