/**
 * gen-roles-doc.js — 从 src/engine/roles.js 生成 docs/roles.md（单一数据源，避免两处手写不一致）
 * 用法：node scripts/gen-roles-doc.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { ROLES, BOARDS } = require('../src/engine/rules/roles');

const lines = [];
lines.push('# 角色图鉴（由 roles.js 自动生成，请勿手改）');
lines.push('');
lines.push('> 生成命令：`npm run gen-docs`。角色技能描述与 `src/engine/roles.js` 完全一致，');
lines.push('> 同时也是 AI 提示词与游戏内角色图鉴的数据源。');
lines.push('');
lines.push('> 本项目部分兼容公开规则，非网易官方出品；具体行为以本局规则版本为准，未决细则见规则目录台账。');
lines.push('');
lines.push('| 角色 | 阵营 | 类别 | 技能（项目实现） |');
lines.push('|---|---|---|---|');
for (const r of Object.values(ROLES)) {
  // 阵营不固定的角色（暗恋者：绑定后随对象变动，见 Game.categoryOf）不能按 team/category 平铺成
  // "好人阵营 / 平民" —— 那是绑定前的基线，写成阵营就是文档在说谎。
  const team = r.categoryDynamic ? '随暗恋对象' : (r.team === 'wolf' ? '狼人阵营' : '好人阵营');
  const cat = r.categoryDynamic ? '绑定（未绑定时按平民）' : { wolf: '狼', god: '神职', villager: '平民' }[r.category];
  lines.push(`| ${r.emoji} ${r.name} | ${team} | ${cat} | ${r.short} |`);
}
lines.push('');
lines.push('## 完整描述');
lines.push('');
for (const r of Object.values(ROLES)) {
  const camp = r.categoryDynamic
    ? '阵营随暗恋对象变动'
    : { wolf: '狼人阵营', god: '神职', villager: '平民' }[r.category];
  lines.push(`### ${r.emoji} ${r.name}（${camp}）`);
  lines.push('');
  lines.push(r.description);
  lines.push('');
}
lines.push('## 内置板子模板');
lines.push('');
lines.push('| 模板 | 牌型 |');
lines.push('|---|---|');
for (const b of Object.values(BOARDS)) {
  const roles = Object.entries(b.roles).map(([r, n]) => `${ROLES[r].name}×${n}`).join(' + ');
  lines.push(`| ${b.name} | ${roles} |`);
}
lines.push('');

const out = path.join(__dirname, '..', 'docs', 'roles.md');
fs.writeFileSync(out, lines.join('\n'));
console.log(`已生成 ${out}`);
