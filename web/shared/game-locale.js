/** Display only. Call after viewer filtering; never pass an omniscient game to translate a private view. */
'use strict';
/* global require */
(function (root) {
  const en = locale => String(locale || '').startsWith('en');
  const han = text => /\p{Script=Han}/u.test(String(text || ''));
  const COPY = Object.freeze({
    'translation.title': ['英文展示译文 · {seat}号', 'English display · Seat {seat}'],
    'translation.intro': ['译文仅用于你的私人笔记展示；不修改原备注，不进入 AI 记忆。', 'This is a display copy of your private note. It does not change the original or enter AI memory.'],
    'translation.add': ['添加英文展示', 'Add English version'],
    'translation.edit': ['修订英文展示', 'Edit English version'],
    'translation.review': ['检查过期译文', 'Review outdated English'],
    'translation.preserved': ['查看保留的英文', 'View preserved English'],
    'translation.removed': ['原备注已移除，英文版本仍保留。当前只能查看；重新保存原备注后可再关联或修订。', 'The original note was removed; the English version is preserved. You can view it here. Save an original note again before associating or revising it.'],
    'translation.removedShort': ['原备注已移除 · 英文版本仍保留', 'Original removed · English preserved'],
    'translation.missing': ['暂无英文译文，可手动填写或主动生成预览。', 'No English version yet. Write one or request a translation preview.'],
    'translation.current': ['英文展示已保存 · 人工确认，重译不会自动覆盖', 'English version saved · user-confirmed, never automatically overwritten'],
    'translation.stale': ['原备注已变化。旧译文仍保留，但不会当作当前译文展示。请修订、确认沿用或生成新预览。', 'The original has changed. Your old English version is preserved but is not shown as current. Revise it, confirm reuse, or request a fresh preview.'],
    'translation.staleShort': ['英文译文已过期，请检查', 'English version outdated · review needed'],
    'translation.label': ['英文展示文字 · 最多 2000 字符', 'English display text · up to 2000 characters'],
    'translation.placeholder': ['在此填写英文译文', 'Write the English version here'],
    'translation.original': ['当前原备注', 'Current original'],
    'translation.originalEmpty': ['当前没有已保存的原备注。', 'There is no saved original note.'],
    'translation.originalKept': ['原备注与英文展示分别保存。此处编辑原备注；修订译文请打开英文展示。', 'The original and English display are stored separately. This form edits the original; use Edit English version to revise its display.'],
    'translation.originalPlaceholder': ['原备注已保留 · 英文展示单独编辑', 'Original preserved · English display edited separately'],
    'translation.saved': ['已保存的英文版本', 'Saved English version'],
    'translation.draft': ['我的英文草稿', 'My English draft'],
    'translation.save': ['保存英文展示', 'Save English version'],
    'translation.saving': ['保存英文展示中…', 'Saving English version…'],
    'translation.generate': ['生成翻译预览', 'Request translation preview'],
    'translation.generating': ['正在生成预览…', 'Preparing a preview…'],
    'translation.previewReady': ['预览已填入草稿。检查内容后再保存；已保存译文尚未改变。', 'Preview added to your draft. Review it before saving; the saved version is unchanged.'],
    'translation.paidConfirm': ['将此座位已保存的原备注发送给设备当前配置的模型，最多请求 1 次、输出 700 tokens、总计 20 秒。可能收费。不会发送其他座位、对局身份或记忆。继续？', 'Send this seat’s saved original note to the model configured on this device? At most one request, 700 output tokens and a 20-second total deadline. It may incur a charge. No other seats, hidden roles or game memory will be sent. Continue?'],
    'translation.replaceDraft': ['新预览会替换当前英文草稿，已保存译文不变。继续？', 'The new preview will replace your English draft, not the saved version. Continue?'],
    'translation.keep': ['确认沿用已有英文', 'Keep the saved English version'],
    'translation.keepConfirm': ['原备注已更新，已有英文可能不再准确。确认将已有英文关联到当前原备注？', 'The original has changed and the saved English may no longer match. Associate that saved English version with the current original?'],
    'translation.loadLatest': ['载入最新版本以检查', 'Load latest for review'],
    'translation.conflict': ['原备注或译文在别处发生变化。草稿仍保留；请载入最新版本查看，再决定是否保存。', 'The original or English version changed elsewhere. Your draft is preserved. Load the latest version to review before saving.'],
    'translation.reviewed': ['最新版本已载入，草稿未改。比较后可再次保存。', 'Latest version loaded; your draft is unchanged. Compare them before saving again.'],
    'translation.saveOriginalFirst': ['请先保存原备注，再修订对应的英文展示。', 'Save the original note first, then edit its English version.'],
    'translation.invalid': ['英文展示不能为空、含汉字或超过 2000 字符。草稿仍保留。', 'Use non-empty English text without Chinese characters, up to 2000 characters. Your draft is preserved.'],
    'translation.protectedDraft': ['草稿含中文，英文浏览中暂不展开；切换中文编辑环境可检查并修改。', 'This draft contains Chinese. It is preserved but hidden in English browsing. Switch to the Chinese editor to review and edit it.'],
    'translation.editDraftChinese': ['在中文环境检查草稿', 'Review draft in Chinese'],
    'translation.closeDraft': ['关闭英文编辑？草稿仍保留在本次会话，可稍后继续。', 'Close the English editor? Your draft is kept for this session so you can continue later.'],
    'translation.failed': ['无法完成操作。草稿仍保留，请稍后重试。', 'Could not complete the operation. Your draft is preserved; try again.'],
    'translation.modelRequired': ['请先在模型与连接设置中保存可用模型与密钥。也可以直接手动填写译文。', 'Save an available model and key in Model & connection first, or write the English version manually.'],
    'translation.outputInvalid': ['模型未返回合格英文译文，未写入任何数据。可重试或手动填写。', 'The model did not return valid English. Nothing was saved. Retry or write the translation manually.'],
    'translation.timeout': ['翻译已达到总时限，未保存。可稍后重试或手动填写。', 'The translation reached its total deadline; nothing was saved. Retry later or write it manually.'],
    'translation.busy': ['该座位已有翻译请求，等待完成后再试。', 'A translation request for this seat is already running. Wait for it to finish.'],
    'game.tabs': ['局内页签', 'Match tabs'], 'game.playersFirst': ['玩家座位（前半）', 'Player seats, first half'],
    'game.playersLast': ['玩家座位（后半）', 'Player seats, second half'], 'game.notesAria': ['全部座位的私人笔记', 'Private notes for all seats'],
    'game.myCard': ['我的身份牌', 'My role card'], 'game.revealAria': ['点击或按回车揭示身份', 'Tap or press Enter to reveal your role'],
    'game.hiddenCard': ['未揭示', 'Unrevealed'], 'game.cardAria': ['{name}角色牌', '{name} role card'],
    'game.inspectAria': ['检视{name}角色牌', 'Inspect the {name} role card'], 'game.inspectHint': ['移动指针检视 · 点击关闭', 'Move to inspect · tap to close'],
    'game.cardTitle': ['我的身份牌：{seat}号 {role}（点击查看）', 'My role: Seat {seat} · {role} · tap to view'],
    'game.owner': ['本局归属 · {name}', 'Owner · {name}'], 'game.unowned': ['未关联档案', 'No linked player'],
    'game.day': ['第{n}天', 'Day {n}'], 'game.finished': ['已结算', 'Finished'],
    'game.pausedShort': ['已暂停', 'Paused'], 'game.yourTurn': ['轮到你行动', 'Your turn'],
    'game.nightSequence': ['夜间流程播报 · {step} · {index}/{total}', 'Night sequence · {step} · {index}/{total}'],
    'game.waitOthers': ['⏳ 等待其他玩家行动中…', 'Waiting for the other players…'],
    'game.waitSpeech': ['💬 白天发言进行中…', 'Daytime speeches in progress…'], 'game.waitNight': ['🌙 夜晚进行中…', 'Night in progress…'], 'game.notesTab': ['笔记', 'Notes'],
    'game.memory': ['🧠 整理记忆 {done}/{total}', 'Memory {done}/{total}'], 'game.latest': ['最新', 'Latest'],
    'game.newSpeech': ['{n} 条新发言', '{n} new speeches'], 'game.latestTitle': ['回到最新', 'Jump to the latest'],
    'game.historyNavigation': ['对局历史导航', 'Match history navigation'],
    'game.earlierEvents': ['查看更早的记录', 'Read earlier records'], 'game.laterEvents': ['查看后续记录', 'Read later records'],
    'game.eventRange': ['{from}–{to} / {total}', '{from}–{to} / {total}'],
    'game.eventRangeLabel': ['显示第 {from}–{to} 条，共 {total} 条记录', 'Showing records {from}–{to} of {total}'],
    'game.thinking': ['正在思考…', 'Thinking…'], 'game.queued': ['等待模型通道…', 'Waiting for a model slot…'],
    'game.speechPending': ['发言准备好后会显示在这里。', 'Speech will appear here when ready.'],
    'game.retrying': ['模型响应异常，正在重试（第 {n} 次）…', 'Retrying the model response · attempt {n}…'],
    'game.speaking': ['✍ 正在发言', 'Speaking'], 'game.deciding': ['正在决策', 'Deciding'], 'game.collectVotes': ['🗳 正在收集投票', 'Collecting votes'],
    'game.elapsed': ['已 {n}s', '{n}s elapsed'], 'game.voteProgress': ['已思考 {done}/{total} · {n}s', '{done}/{total} votes · {n}s elapsed'],
    'game.paused': ['对局已暂停（不是结束）', 'Match paused · not ended'], 'game.quota': ['账户额度已用尽', 'Provider quota exhausted'],
    'game.permission': ['套餐 / 权限受限', 'Provider plan or permission restriction'],
    'game.authTitle': ['模型鉴权失败', 'Model authentication failed'],
    'game.networkTitle': ['模型连接暂不可用', 'Model connection unavailable'],
    'game.unknownPauseTitle': ['暂停原因尚未确认', 'Pause reason not confirmed'],
    'game.quotaHint': ['请先到服务商控制台确认额度或重置时间，再主动继续。不会自动恢复或重复调用。', 'Check your quota or reset time in the provider console, then continue explicitly. No automatic recovery or repeated calls.'],
    'game.permissionHint': ['请检查模型权限、套餐和密钥绑定，再主动继续。调整设置不会自动恢复本局。', 'Check model access, your plan and key binding, then continue explicitly. Changing settings does not resume this match automatically.'],
    'game.authHint': ['请检查完整密钥、接口地址和模型权限，不要把完整密钥贴入日志。修正设置后再继续。', 'Check the full key, endpoint and model access. Do not paste the full key into logs. Fix the settings before continuing.'],
    'game.networkHint': ['检查设备网络与接口可用性后再继续。网络错误不代表额度用尽或密钥无效。', 'Check the device connection and endpoint before continuing. A connection error does not prove exhausted quota or an invalid key.'],
    'game.unknownPauseHint': ['已有对局保留。请查看详情确认原因，不要反复尝试或直接删除存档。', 'The match is retained. Review the details to identify the cause; avoid repeated attempts or deleting the saved match.'],
    'game.pausedResumeConfirm': ['从断点恢复会继续真实对局，并可能产生新的模型费用。未发送发言只作备份，不会自动提交。是否继续？', 'Continuing from the checkpoint may make new paid model calls. Unsent speech is backed up, not automatically submitted. Continue?'],
    'game.resumeCheckOnly': ['检查恢复状态', 'Check recovery status'],
    'game.resumeAwaiting': ['正在确认恢复结果；未再次发送恢复请求。', 'Verifying recovery; no second recovery request was sent.'],
    'game.resumeUnknown': ['恢复结果尚未确认。请先检查状态，不会重复发送恢复请求。', 'Recovery is unconfirmed. Check status first; the recovery request will not be repeated.'],
    'game.stillPaused': ['当前仍暂停。请先处理上方原因；检查状态没有调用模型。', 'Still paused. Address the cause above; checking status made no model call.'],
    'errors.SESSION_RESUME_UNCERTAIN': ['恢复结果尚未确认，请先检查状态。', 'Recovery is unconfirmed. Check status first.'],
    'errors.SESSION_RESUME_INVALID': ['恢复会话发生变化，请重新读取当前对局。', 'The recovery session changed. Read the current match again.'],
    'errors.RESUME_CONTEXT_CHANGED': ['恢复断点已变化，请先检查当前状态。', 'The recovery checkpoint changed. Check the current status first.'],
    'game.storageTitle': ['私密决策存档暂不可用', 'Private decision history unavailable'],
    'game.legacyTitle': ['旧决策需要兼容确认', 'Legacy decisions need compatibility verification'],
    'game.historyTitle': ['决策历史与当前对局不一致', 'Decision history does not match this game'],
    'game.corruptTitle': ['决策存档记录不完整或损坏', 'Decision history contains incomplete or damaged records'],
    'game.storageHint': ['检查设备存储空间与文件权限后重新检查存档。不会清空已有答案或自动重问。', 'Check device storage and file permissions, then recheck the saved history. Existing replies are kept; no automatic replacement requests.'],
    'game.legacyHint': ['已保留旧答案，未发送替代请求。需要旧版本兼容处理；修改模型或密钥不能解决。重新检查未通过时仍会暂停。', 'Old replies are kept; no replacement request was sent. Legacy compatibility handling is needed, not a model or key change. An unsuccessful recheck stays paused.'],
    'game.historyHint': ['已保留存档，未发送替代请求。请先处理存档完整性或规则兼容问题，不要删除原始历史。', 'Saved history is kept; no replacement request was sent. Resolve integrity or rule compatibility first. Do not delete the original history.'],
    'game.retryRecovery': ['重新检查', 'Recheck history'],
    'game.pauseDetails': ['详情与处理建议', 'Details and recovery guidance'],
    'game.historyKept': ['历史已保留，未自动重问。', 'History kept. No automatic replacement request.'],
    'game.pausedHint': ['对局已暂停，请先处理上方提示。', 'Match paused. Review the notice above to continue.'],
    'game.recheckPaused': ['重新检查后仍处于暂停状态，请查看存档处理建议。', 'The recheck is complete, but the match is still paused. Review the recovery guidance.'],
    'game.providerDetails': ['{message}', '{message}'],
    'game.resetAt': ['预计 {time} 重置', 'Expected reset: {time}'], 'game.checkQuota': ['请到服务商控制台确认额度', 'Check your quota in the provider console'],
    'game.progressSaved': ['进度已保存，恢复后从断点继续。', 'Progress saved. Resume from the saved checkpoint.'],
    'game.progressRetained': ['本局已保留。处理原因后可从断点继续。', 'The match is retained. Address the cause before continuing from the checkpoint.'],
    'game.resuming': ['恢复中…', 'Resuming…'], 'game.resumed': ['已从断点继续 ✓', 'Resumed from the checkpoint ✓'],
    'game.resumeFailed': ['恢复失败：{error}', 'Could not resume: {error}'],
    'game.goodWin': ['🎉 好人阵营获胜', 'The good team wins'], 'game.wolfWin': ['🐺 狼人阵营获胜', 'The wolf team wins'],
    'game.draw': ['平局（未分胜负）', 'Draw · no winner'], 'game.stopped': ['对局终止', 'Match ended early'],
    'game.noWolves': ['所有狼人已出局，好人阵营获胜！', 'All wolves have been eliminated. The good team wins.'],
    'game.noGods': ['所有神职出局，狼人屠边成功！', 'All power roles have been eliminated. The wolves win by eliminating a side.'],
    'game.noVillagers': ['所有平民出局，狼人屠边成功！', 'All villagers have been eliminated. The wolves win by eliminating a side.'],
    'game.manualEnd': ['玩家手动终止对局', 'The player ended the match.'], 'game.budgetEnd': ['调用预算已用尽，对局终止', 'The call budget was reached. The match ended early.'],
    'game.resultUnavailable': ['原始结果说明需要翻译。', 'The original result explanation needs a translation.'],
    'game.nightDeaths': ['💀 昨夜有人死去', 'Players died last night'], 'game.peaceful': ['🕯 平安夜', 'A peaceful night'],
    'game.revealedSeat': ['🃏 {seat}号 翻牌', 'Seat {seat} revealed a role'], 'game.duelFlash': ['⚔️ 骑士决斗！', 'Knight duel!'],
    'game.explodeFlash': ['💥 自爆', 'Wolf self-reveal'], 'game.shotFlash': ['🔫 枪响人亡', 'A shot was fired'], 'game.sheriffFlash': ['🎩 警长诞生', 'Sheriff elected'],
    'game.summary': ['🏁 本局总结', 'Match summary'], 'game.result': ['结果', 'Result'], 'game.days': ['天数', 'Days'],
    'game.myRole': ['我的身份', 'My role'], 'game.myScore': ['我的评分', 'My score'], 'game.points': ['{n} 分', '{n} points'],
    'game.alive': ['存活', 'Alive'], 'game.dead': ['💀 已出局', 'Eliminated'], 'game.me': ['我', 'You'],
    'game.scoreDetails': ['我的得分构成', 'My score breakdown'], 'game.rankings': ['🏆 评分排行', 'Score ranking'], 'game.truth': ['🃏 终局真相', 'Final roles'],
    'game.mvp': ['🏆 本局 MVP：{seat}号 {name}（{role}，{score} 分）', 'MVP: Seat {seat} · {name} · {role} · {score} points'],
    'review.displayEdit': ['编辑英文点评副本', 'Edit English review'],
    'review.displayCheck': ['检查译文保存状态', 'Check translation status'],
    'review.displayLabel': ['完整英文点评', 'Complete English review'],
    'review.displayHint': ['英文副本不修改原点评。可手动填写，也可确认费用后请求模型预览。', 'The original review stays unchanged. Enter English yourself, or confirm a model translation preview.'],
    'review.displayPreview': ['翻译预览', 'Translate'],
    'review.displaySave': ['保存译文', 'Save copy'],
    'review.displayReady': ['核对完整正文后保存。', 'Check the full text before saving.'],
    'review.displayLeave': ['关闭阅读？未保存的英文草稿会保留在当前浏览器标签页，不会自动提交。', 'Close the reader? Unsaved English stays in this browser tab and is not submitted automatically.'],
    'review.displayPaidConfirm': ['这会把完整原点评发给当前模型，最多一次请求、20 秒，可能产生费用。结果只作预览，需手动保存。继续？', 'Send the complete original review to your configured model? One request, with a 20-second limit, may incur a charge. The preview is not saved automatically. Continue?'],
    'review.displayInvalid': ['请填写完整英文点评，不含汉字，最多 32000 字符。', 'Enter the complete English review without Chinese characters, up to 32,000 characters.'],
    'review.displaySaving': ['正在保存英文副本…', 'Saving the English copy…'],
    'review.displayTranslating': ['正在请求完整翻译，原点评保持不变…', 'Requesting a complete translation. The original review stays unchanged…'],
    'review.displayPreviewReady': ['预览已准备好，请检查内容后保存。', 'Preview ready. Check the complete text before saving.'],
    'review.displayStale': ['原点评已变化。旧译文保留在编辑框中，确认对应当前点评后再保存。', 'The original review changed. The previous English copy is kept here. Check it against the current review before saving.'],
    'review.displayDraftKept': ['已读取当前版本，未保存的正文保持不变。核对后可保存。', 'Current version loaded. Your unsaved text is kept. Compare it before saving.'],
    'review.displayUnknown': ['保存结果尚未确认，正文已保留。请先检查状态，不会自动重复保存。', 'Saving is unconfirmed. Your text is kept. Check status first; no automatic repeat save.'],
    'review.displayConflict': ['点评或译文版本已变化。正文保留，请重新检查。', 'The review or translation changed. Your text is kept; check the current version again.'],
    'review.displayFailed': ['无法读取或翻译点评。原文和已保存译文未改动；检查连接后重试或手动填写。', 'Could not read or translate the review. The original and saved copy are unchanged. Check the connection and retry, or enter English manually.'],
    'review.displayDiscard': ['放弃尚未保存的英文修改？', 'Discard the unsaved English changes?'],
    'game.coach': ['生成 AI 复盘', 'Generate AI review'], 'game.reviewLoading': ['⏳ 正在生成复盘…', 'Generating the review…'],
    'game.reviewTimeout': ['生成超时了，稍后再点一次查看或重试。', 'The review is taking longer than expected. Check again later.'],
    'game.reviewEmpty': ['复盘生成失败：模型没有返回内容。', 'The model returned no review.'], 'game.reviewFailed': ['复盘生成失败：{error}', 'Review failed: {error}'],
    'game.expLoading': ['🧠 正在读取跨局经验池…', 'Loading cross-match lessons…'],
    'game.expCount': ['经验池有 {n} 条教训：{roles}；下局按角色提供给 AI。', '{n} cross-match lessons: {roles}. Relevant lessons are supplied to each role next match.'],
    'game.expEmpty': ['经验池仍为空。完成真实对局后可积累教训。', 'No lessons yet. Completing real AI matches can build this pool.'],
    'game.expFailed': ['经验池读取失败。', 'Could not load the lesson pool.'],
    'game.taskHint': ['{task}（无时间限制）', '{task} · no time limit'], 'game.idle': ['现在轮不到你操作。轮到你会出现输入框或技能键。', 'Wait for your turn. Your input and available actions will appear here.'],
    'game.finishedHint': ['本局已结算，可查看总结或回到大厅。', 'The match is finished. View the summary or return to the lobby.'],
    'game.viewSummary': ['查看本局总结', 'View summary'], 'game.lobby': ['回到大厅', 'Back to lobby'],
    'game.wolfRound': ['狼队讨论（第 {round}/{total} 轮）：可插话 / 加一轮 / 提前结束', 'Wolf discussion · round {round}/{total} · interject, add a round or finish early'],
    'game.interjectPlaceholder': ['插话给狼队队友…（可留空）', 'Message your wolf teammates…'], 'game.interject': ['插话', 'Interject'], 'game.extraRound': ['+1 轮', '+1 round'],
    'game.endTalk': ['结束讨论', 'End discussion'], 'game.speechPlaceholder': ['输入你的发言…', 'Enter your speech…'], 'game.lastwordsPlaceholder': ['留下你的遗言…', 'Leave your last words…'],
    'game.send': ['发送发言', 'Send speech'], 'game.lastwords': ['留下遗言', 'Leave last words'], 'game.skipRound': ['跳过本轮', 'Skip this round'],
    'game.explode': ['自爆', 'Self-reveal'], 'game.withdraw': ['退水', 'Withdraw'], 'game.duel': ['决斗', 'Duel'],
    'game.explodeSelected': ['已勾选自爆：发送后公开狼人身份并进入黑夜', 'Self-reveal selected: sending reveals your wolf role and ends the day.'],
    'game.explodeCancelled': ['已取消自爆', 'Self-reveal cancelled'], 'game.withdrawSelected': ['已选择退水：发送后退出竞选', 'Withdrawal selected: sending withdraws you from the election.'],
    'game.withdrawCancelled': ['已取消退水', 'Withdrawal cancelled'], 'game.pickExplode': ['选择自爆要带走的玩家', 'Choose the player to eliminate with your self-reveal'],
    'game.pickPlayers': ['到「玩家」页点选目标座位', 'Open Players and tap a legal target'], 'game.pickPoison': ['到「玩家」页选择毒药目标（可选自己）', 'Open Players and choose a poison target · you may select yourself'],
    'game.needTarget': ['请先到「玩家」页选择{noun}。{skip}', 'Choose {noun} in Players first. {skip}'], 'game.skipHint': ['要放弃本次行动请点「{action}」。', 'To skip, choose “{action}”.'],
    'game.selected': ['已选', 'Selected'], 'game.notSelected': ['未选择', 'Not selected'], 'game.goPlayers': ['选择玩家', 'Choose player'],
    'game.targetIllegal': ['{seat}号不在可选范围内', 'Seat {seat} is not a legal target'],
    'game.antidote': ['解药救 {seat} 号', 'Save Seat {seat}'], 'game.antidoteUnavailable': ['解药不可用', 'Antidote unavailable'], 'game.used': ['已用过', 'Already used'],
    'game.noVictim': ['今夜无人被刀', 'No wolf victim tonight'], 'game.poison': ['用毒', 'Poison'], 'game.poisonUnavailable': ['毒药不可用', 'Poison unavailable'],
    'game.skip': ['空过', 'Skip'], 'game.run': ['上警', 'Run for Sheriff'], 'game.noRun': ['不上警', 'Do not run'], 'game.cw': ['顺时针 →', 'Clockwise →'], 'game.ccw': ['逆时针 ←', 'Counterclockwise ←'],
    'game.unknownTask': ['未知任务：{task}', 'Unsupported task: {task}'], 'game.offline': ['当前离线：网络恢复后再提交', 'You are offline. Reconnect before submitting.'],
    'game.actionConflict': ['任务已刷新{kept}，请确认后再提交。', 'The task was refreshed{kept}. Review it before submitting again.'], 'game.inputKept': ['，输入已保留', '; your input was kept'],
    'game.actionUnknown': ['网络结果不明，已收到最新状态，请确认后再提交。', 'The network result is unknown. Latest state received; review it before sending again.'], 'game.sent': ['已发送 ✓', 'Sent ✓'],
    'game.actionUnverified': ['结果仍未确认，当前任务也未同步成功。输入暂留，先重新查询；不会自动重发。', 'The result and current task are still unconfirmed. Your input is kept. Recheck state first; nothing is resent automatically.'],
    'game.syncNeeded': ['状态未确认，操作已暂停。', 'State unconfirmed. Actions paused.'],
    'game.syncChecking': ['正在核对当前状态…', 'Checking current state…'], 'game.recheck': ['重新查询', 'Recheck state'],
    'game.pullFailed': ['拉取失败：{error}', 'Could not read match state: {error}'],
    'game.streamInterrupted': ['⚠ 推送中断，已切换为轮询', '⚠ Live updates interrupted. Checking by polling.'],
    'game.streamSilent': ['⚠ 推送无响应，已切换为轮询', '⚠ Live updates timed out. Checking by polling.'],
    'errors.ACTION_SYNC_REQUIRED': ['先重新查询当前状态，再确认是否提交。', 'Recheck current state before confirming another action.'],
    'errors.ACTION_CONTEXT_CHANGED': ['原对局或页面已变化，不会向其他对局提交。', 'The original match or page changed. Nothing will be sent to another match.'],
    'errors.ACTION_BUSY': ['正在提交，请等待确认。', 'An action is being submitted. Wait for confirmation.'],
    'errors.VIEW_RESPONSE_STALE': ['未收到匹配当前对局的新视图，请重新查询。', 'No fresh view for the current match was received. Recheck state.'],
    'errors.VIEW_REBASE_INVALID': ['未取得完整的授权视图，仍保留原输入。请重新检查。', 'A complete authorized view was not received. Your input is kept; recheck state.'],
    'errors.ACTION_VIEW_CHANGED': ['操作面板属于旧状态，请使用重新检查后的面板。', 'This action belongs to the old state. Use the refreshed action panel.'],
    'errors.VIEW_INPUT_BACKUP_FULL': ['输入备份空间已满。请先复制当前输入并处理已有备份，再重新检查；当前输入未删除。', 'Input backup capacity is full. Copy your current input and review existing backups before rechecking. Current input was not deleted.'],
    'game.recoveredInput': ['未发送的输入备份', 'Saved unsent input'],
    'game.recoveredInputHint': ['仅供查看；未自动提交，也不会填入其他轮次。已选目标已清除，请重新确认。', 'For reference only: not automatically submitted or inserted into another turn. Selected targets were cleared; choose again.'],
    'game.discardRecoveredInput': ['删除这些输入备份', 'Delete input backups'],
    'game.discardRecoveredConfirm': ['只删除此对局此座位的输入备份，不影响已发送的对局记录。确定删除？', 'Delete input backups for this seat in this match only? Sent match records are not affected.'],
    'game.recoveredMemoryOnly': ['设备暂时无法保存备份，仅在当前页面保留。请在离开前复制。', 'Storage is unavailable. This backup is kept only on this page; copy it before leaving.'],
    'game.duelPrompt': ['骑士决斗：狼人出局入夜，好人则你谢罪。请输入座位号：{seats}', 'Knight duel: a wolf is eliminated and night begins; otherwise you die. Enter a seat: {seats}'],
    'game.duelConfirm': ['确定决斗 {seat} 号吗？', 'Duel Seat {seat}?'], 'game.duelQueued': ['决斗已提交，当前发言结束后生效…', 'Duel queued. It takes effect after the current speech…'],
    'game.explodePrompt': ['白狼王自爆将带走一人。请输入座位号：{seats}', 'White Wolf King self-reveal eliminates one player. Enter a seat: {seats}'],
    'game.explodeConfirm': ['确定自爆？将公开狼人身份，在当前发言结束后入夜。', 'Reveal your wolf role? Night begins after the current speech.'],
    'game.explodeQueued': ['自爆已提交，当前发言结束后生效{target}…', 'Self-reveal queued. It takes effect after the current speech{target}…'],
    'game.explodeTarget': ['（带走 {seat} 号）', ' · eliminates Seat {seat}'],
    'game.waitPhase': ['{phase}进行中…', '{phase} in progress…'], 'game.waitStep': ['🌙 夜晚 · {step} {index}/{total} · AI 行动中…', 'Night · {step} {index}/{total} · AI acting…'],
    'game.teamList': ['🔒 狼队：{seats}', 'Wolf teammates: {seats}'], 'game.noteSummary': ['🏷 我的私人笔记摘要（AI 看不到）', 'My private note summary · hidden from AI'],
    'game.endDone': ['对局已终止，全场亮牌 ✓', 'Match ended. All roles revealed ✓'],
    'game.leaveTitle': ['返回大厅？', 'Return to the lobby?'], 'game.leaveHint': ['对局仍保留，可从大厅继续。返回不会结束本局；未发送的发言会保留为草稿，不会自动提交。', 'Your match is kept and can be resumed from the lobby. Returning does not end it. Unsent speech is kept as a draft, never sent automatically.'],
    'game.stayInMatch': ['留在对局', 'Stay in match'],
    'game.endedLeaveHint': ['本局已结束。可以返回大厅，或留在这里回看。', 'This match has ended. Return to the lobby or keep viewing it.'],
    'game.leaveDraftFailed': ['发言草稿未能备份，暂未返回。请先复制发言，再清空输入框或留在本局。', 'Your speech draft could not be backed up, so you have not left. Copy your speech, then clear the input or stay in this match.'],
    'game.endConfirm': ['结束后不可恢复，将结算并公开全部身份。确定结束吗？', 'Ending is permanent: the match is settled and all roles revealed. End it?'],
    'game.confirmEnd': ['确定结束', 'End match'], 'game.matchId': ['对局', 'Match'], 'game.progress': ['进度', 'Progress'], 'game.aliveCount': ['{n} 人', '{n} players'],
    'game.myCardAction': ['查看我的身份牌', 'View my role card'], 'game.connectionAction': ['模型与连接', 'Model & connection'], 'game.menuScope': ['模型设置为本机共享；本局使用开局时的配置。修改用于后续对局，返回仍可继续本局。', 'Model settings are shared on this device. This match uses its starting configuration; changes apply to later matches. You can return to this match.'],
    'game.ownerTitle': ['本局归属档案', 'This match’s owner'],
    'game.foreignOwner': ['本局归属该档案；笔记与战绩仍记入原档案，不随当前浏览档案改变。', 'This match belongs to this player. Notes and results stay with the original owner, not the player currently browsing.'],
    'game.aliveLabel': ['存活', 'Alive'], 'game.aliveTitle': ['存活人数', 'Living players'],
    'game.phaseAria': ['当前对局阶段', 'Current match phase'], 'game.seatView': ['座位视图切换', 'Seat view'],
    'game.ring': ['圆桌', 'Round table'], 'game.list': ['列表', 'List'], 'game.seatsAria': ['座位列表', 'Player seats'],
    'game.closeSeats': ['关闭玩家列表', 'Close player seats'], 'game.notesCount': ['私人笔记（{n} 个座位）', 'Private notes · {n} seats'],
    'game.editNoteTitle': ['编辑私人笔记（AI 看不到）', 'Edit private notes · hidden from AI'],
    'game.seatNote': ['{seat}号私人笔记', 'Private notes · Seat {seat}'],
    'game.sheriff': ['👑 警长', 'Sheriff'], 'game.lostVote': ['🚫 失去投票权', 'Cannot vote'], 'game.acting': ['正在行动…', 'Acting…'],
    'game.pickTargetTitle': ['点击选为目标', 'Select as target'], 'game.youSuffix': ['（你）', ' (You)'],
    'game.seatOnly': ['{seat}号', 'Seat {seat}'], 'game.abstain': ['弃票', 'Abstain'],
    'game.inspectAction': ['检视卡牌', 'Inspect card'], 'game.taskAction': ['查看任务', 'View my task'], 'game.strategyAction': ['查看策略卡', 'View strategies'],
    'game.taskTitle': ['你的任务', 'Your task'], 'game.taskTip': ['策略参考提供打法思路，可根据场上信息灵活调整。', 'Strategies offer ideas. Adapt them to the information available in this match.'],
    'game.winWolfSide': ['🐺 狼阵营目标：让所有神职或所有平民出局。', 'Wolf objective: eliminate every power role or every villager.'],
    'game.winWolfAll': ['🐺 狼阵营目标：让所有好人出局。', 'Wolf objective: eliminate every good player.'],
    'game.winGood': ['🌱 好人阵营目标：让所有狼人出局。', 'Good objective: eliminate every wolf.'],
    'game.winBond': ['你的胜负阵营随首夜绑定对象；以本局结算规则为准。', 'Your winning team follows your first-night bond. This match’s result rules apply.'],
    'game.strategyTitle': ['{role} · 策略参考', '{role} · strategies'], 'game.strategyIntro': ['以下打法供参考，可灵活应变，不必照搬。', 'Use these ideas as references, not a fixed script.'],
    'game.strategyEmpty': ['暂无策略卡。', 'No strategies available.'],
    'game.godView': ['上帝视角', 'God view'], 'game.godSwitch': ['上帝视角（当前{status}）', 'God view · {status}'],
    'game.menuTitle': ['对局菜单', 'Match menu'], 'game.godWarning': ['上帝视角会显示隐藏信息并向 AI 注入裁判信息，仅用于调试，不是普通观战。', 'God view reveals hidden information and supplies referee information to the AI. It is for debugging, not ordinary spectating.'],
    'game.on': ['开', 'On'], 'game.off': ['关', 'Off'], 'game.confirm': ['确认', 'Confirm'],
    'notes.heading': ['私人笔记', 'Private notes'],
    'game.menuMobile': ['手机端页面', 'Mobile page'], 'game.awaitTurn': ['⏳ 轮到你了（无时间限制，想好再发）', 'Your turn · take your time before confirming'],
    'game.extraRoundTotal': ['+1 轮（当前 {n} 轮）', '+1 round · {n} rounds now'],
    'game.explodeCheck': ['自爆（公开狼身份，立即天黑）', 'Self-reveal · reveal your wolf role and end the day'],
    'game.withdrawCheck': ['退水（退出竞选）', 'Withdraw from the election'],
    'game.witchHint': ['⏳ 女巫用药（每晚限一瓶）', 'Witch potions · at most one per night'],
    'game.antidoteAction': ['用解药救 {seat} 号', 'Use antidote on Seat {seat}'], 'game.poisonChoice': ['或选择毒杀：', 'Or choose a poison target:'],
    'game.selfSaveForbidden': ['本局规则不允许自救', 'Self-save is not allowed in this match'],
    'game.poisonAction': ['使用毒药', 'Use poison'], 'game.noPotions': ['空过（都不用）', 'Use neither potion'],
    'game.runAction': ['上警', 'Run for Sheriff'],
    'game.clockwise': ['顺时针', 'Clockwise'], 'game.counterclockwise': ['逆时针', 'Counterclockwise'],
    'game.confirmInfo': ['已知悉', 'Understood'],
    'game.gravediggerExileResult': ['昨日放逐验尸结果：{msg}', 'Previous day exile result: {msg}'],
    'game.gravediggerNoneExiled': ['昨日无玩家被放逐出局', 'No player was exiled yesterday'],
    'game.gravediggerWolf': ['🐺 狼人阵营', '🐺 Werewolf faction'],
    'game.gravediggerGood': ['✅ 好人阵营', '✅ Good faction'],
    'game.gravediggerExileTarget': ['{target} 为 {faction}', '{target} was {faction}'],
    'game.discardBadge': ['撕毁警徽', 'Discard badge'], 'game.unsupportedTask': ['此任务暂不支持，请重新查询对局。', 'This task is unsupported. Recheck match state.'],
    'game.pickNeeded': ['请先点一个座位选出{target}', 'Select {target} first'],
    'game.pickOrNone': ['请先选择{target}，或明确点击「{none}」', 'Select {target}, or explicitly choose “{none}”'],
    'game.interjectEmpty': ['插话内容不能为空', 'Enter a message before interjecting'],
    'game.targetPoison': ['毒杀目标', 'a poison target'], 'game.targetExplode': ['自爆要带走的目标', 'a self-reveal elimination target'],
    'game.thinkingChars': ['思考 {n} 字', '{n} reasoning characters'], 'game.textChars': ['{n} 字', '{n} characters'],
    'game.errorNotice': ['对局异常：{error}', 'Match error: {error}'],
    'game.connected': ['实时推送已连接（对局自动保存于服务端）', 'Live updates connected · match autosaved on the server'],
    'game.pollFallback': ['⚠️ 实时推送不可用，已转为轮询，每 30 秒尝试重连。', 'Live updates unavailable. Polling instead; retrying the connection every 30 seconds.'],
    'game.connecting': ['正在连接实时推送…', 'Connecting live updates…'],
    'game.debugOriginal': ['调试原文暂无英文展示；未改变原始提示词或日志。', 'This debug source has no English display yet. Original prompts and logs are unchanged.'],
    'game.debugHeader': ['座位 {seat} · 轮次 {turns} · 上下文消息数 {n}', 'Seat {seat} · turns {turns} · context messages {n}'],
    'game.submitting': ['正在提交，请等待结果…', 'Submitting · wait for confirmation…'],
    'game.retryAction': ['重试', 'Retry'],
    'review.title': ['结算', 'Result'], 'review.regenerate': ['重新生成点评', 'Regenerate review'],
    'review.usage': ['本局 AI 用量', 'AI usage'], 'review.usageSummary': ['{calls} 次调用 · 输入 {input} · 缓存 {cached} · 输出 {output}', '{calls} calls · input {input} · cached {cached} · output {output}'],
    'review.endKind': ['结束方式', 'Match ending'], 'review.natural': ['自然结束（达成胜利条件）', 'Natural finish · victory condition met'],
    'review.early': ['提前终止（不计正式胜败）', 'Ended early · not a formal win or loss'],
    'review.type': ['局别', 'Match type'], 'review.practice': ['试玩（不调用模型，不计正式战绩）', 'Practice · no model calls or formal result'],
    'review.real': ['真实 AI 对局', 'Real AI match'], 'review.spectating': ['观战（不参与胜负）', 'Spectating · no personal win or loss'],
    'review.undetermined': ['阵营或结果不可判定', 'Team or result undetermined'],
    'review.won': ['获胜', 'Won'], 'review.lost': ['落败', 'Lost'],
    'review.more': ['展开复盘详情：全员信息、时间线、笔记与点评', 'Review details: players, timeline, notes and coaching'],
    'review.allPlayers': ['全员信息', 'All players'], 'review.seat': ['座位', 'Seat'], 'review.name': ['昵称', 'Name'],
    'review.role': ['身份', 'Role'], 'review.state': ['状态', 'Status'], 'review.score': ['得分', 'Score'],
    'review.timeline': ['回看完整时间线', 'Read the timeline'], 'review.coaching': ['AI 复盘', 'AI review'],
    'review.paidHint': ['使用当前配置的模型，可能计费。点评会存档，重复打开不会自动重新生成。', 'Uses the configured model and may incur a charge. The review is saved; reopening does not regenerate it automatically.'],
    'review.ruleTag': ['规则点评，未使用 AI。{reason}', 'Rule-based review; no AI used. {reason}'],
    'review.aiTag': ['由 AI 生成，请结合本局记录判断。', 'Generated by AI. Check its advice against the match record.'],
    'review.requested': ['🎓 已请求教练点评，完成后显示在下方。', 'Review requested. It will appear below when ready.'],
    'review.mockReason': ['本局是试玩，未调用模型。', 'This is a practice match. No model was called.'],
    'review.ruleAction': ['生成规则复盘', 'Generate rule-based review'],
    'review.summaryTitle': ['对局复盘', 'Match review'],
    'review.savedAction': ['查看已保存点评', 'Read saved review'],
    'review.savedHint': ['只读取已保存点评，不会生成新点评或调用模型。', 'Reads the saved review only. No new review or model call is made.'],
    'review.rebuiltHint': ['旧规则点评根据已保存的对局事实重新排版；不是 AI 翻译，原文未修改。', 'This old rule review was reformatted from saved match facts, not translated by AI. The original is unchanged.'],
    'review.noneSaved': ['本局没有已保存点评；历史回看不会自动生成。', 'No review was saved for this match. History does not generate one automatically.'],
    'review.noneCurrent': ['本局尚未生成点评，可使用下方按钮生成。', 'No review has been generated yet. Use the button below to request one.'],
    'review.readFailed': ['点评状态读取失败。请重新检查；不会自动再次生成。', 'Could not read the review status. Check again; no new review is generated automatically.'],
    'review.checkStatus': ['重新检查状态', 'Check status again'],
    'review.issueTitle': ['点评记录需要检查', 'Review record needs attention'],
    'review.issueStatus': ['任务状态尚未核实；这里只检查记录。', 'Task status is unverified. Only the records are checked here.'],
    'review.issueCorrupt': ['点评任务记录损坏或不完整，无法确认这次请求的结果。', 'The review task record is damaged or incomplete. This request’s result cannot be verified.'],
    'review.issueUnavailable': ['点评任务记录暂时无法读取；这不证明文件损坏或模型调用失败。', 'The review task record cannot be read right now. This does not prove file corruption or a failed model call.'],
    'review.issueChanged': ['点评任务与当前对局记录不一致，不能把旧任务当作本局结果。', 'The review task does not match the current match record. Its result cannot be accepted for this match.'],
    'review.issueGuidance': ['保留原记录，不要删除后重新生成；原请求可能已计费。读取已存档点评和检查状态均不会调用模型。', 'Keep the original records; do not delete them to regenerate. The original request may have been charged. Reading archived reviews and checking status make no model calls.'],
    'review.issueStorageGuide': ['检查存储空间和应用存储权限，再重新检查状态。', 'Check free space and app storage permissions, then check status again.'],
    'review.issueBackupGuide': ['如有本机数据目录的完整备份，可恢复后再检查；普通档案导入不恢复在途点评任务。没有完整备份时，请保留原文件待修复。', 'If you have a complete backup of the local app data directory, restore it before checking again. Ordinary profile imports do not restore in-flight review tasks. Without a complete backup, retain the original files for repair.'],
    'review.archiveAction': ['查看存档中已完成的点评', 'Read the completed review in the archive'],
    'review.archiveDisclaimer': ['这是经对局事实核对的已存档点评，不代表本次异常任务已完成；原记录未修改。', 'This is a saved review checked against the match facts. It does not confirm completion of the affected task. Original records are unchanged.'],
    'review.saving': ['点评已生成，正在保存。暂时请勿关闭软件。', 'Review generated; saving now. Keep the app open for now.'],
    'review.memoryOnly': ['点评只在本次运行中，保存失败。请回本局重试保存；不会再次调用模型。', 'This review is in memory only: saving failed. Return to this match and retry saving; no new model call is made.'],
    'review.saveFailed': ['点评已生成，但保存失败，仅保留在本次运行中。请重试保存；不会再次调用模型。', 'Review generated but saving failed. It is in memory only. Retry saving; no new model call is made.'],
    'review.recoverySaved': ['点评已保存在本机恢复记录中，重启后仍可读取。对局存档同步尚未完成；读取不会再次调用模型。', 'Review saved locally and readable after restart. Match archive sync is pending; reading makes no new model call.'],
    'review.interrupted': ['点评因服务重启而中断。原请求可能已计费，结果尚未确认；不会自动重试。', 'Review interrupted by a service restart. The original request may already have been charged; its result is unknown. No automatic retry.'],
    'review.interruptedMock': ['试玩点评因服务重启而中断。没有调用模型，可以按需重新生成规则点评。', 'Practice review interrupted by a service restart. No model was called. You can generate another rule-based review when ready.'],
    'review.retryInterrupted': ['重新生成点评', 'Generate a new review'],
    'review.retryConfirm': ['原请求可能已经计费，且结果无法确认。重新生成可能再次计费，确定继续吗？', 'The original request may already have been charged and its result is unknown. Generating another review may incur a new charge. Continue?'],
    'review.retryMockConfirm': ['试玩点评已中断。重新生成规则点评，不调用模型，是否继续？', 'The practice review was interrupted. Generate another rule-based review without calling a model?'],
    'review.previousSaved': ['上一次已保存点评', 'Earlier saved review'],
    'review.retrySave': ['重试保存点评', 'Retry saving review'],
    'review.syncArchive': ['同步到对局存档', 'Sync to match archive'],
    'review.syncUnknown': ['同步状态暂不确定。点评原文仍保留；请先检查状态，不会调用模型。', 'Archive sync status is uncertain. Your review is retained; check status first. No model call is made.'],
    'review.regenerateConfirm': ['重新生成会再次调用模型，可能产生新的费用。确定继续吗？', 'Generating another review calls the model again and may incur a new charge. Continue?'],
    'history.heading': ['对局历史', 'Match history'],
    'history.idDetails': ['对局编号', 'Match ID'],
    'history.copyId': ['复制编号', 'Copy ID'],
    'history.idCopied': ['编号已复制', 'ID copied'],
    'history.copyFailed': ['未能自动复制，请选择下方编号手动复制。', 'Automatic copy failed. Select the ID below to copy it manually.'],
    'review.providerReason': ['AI 点评失败，以下为规则点评。请检查连接或模型输出；没有自动重试。', 'AI coaching failed. This is a rule-based review; check the connection or model output. No automatic retry was made.'],
    'notes.recorded': ['记录于第{day}天 · {phase}', 'Recorded on Day {day} · {phase}'],
    'notes.drawerHint': ['私人推理按对局与档案保存，AI 看不到；推测与公开身份分别展示。', 'Private deductions are saved for this match and its owner, hidden from AI. Guesses and system-revealed roles stay separate.'],
    'notes.undoHint': ['可撤销回修改前的内容', 'You can restore the previous note'],
    'notes.loading': ['私人笔记加载中…', 'Loading private notes…'], 'notes.noGame': ['对局尚未开始，还没有可标注的座位。', 'Start a match to take notes on its seats.'],
    'notes.empty': ['还没有笔记。点任意座位开始记录；这是你的推理，AI 看不到。', 'Tap a seat to start. These are your private deductions; the AI cannot see them.'],
    'notes.title': ['{seat}号的私人笔记', 'Private notes · Seat {seat}'], 'notes.intro': ['{name} · 这是你的推理笔记，AI 看不到；只有系统公开的身份才是真身。', '{name} · Your private deductions, hidden from the AI. Only a system-revealed role is confirmed.'],
    'notes.leanTitle': ['倾向判断', 'My assessment'], 'notes.lean.neutral': ['待观察', 'Undecided'], 'notes.lean.lean_good': ['偏好好人', 'Leans good'], 'notes.lean.lean_wolf': ['偏狼', 'Leans wolf'],
    'notes.lean.third_party': ['第三方可能', 'Possible third party'], 'notes.lean.wolf': ['狼', 'Wolf'], 'notes.lean.good': ['好人', 'Good'],
    'notes.conf.low': ['低把握', 'Low confidence'], 'notes.conf.medium': ['中把握', 'Medium confidence'], 'notes.conf.high': ['高把握', 'High confidence'],
    'notes.candidates': ['候选身份（最多{n}个）', 'Candidate roles · up to {n}'], 'notes.candidateFull': ['候选已满，请先取消一个身份。', 'Remove a candidate before adding another.'],
    'notes.claimTitle': ['自称身份（TA声称的，不等于你相信）', 'Their claimed role · not confirmed'], 'notes.noClaim': ['未声称', 'No claim'],
    'notes.noteLabel': ['笔记（最多{n}字）', 'Note · up to {n} characters'], 'notes.placeholder': ['例：查杀方向存疑，依据第12条发言', 'Example: the accusation needs checking against event 12.'],
    'notes.evidence': ['依据事件序号（选填）', 'Evidence event number · optional'],
    'notes.eventRef': ['事件 #{n}', 'Event #{n}'],
    'notes.save': ['保存笔记', 'Save note'], 'notes.saving': ['保存中…', 'Saving…'], 'notes.clear': ['清除笔记', 'Clear note'], 'notes.clearing': ['清除中…', 'Clearing…'],
    'notes.closeDraft': ['关闭而不保存？草稿仍保留在本机，可回到本局继续编辑。', 'Close without saving? Your draft is kept on this device for this match.'],
    'notes.busy': ['正在保存，请等待结果后再关闭或切换。', 'Wait for the current save before closing or switching.'],
    'notes.saveFailed': ['保存失败：{error}。草稿仍保留。', 'Could not save: {error}. Your draft is kept.'], 'notes.clearFailed': ['清除失败：{error}。笔记仍保留。', 'Could not clear: {error}. Your note is kept.'],
    'notes.storageFailed': ['无法保存本机草稿，请保持编辑器打开，恢复存储后再试。', 'Draft storage is unavailable. Keep the editor open and retry when storage is available.'],
    'notes.originalOnly': ['原文尚无英文译文。原文已保留，不会被空输入覆盖；切换中文后可编辑。', 'This original has no English translation yet. It is preserved and will not be replaced by an empty field. Switch to Chinese to edit it.'],
    'notes.originalPlaceholder': ['原文已保留', 'Original preserved · translation needed'], 'notes.editChinese': ['切换中文编辑原文', 'Edit original in Chinese'],
    'notes.system': ['系统公开：{role}', 'System role: {role}'], 'notes.unknown': ['未公开', 'Unrevealed'], 'notes.claim': ['自称：{role}', 'Claim: {role}'],
    'notes.ownRole': ['我的已揭示身份：{role}', 'My revealed role: {role}'],
    'notes.guess': ['我的推测：{roles}', 'My candidates: {roles}'], 'notes.noGuess': ['未记录候选', 'No candidates'], 'notes.hasNote': ['有笔记', 'Has a note'],
    'notes.noNote': ['未记录 · 点此写笔记', 'No note · tap to write'], 'notes.edit': ['编辑 ›', 'Edit ›'], 'notes.changed': ['{seat}号刚被修改', 'Seat {seat} was changed'],
    'notes.undo': ['撤销笔记修改', 'Undo note change'], 'notes.undoFailed': ['撤销失败：{error}。可重试。', 'Could not undo: {error}. You can retry.'],
    'notes.undoConflict': ['此座位已被另一个窗口修改，未覆盖它。请先查看最新笔记。', 'Another window changed this seat. It was not overwritten. Review the latest note first.'],
    'notes.clearConflict': ['此座位已被另一个窗口修改，未删除它。请查看最新笔记后再决定。', 'Another window changed this seat. It was not deleted. Review the latest note before clearing.'],
    'notes.conflictTitle': ['笔记版本冲突', 'Note conflict'], 'notes.conflictHint': ['⚠ 另一个窗口更新了笔记。先载入并查看最新版本，再决定是否用我的修改替换此座位，或保留服务端版本；其他座位不变。', 'Another window updated the notes. Review the latest version before replacing this seat with your changes, or keep the saved version. Other seats are unchanged.'],
    'notes.reviewLatest': ['载入并查看最新笔记', 'Load latest & review'], 'notes.savedPreview': ['已保存版本', 'Saved version'], 'notes.yourPreview': ['我的待保存版本', 'My draft'],
    'notes.previewUpdated': ['这个座位又被修改了，已刷新预览。请再次确认后再替换。', 'This seat changed again. The preview was refreshed. Review it before confirming replacement.'],
    'notes.useMine': ['载入最新并用我的修改替换此座位', 'Load latest & use my changes'], 'notes.keepSaved': ['放弃草稿，保留已保存版本', 'Discard draft & keep saved'],
    'notes.mergeFailed': ['仍未能保存，请保留草稿后重试。', 'Could not save the merge. Keep your draft and retry.'],
    'notes.legacyTitle': ['旧标记待确认', 'Review legacy markers'], 'notes.legacyHint': ['这些旧标记无法自动并入已满的候选与备注。旧数据仍保留在本机，请编辑并入或明确丢弃。', 'These legacy markers did not fit the saved candidates and note. They remain on this device. Edit to include them or explicitly discard them.'],
    'notes.legacySeat': ['{seat}号 · 旧标记：{role}', 'Seat {seat} · legacy marker: {role}'], 'notes.legacyEdit': ['编辑并入', 'Edit to include'], 'notes.legacyDrop': ['丢弃旧标记', 'Discard marker'],
    'notes.legacyDropConfirm': ['明确丢弃{seat}号的旧标记？这不会删除服务端笔记。', 'Discard the legacy marker for Seat {seat}? The saved note is not deleted.'],
    'notes.legacyInEditor': ['待合并旧标记：{role}。保存时若已加入候选或自称，才清除此旧记录；否则继续保留。', 'Legacy marker: {role}. It is resolved only when included in a saved candidate or claim; otherwise it remains pending.'],
    'notes.legacyKept': ['旧标记仍待确认，已保留在本机。', 'The legacy marker is still pending and kept on this device.'],
    'notes.legacyLocalTitle': ['标记{seat}号', 'Local marker · Seat {seat}'], 'notes.legacyLocalHint': ['本局的私人笔记服务不可用，只能保存本机旧格式身份标记，AI看不到。新开有归属的对局可使用完整笔记。', 'Private notes are unavailable for this match. Only a local legacy role marker can be saved, hidden from the AI. A new owned match supports full notes.'],
    'notes.legacyClear': ['清除本机标记', 'Clear local marker'],
  });
  function dictionary(locale) { return Object.fromEntries(Object.entries(COPY).map(([key, values]) => [key, values[en(locale) ? 1 : 0]])); }
  function t(locale, key, vars = {}) {
    const line = COPY[key]?.[en(locale) ? 1 : 0];
    if (!line) throw new Error(`Missing game translation: ${key}`);
    return line.replace(/\{(\w+)\}/g, (_, name) => String(vars[name] ?? ''));
  }
  const ROLE_SHORT_EN = Object.freeze({
    villager: 'No special ability. Use reasoning and speeches to help the good team win.',
    wolf: 'Attack one player each night with your team. A daytime self-reveal ends the day.',
    wolfking: 'A wolf with a final shot after eligible deaths; poison and an ordinary self-reveal do not permit the shot.',
    whitewolfking: 'Only a daytime self-reveal can eliminate another player. Other deaths do not activate this ability.',
    seer: 'Check one player each night and privately learn whether they register as wolf or good.',
    witch: 'One antidote saves the wolf victim; one poison eliminates a player. At most one potion per night.',
    hunter: 'An eligible attack, exile or shot death allows a final shot. Poison prevents it. You may decline to shoot.',
    guard: 'Protect one player from wolf attacks each night, including yourself. Repeat targets follow the match rules; protection does not stop poison.',
    idiot: 'Reveal your role to survive your first exile. You can keep speaking but lose your vote.',
    knight: 'Duel during the day outside the Sheriff election. A wolf target dies and night begins; a good target makes you die instead.',
    dreamer: 'Choose another player nightly. The dreamwalker resists attack and poison; two consecutive dreams kill them. Your night death also kills that night’s dreamwalker.',
    wolfbeauty: 'Charm a non-teammate each night. Your elimination can eliminate the charmed player; a Knight duel breaks the charm. You cannot self-reveal.',
    crow: 'Curse another player to add exile votes the next day. Vote weight and repeat-target restrictions follow this match’s rules.',
    hiddenwolf: 'You know the wolves, but they do not know you. Checks register good; no self-reveal. Taking over the attack follows this match’s rules.',
    admirer: 'Privately choose a player on the first night. Your winning team follows that player for the match; checks always register you as good.',
    gargoyle: 'Check one player’s exact role each night. You do not know wolves at start and cannot self-reveal. You take over the attack when ordinary wolves die.',
    gravedigger: 'From Night 2, privately learn whether the previous day’s exiled player was good or wolf.',
  });
  const NIGHT_EN = Object.freeze({ admirer: 'Admirer, choose your bond', gravedigger: 'Gravedigger, learn the previous day’s exile result', guard: 'Guard, choose protection', dreamer: 'Dreamer, choose a dreamwalker', gargoyle: 'Gargoyle, check a player’s exact role', wolfbeauty: 'Wolf Beauty, choose a charm', crow: 'Crow, choose a curse', wolf: 'Wolves, discuss and attack', seer: 'Seer, check a player', witch: 'Witch, choose potions' });
  const CAUSE_EN = Object.freeze({ wolf_kill: 'wolf attack', poison: 'poison', vote_out: 'exile', shot: 'shot', explode_self: 'self-reveal', explode_target: 'eliminated by self-reveal', dream: 'consecutive dreams', dream_follow: 'Dreamer’s death', charm_follow: 'charm bond', duel_win: 'Knight duel', duel_fail: 'failed duel' });
  const TASK_EN = Object.freeze({ speech: 'Your speech', pk_speech: 'Runoff speech', lastwords: 'Your last words', sheriff_speech: 'Sheriff campaign speech', night_guard: 'Guard protection', wolf_kill: 'Wolf attack vote', seer_check: 'Seer check', sheriff_vote: 'Sheriff election vote', vote: 'Secret exile vote', pk_vote: 'Runoff vote', wolf_say: 'Your wolf discussion turn · skipping allowed', wolf_propose: 'Wolf discussion', shoot: 'Final shot', badge_pass: 'Transfer or discard the badge', direction: 'Choose speaking direction', sheriff_run: 'Run for Sheriff?', witch: 'Witch potions', night_dream: 'Choose a dreamwalker', wolfbeauty_charm: 'Choose a charm target', crow_curse: 'Choose a curse target', admirer_crush: 'Choose your bond', gargoyle_check: 'Gargoyle check', gravedigger_confirm: 'Gravedigger check result' });
  const TARGET_EN = Object.freeze({ night_guard: ['Protect', 'No protection', 'a protection target'], night_dream: ['Dream', null, 'a dreamwalker'], wolfbeauty_charm: ['Charm', null, 'a charm target'], crow_curse: ['Curse', null, 'a curse target'], admirer_crush: ['Choose bond', null, 'a bond target'], wolf_kill: ['Attack vote', 'No attack', 'an attack target'], seer_check: ['Check', null, 'a check target'], vote: ['Vote', 'Abstain', 'a vote target'], pk_vote: ['Vote', 'Abstain', 'a vote target'], sheriff_vote: ['Vote', 'Abstain', 'a vote target'], shoot: ['Shoot', 'Do not shoot', 'a shot target'], badge_pass: ['Transfer', 'Discard badge', 'the next Sheriff'], gargoyle_check: ['Check', null, 'a check target'], gravedigger_confirm: ['Confirm', null, null] });
  const TARGET_ZH = Object.freeze({ night_guard: ['确认守护', '空守', '守护对象'], night_dream: ['确认摄梦', null, '摄梦对象'], wolfbeauty_charm: ['确认魅惑', null, '魅惑对象'], crow_curse: ['确认诅咒', null, '诅咒对象'], admirer_crush: ['确认心动', null, '暗恋对象'], wolf_kill: ['投刀', '空刀', '刀口'], seer_check: ['查验', null, '查验对象'], vote: ['投票', '弃票', '投票对象'], pk_vote: ['投票', '弃票', '投票对象'], sheriff_vote: ['投票', '弃票', '投票对象'], shoot: ['开枪', '不开枪', '开枪目标'], badge_pass: ['移交给该玩家', '撕毁警徽', '接任警长'], gargoyle_check: ['查验', null, '查验目标'], gravedigger_confirm: ['已知悉', null, null] });
  const TASK_ZH = Object.freeze({ speech: '轮到你发言', pk_speech: '平票 PK 发言', lastwords: '请留遗言', sheriff_speech: '警长竞选演讲', night_guard: '选择今晚守护对象', wolf_kill: '狼队投票：选择今晚刀口', seer_check: '选择今晚查验对象', sheriff_vote: '警长竞选投票', vote: '放逐投票（互相保密）', pk_vote: 'PK 投票（限投 PK 者）', wolf_say: '狼队讨论：轮到你发言，可以跳过', wolf_propose: '狼队频道：表态今晚刀谁', shoot: '开枪技能：选择带走目标', badge_pass: '警长离场：移交警徽或撕毁', direction: '警长：决定今天发言方向', sheriff_run: '警长竞选：是否上警？', witch: '女巫用药，每晚限一瓶', night_dream: '选择今晚的摄梦对象', wolfbeauty_charm: '选择今晚的魅惑对象', crow_curse: '选择今晚的诅咒对象', admirer_crush: '暗选你的暗恋对象', gargoyle_check: '选择今晚查验具体身份的目标', gravedigger_confirm: '守墓人：确认前一日被放逐者阵营' });
  const SYSTEM_EN = Object.freeze({
    wolf_discussion: p => `Wolf discussion: round ${p.round}/${p.total}, in seat order.`, wolf_skip: p => `Seat ${p.seat} chose not to speak this round.`, wolf_extra_round: () => 'A human teammate added another wolf discussion round.',
    badge_swallowed: () => 'The badge was removed. There will be no Sheriff this match.', election_interrupted: () => 'The election was interrupted and night begins. The badge remains; a new election starts tomorrow.',
    explode_dead_target: p => `Seat ${p.seat} (${p.role}) self-revealed. Target Seat ${p.target} was already eliminated, so no additional player is eliminated. Night begins.`,
    duel_win: p => `Duel succeeded: Seat ${p.target} is a wolf, is eliminated, and night begins.`, duel_fail: p => `Duel failed: Seat ${p.target} is good. The Knight dies and the day continues.`, duel_cancelled: p => `Seat ${p.seat}’s duel target was already eliminated. The duel is cancelled.`,
    sheriff_candidates: p => p.seats?.length ? `Sheriff candidates: ${p.seats.join(', ')}.` : 'No candidates. There will be no Sheriff this match.',
    sheriff_tie: p => `Sheriff election tied: Seats ${(p.seats || []).join(', ')} give runoff speeches, then a new vote.`,
    speech_order: p => p.start ? `Speeches begin at Seat ${p.start}, clockwise.` : 'No daytime speakers.',
    all_abstain: () => 'Everyone abstained. No player is exiled today.', exile_tie: p => `Exile vote tied: Seats ${(p.seats || []).join(', ')} give runoff speeches.`, runoff_tie: () => 'The runoff did not produce a winner. No player is exiled today.',
  });
  // Exact, anchored migration for old deterministic system lines, never machine-translate player speech.
  function legacySystem(text) {
    const patterns = [
      [/^狼队讨论：第 (\d+)\/(\d+) 轮（按座位顺序发言）$/, 'wolf_discussion', m => ({ round: +m[1], total: +m[2] })],
      [/^(\d+)号（你）本轮选择不发话。$/, 'wolf_skip', m => ({ seat: +m[1] })],
      [/^狼队讨论：人类队友追加了一轮发言机会。$/, 'wolf_extra_round'],
      [/^警徽被吞掉，本局不再有警长。$/, 'badge_swallowed'],
      [/^警长竞选被打断，今日直接天黑；警徽保留，明日重新竞选。$/, 'election_interrupted'],
      [/^⚠️ (\d+)号（([^）]+)）自爆：原目标 (\d+)号 已出局，本次自爆不带人，天黑了。$/, 'explode_dead_target', m => ({ seat: +m[1], role: m[2], target: +m[3] })],
      [/^⚔️ 决斗成功：(\d+)号 是狼人，立即出局，天黑了。$/, 'duel_win', m => ({ target: +m[1] })],
      [/^⚔️ 决斗失败：(\d+)号 是好人，骑士以死谢罪，白天继续。$/, 'duel_fail', m => ({ target: +m[1] })],
      [/^⚠️ (\d+)号（骑士）的决斗目标已出局，本次决斗取消。$/, 'duel_cancelled', m => ({ seat: +m[1] })],
      [/^🎩 上警名单：([\d、]+) 号$/, 'sheriff_candidates', m => ({ seats: m[1].split('、').map(Number) })],
      [/^🎩 无人上警，本局没有警长。$/, 'sheriff_candidates', () => ({ seats: [] })],
      [/^警长竞选平票，([\d、]+) 号 PK 后重新投票。$/, 'sheriff_tie', m => ({ seats: m[1].split('、').map(Number) })],
      [/^今天从 (\d+)号 开始顺时针依次发言。$/, 'speech_order', m => ({ start: +m[1] })],
      [/^全员弃票，今天无人被放逐。$/, 'all_abstain'], [/^平票！([\d、]+) 号进行 PK 发言。$/, 'exile_tie', m => ({ seats: m[1].split('、').map(Number) })],
      [/^PK 后仍未分出胜负，今天无人被放逐。$/, 'runoff_tie'],
    ];
    for (const [regex, code, params] of patterns) { const m = regex.exec(text); if (m) return { code, params: params?.(m) || {} }; }
    return null;
  }
  function content() { return root.WWContentLocale || (typeof module !== 'undefined' && module.exports ? require('./content-locale') : null); }
  function seatName(seat, name, locale, englishName) {
    const raw = String(name || '');
    if (!en(locale)) return `${seat}号${raw && raw !== `${seat}号` ? ' ' + raw : ''}`;
    const cast = root.AICast || (typeof require === 'function' ? require('../ai-cast') : null);
    const display = typeof englishName === 'string' && englishName && !han(englishName) ? englishName
      : cast ? cast.displayName(raw, locale) : raw && !han(raw) ? raw : '';
    return `Seat ${seat}${display ? ' · ' + display : ''}`;
  }
  function playerName(player, locale) {
    const p = player || {}, raw = String(p.name || '');
    if (!en(locale)) return raw || `${p.seat || ''}号`;
    const alias = typeof p.englishName === 'string' && !han(p.englishName) ? p.englishName.trim() : '';
    const cast = root.AICast || (typeof require === 'function' ? require('../ai-cast') : null);
    return alias || (cast ? cast.displayName(raw, locale) : !han(raw) ? raw : '') || `Player ${p.seat || ''}`.trim();
  }
  function short(role, meta, locale) {
    const content = root.WWContentLocale || (typeof require === 'function' ? require('./content-locale') : null);
    return content ? content.role(role, meta, locale).short || '' : en(locale) ? ROLE_SHORT_EN[role] || 'Role description unavailable.' : meta?.short || '';
  }
  function nightStep(step, label, locale) { return en(locale) ? NIGHT_EN[step] || 'Night action' : label || ''; }
  // A public night cue is a fixed rules sequence, not evidence of any player's completed action.
  function phaseHeader(view, locale, options = {}) {
    const v = view || {};
    if (v.finished) return t(locale, 'game.finished');
    if (v.paused) return t(locale, 'game.pausedShort');
    const label = content().phase(v.phase, options.oldLabels || {}, locale);
    return options.roleRevealed === true && typeof v.pending?.task === 'string' && v.pending.task
      ? `${label} · ${t(locale, 'game.yourTurn')}` : label;
  }
  function nightSequence(data, locale) {
    const d = data || {};
    return t(locale, 'game.nightSequence', { step: nightStep(d.step, d.label, locale), index: d.index, total: d.total });
  }
  function task(id, oldLabels, locale) { return en(locale) ? TASK_EN[id] || 'Unsupported task' : oldLabels?.[id] || TASK_ZH[id] || id; }
  function targets(id, oldLabels, locale) { return en(locale) ? TARGET_EN[id] : oldLabels?.[id] || TARGET_ZH[id]; }
  function winner(id, locale) { return t(locale, id === 'good' ? 'game.goodWin' : id === 'wolf' ? 'game.wolfWin' : id === 'draw' ? 'game.draw' : 'game.stopped'); }
  function reason(game, locale) {
    const raw = String(game.winReason || game.reason || '');
    if (!en(locale) || !han(raw)) return raw;
    const known = { '所有狼人已出局，好人阵营获胜！': 'game.noWolves', '所有神职出局，狼人屠边成功！': 'game.noGods', '所有平民出局，狼人屠边成功！': 'game.noVillagers', '玩家手动终止对局': 'game.manualEnd', '对局未开始即被终止': 'game.manualEnd', '对局终止': 'game.stopped' }[raw];
    return t(locale, known || (game.terminationReason === 'manual' ? 'game.manualEnd' : game.terminationReason === 'call_budget' ? 'game.budgetEnd' : 'game.resultUnavailable'), { reason: raw });
  }
  function sourceText(text, locale) { return en(locale) && han(text) ? 'Translation needed for this original text.' : String(text || ''); }
  // Reject our exact fallback messages, never error-like substrings in valid names/prose (e.g. Covenant).
  function validEnglishDisplay(text) {
    return typeof text === 'string' && !!text.trim() && !han(text)
      && !['Translation needed for this original text.', 'System event translation unavailable.'].includes(text.trim());
  }
  function reviewText(review, locale) {
    if (en(locale) && review?.displayCopyStatus === 'current' && validEnglishDisplay(review.displayCopy?.text)) return review.displayCopy.text;
    const text = review?.mode === 'rule' && review.displayTexts?.[en(locale) ? 'en-US' : 'zh-CN'];
    return sourceText(text || review?.text, locale);
  }
  function reviewReason(review, locale) {
    if (review?.fallbackReasonCode === 'mock') return t(locale, 'review.mockReason');
    if (review?.fallbackReasonCode === 'provider') return t(locale, 'review.providerReason');
    return sourceText(review?.fallbackReason, locale);
  }
  function phaseTitle(e, locale) {
    const d = e.data || {};
    if (!en(locale)) return d.title || '';
    const id = d.code || e.phase;
    if (id === 'setup') return `Match begins · ${d.params?.count || ''}${d.params?.count ? ' players' : ''}`;
    if (id === 'night') return `Night ${e.day || 0} · close your eyes`;
    if (id === 'speech') return `Day ${e.day || 0} · speeches`;
    return content().phase(id, {}, locale);
  }
  function event(game, e, locale) {
    const d = e.data || {}, c = content();
    const seat = s => { const p = (game.players || []).find(p => p.seat === s); return seatName(s, p?.name, locale, p?.englishName); };
    const role = id => c.roleName(id, game.roles?.[id], locale);
    const subject = e.actor === game.me?.seat ? 'You' : seat(e.actor);
    const target = d.target ? seat(d.target) : 'no one';
    if (!en(locale)) return null; // Legacy Chinese presentation remains the caller's existing renderer.
    switch (e.type) {
      case 'phase': return phaseTitle(e, locale);
      case 'night_step': return nightSequence(d, locale);
      case 'system': {
        const code = d.code ? d : legacySystem(e.text || d.text || '');
        if (!code) return sourceText(e.text || d.text, locale);
        const p = { ...code.params };
        if (p.role) { const id = game.roles?.[p.role] ? p.role : Object.keys(game.roles || {}).find(id => game.roles[id].name === p.role); p.role = id ? role(id) : han(p.role) ? 'wolf role' : p.role; }
        return SYSTEM_EN[code.code]?.(p) || 'System event translation unavailable.';
      }
      case 'speech': case 'wolf_propose': return sourceText(d.text, locale);
      case 'deaths': return d.deaths?.length ? `Dawn. Eliminated last night: ${d.deaths.map(x => `${seat(x.seat)}${game.rules?.revealOnDeath !== false ? ` (${CAUSE_EN[x.cause] || 'unknown cause'})` : ''}`).join('; ')}.` : 'Dawn. A peaceful night: no deaths.';
      case 'deal': return `${subject === 'You' ? 'Your' : subject + '’s'} role: ${role(d.role)}. ${short(d.role, game.roles?.[d.role], locale)}`;
      case 'teammates': return `${subject === 'You' ? 'Your' : subject + '’s'} wolf teammates: ${(d.seats || []).map(seat).join('; ') || 'none'}.`;
      case 'role_reveal': return `${seat(d.seat)}’s role is ${role(d.role)}.`;
      case 'sheriff_run': return `${seat(e.actor)} ${d.run ? 'runs for Sheriff' : 'does not run for Sheriff'}.`;
      case 'withdraw': return `${seat(e.actor)} withdraws from the Sheriff election.`;
      case 'sheriff_elected': return `${seat(d.seat || e.actor)} is elected Sheriff. Exile vote weight: ${game.rules?.sheriffVoteWeight ?? 1.5}.`;
      case 'sheriff_none': return 'No Sheriff was elected.';
      case 'badge_pass': return d.to ? `${seat(e.actor)} passes the badge to ${seat(d.to)}.` : `${seat(e.actor)} discards the badge.`;
      case 'direction': return `Sheriff ${seat(d.by)} starts at ${seat(d.startSeat)}, ${d.direction === 'cw' ? 'clockwise' : 'counterclockwise'}.`;
      case 'vote_cast': return `${subject} voted ${d.target ? 'for ' + target : 'to abstain'}.`;
      case 'vote_reveal': {
        const details = (d.votes || []).map(v => `${v.seat} → ${v.target || 'abstain'}${v.weight !== 1 ? ` (×${v.weight})` : ''}`).join('; ');
        const tally = Object.entries(d.tally || {}).map(([s, n]) => `${s === '0' ? 'Abstentions' : 'Seat ' + s}: ${n}`).join('; ');
        const curse = Object.entries(d.curseBonus || {}).map(([s, n]) => `Seat ${s} +${n}`).join('; ');
        return `Votes: ${details}. Totals: ${tally}.${curse ? ' Crow penalty: ' + curse + '.' : ''}`;
      }
      case 'wolf_kill_vote': return `${seat(e.actor)} attack vote: ${target}.`;
      case 'wolf_kill': return `The wolves chose to attack ${target}.`;
      case 'seer_check': return `${subject} checked ${target}: ${d.isWolf ? 'wolf' : 'good'}.`;
      case 'gargoyle_check': return `${subject} checked ${target}: ${role(d.role)}.`;
      case 'gravedigger_info': return d.target ? `${subject} learned exiled ${seat(d.target)} was ${d.isWolf ? 'wolf' : 'good'}.` : `${subject} learned no player was exiled yesterday.`;
      case 'witch_info': return `Tonight’s wolf victim: ${d.killTarget ? seat(d.killTarget) : 'no one'}.`;
      case 'witch_action': return `${subject} used ${d.antidote ? 'antidote on ' + seat(d.killTarget) : 'no antidote'}; ${d.poison ? 'poison on ' + seat(d.poison) : 'no poison'}.`;
      case 'night_guard': return `${subject} protected ${target}.`;
      case 'night_dream': return `${subject} chose ${target} as dreamwalker.${d.consecutive ? ' A second consecutive dream: this player dies tonight and cannot be saved.' : ''}`;
      case 'wolfbeauty_charm': return `${subject} charmed ${target}.`;
      case 'crow_curse': return `${subject} cursed ${target}: +${d.voteBonus ?? game.rules?.crowVoteBonus ?? 0.5} exile votes tomorrow.`;
      case 'admirer_crush': return `${subject} chose a bond with ${target}.`;
      case 'idiot_save': return `${seat(d.seat)} revealed the Idiot role and survived exile, but can no longer vote.`;
      case 'duel': return `${seat(e.actor)} revealed the Knight and duels ${target}.`;
      case 'explode': return `${seat(e.actor)} self-revealed as a wolf.${d.target ? ' Eliminates ' + target + '.' : ' Night begins.'}`;
      case 'shoot': return `${seat(e.actor)} ${d.target ? 'shoots ' + target : 'does not shoot'}.`;
      case 'game_over': return `${winner(d.winner, locale)}.${reason(d, locale) ? ' ' + reason(d, locale) : ''}`;
      case 'game_paused': return `${t(locale, 'game.paused')}. ${pauseNotice(d, locale).title}.`;
      case 'ai_status': return 'The model response could not be validated. A bounded fallback action was used.';
      case 'ai_reasoning': return `${seat(e.actor)} · private reasoning: ${sourceText(d.text, locale)}`;
      default: return null;
    }
  }
  const SCORE_EN = Object.freeze({ win: 'Team victory', survive: 'Survived to the end', speech: 'Daytime speeches: {n}', vote_hits: 'Exile votes for wolves: {n}', check_hits: 'Wolves found by checks: {n}', gargoyle_check_hits: 'Good players found by checks: {n}', wolf_hits: 'Successful attack nights: {n} · shared by the team', antidote: 'Saved a player with antidote', poison_wolf: 'Poisoned a wolf', poison_good: 'Poisoned a good player', shot_wolf: 'Shot a wolf', shot_good: 'Shot a good player', duel_win: 'Successful duel', duel_fail: 'Failed duel', guard: 'Successful protection nights: {n}', explode: 'Eliminated a player by self-reveal', idiot: 'Survived exile by revealing the Idiot role' });
  function scoreDetail(entry, locale) {
    if (!en(locale)) return entry.original || '';
    const text = SCORE_EN[entry.code];
    return text ? `${entry.points > 0 ? '+' : ''}${entry.points} ${text.replace(/\{n\}/g, String(entry.params?.n ?? ''))}` : 'Score detail translation unavailable.';
  }
  function pauseNotice(info, locale) {
    const journal = typeof info?.code === 'string' && info.code.startsWith('JOURNAL_');
    const storage = journal || info?.kind === 'storage';
    const category = storage ? 'storage' : ['network', 'timeout'].includes(info?.kind) ? 'network'
      : ['quota', 'policy', 'auth'].includes(info?.kind) ? info.kind : 'unknown';
    const titleKey = info?.code === 'JOURNAL_LEGACY_UNVERIFIED' ? 'game.legacyTitle'
      : info?.code === 'JOURNAL_HISTORY_CONFLICT' ? 'game.historyTitle' : info?.code === 'JOURNAL_CORRUPT' ? 'game.corruptTitle'
        : storage ? 'game.storageTitle' : ({ quota: 'game.quota', policy: 'game.permission', auth: 'game.authTitle', network: 'game.networkTitle' })[category] || 'game.unknownPauseTitle';
    const hintKey = info?.code === 'JOURNAL_LEGACY_UNVERIFIED' ? 'game.legacyHint'
      : info?.code === 'JOURNAL_HISTORY_CONFLICT' || info?.code === 'JOURNAL_CORRUPT' ? 'game.historyHint' : storage ? 'game.storageHint'
        : ({ quota: 'game.quotaHint', policy: 'game.permissionHint', auth: 'game.authHint', network: 'game.networkHint' })[category] || 'game.unknownPauseHint';
    return { storage, category, title: t(locale, titleKey), hint: t(locale, hintKey), actionKey: storage ? 'game.retryRecovery' : 'resume.continue' };
  }
  /** 女巫解药按钮是否可用：禁自救时目标是自己则不可用（ISS-C05-03）。 */
  function witchAntidoteUsable(ex, seat) {
    const extra = ex || {};
    if (!extra.canAntidote) return false;
    return !(Number(extra.killTarget) === Number(seat) && extra.selfSaveAllowed !== true);
  }

  /** 是否属于“有解药但规则禁止自救”：用于前端标注具体原因。 */
  function witchSelfSaveBlocked(ex, seat) {
    const extra = ex || {};
    return !!extra.canAntidote && Number(extra.killTarget) === Number(seat) && extra.selfSaveAllowed !== true;
  }

  const api = { COPY, dictionary, t, ROLE_SHORT_EN, NIGHT_EN, TASK_EN, TASK_ZH, TARGET_EN, TARGET_ZH, SYSTEM_EN, CAUSE_EN, SCORE_EN, scoreDetail, seatName, playerName, short, nightStep, nightSequence, phaseHeader, task, targets, winner, reason, sourceText, validEnglishDisplay, reviewText, reviewReason, phaseTitle, event, legacySystem, pauseNotice, witchAntidoteUsable, witchSelfSaveBlocked };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.WWGameLocale = api;
})(typeof window !== 'undefined' ? window : globalThis);
