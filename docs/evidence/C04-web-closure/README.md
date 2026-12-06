# C04 真浏览器截图证据

环境：Chrome headless（真实 DevTools Protocol），隔离数据目录；无真实 API Key / 真实付费调用。

| 文件 | 字节 | SHA-256 |
|---|---:|---|
| desktop/01-home-setup-1440x900.png | 508868 | 149dca86e5475737b71bbdb26101f423edb9ed03cf85b78e0e678bd33270efe5 |
| desktop/02-codex-1440x900.png | 679239 | 5916ac084aa7ae7684cd13a67f1bdc843178afaeb0a07d90b2ad395a23877a41 |
| desktop/03-midgame-1440x900.png | 169185 | 01de882820a1018553579abc869f3914c1b57ae6970a16d07f796f89696a9a99 |
| desktop/04-review-coach-1440x900.png | 184830 | 8b380a60cb24fed7219a18241e43ca5b46531818ff711f355c3dbf01b7395d24 |
| desktop/05-review-ai-1440x900.png | 191833 | 21ce578976d512b13b59196aa2bc87336438060d4d0526f2faea85e7c2bbf0df |
| desktop/06-resume-card-1440x900.png | 549042 | 40c4cd9cf0565f944b8bce66db65e5e6ae89b4b9650674a9b0a6d08244f6cb6a |
| desktop/07-english-1440x900.png | 608416 | 4cade800de6fe2fe23473b07d66e27855e173f02afb10e989e10f99d7f5b7925 |
| desktop/08-rulebook-1440x900.png | 348000 | 0a70f45538edec038b6966398a251b2b45a2249acf50d6d4884b83b6eab08abb |
| desktop/09-player-center-1440x900.png | 543428 | c120e007caf63c1304d6b0f29fc088bb9e6e109ebc915faf25a8504caa428de2 |
| desktop/10-midgame-notes-1440x900.png | 189257 | 0ccbc97e638fe2325f58033238d4c944ee587caba2f06bb883a25ac4627abf07 |
| mobile/01-boards-390x844.png | 288135 | afa0bf609649145a2bad18306aabe10dd5c41c60381429aa1a945cdb09cf1db4 |
| mobile/02-participation-390x844.png | 53261 | b4271d7c90068c519df9263e9f9715918acc5c9217587817f03c72e2e56be44c |
| mobile/03-codex-390x844.png | 382353 | 4644ec165eca0800c2efe4c7aefb8e8b703f49c3f31784fef4dbb712a5e7314d |
| mobile/04-midgame-390x844.png | 80475 | d01102c76ce55e6d6e865956c9fae60b4f86a38614187e7772ad5f911b179fc3 |
| mobile/05-game-settings-390x844.png | 92196 | fc9bb3707e1c5a82162ed5597f6e98731e0594bea62029bd680656f3559e9ce9 |
| mobile/06-summary-390x844.png | 102317 | 39f68bd22474f471defbe758dd85dcd5e55545bf3be533ce7a5e1e5c21e23abf |
| mobile/07-player-center-320x568.png | 80731 | 13f1a03a165bfa657678b545768b66e6700f65fcb528e12e35b8cd4e3a4a6268 |
| mobile/08-home-320x568.png | 167183 | c48941c685b8b593218eac5ccfb2beb6a663101720b455f93d6e2d6e3f9375e2 |
| mobile/09-midgame-320x568.png | 60530 | 6cd9a5c68d442c1b79e2a357c8e077beafaccaa71c5149d1b35eae0856335be1 |
| mobile/10-rulebook-390x844.png | 97138 | 75ad9511e08415c1c42c042c6092313d93320a7569b6ed3ad4bf96f06e9cf355 |

截图清单来源：`npm run ui:check -- --full` 生成的 `logs/ui-shots/`，以及一次性 CDP 规则书补拍（desktop/mobile）；`logs/` 不入库，本目录只保留关键页副本。

规格：桌面 1440×900；手机 390×844、320×568；规则书桌面 1440×900、手机 390×844。
