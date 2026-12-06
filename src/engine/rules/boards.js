/**
 * @file boards.js - 预设板子定义与配置注入
 * @description 集中管理标准与进阶对局预设板子角色配置及规则扩展。
 */
'use strict';

/** Playable project presets; evidence of composition is not full rules compatibility. */
const BOARDS = {
  adv12: {
    id: 'adv12',
    name: '12人进阶场 · 守卫局（默认）',
    desc: '狼王+3狼 + 预女猎守 + 4民；公开赛事组成，细则部分兼容',
    roles: { wolf: 3, wolfking: 1, seer: 1, witch: 1, hunter: 1, guard: 1, villager: 4 },
  },
  guard12: {
    id: 'guard12',
    name: '12人守卫局 · 纯狼版',
    desc: '4狼 + 预女猎守 + 4民，无狼王的守卫局变体',
    roles: { wolf: 4, seer: 1, witch: 1, hunter: 1, guard: 1, villager: 4 },
  },
  std12: {
    id: 'std12',
    name: '12人标准场 · 白痴版',
    desc: '4狼 + 预女猎白 + 4民；公开赛事组成，细则部分兼容',
    roles: { wolf: 4, seer: 1, witch: 1, hunter: 1, idiot: 1, villager: 4 },
  },
  quick10: {
    id: 'quick10',
    name: '10人速推局',
    desc: '3狼 + 预女猎 + 4民；项目配置，官方完整组成待核',
    roles: { wolf: 3, seer: 1, witch: 1, hunter: 1, villager: 4 },
  },
  wwknight12: {
    id: 'wwknight12',
    name: '12人白狼王骑士场',
    desc: '白狼王+3狼 + 预女骑白 + 4民；项目配置，官方组成待核',
    roles: { whitewolfking: 1, wolf: 3, seer: 1, witch: 1, knight: 1, idiot: 1, villager: 4 },
  },
  wwkguard12: {
    id: 'wwkguard12',
    name: '12人白狼王守卫场',
    desc: '白狼王+3狼 + 预女猎守 + 4民；历史公开组成，细则部分兼容',
    roles: { whitewolfking: 1, wolf: 3, seer: 1, witch: 1, hunter: 1, guard: 1, villager: 4 },
  },
  dreamer12: {
    id: 'dreamer12',
    name: '12人狼王摄梦人场',
    desc: '狼王+3狼 + 预女猎摄 + 4民；公开赛事组成，细则部分兼容',
    roles: { wolf: 3, wolfking: 1, seer: 1, witch: 1, hunter: 1, dreamer: 1, villager: 4 },
  },
  wolfbeautyknight12: {
    id: 'wolfbeautyknight12',
    name: '12人狼美人骑士场',
    desc: '狼美人+3狼 + 预女守骑 + 4民；项目配置，官方组成待核，女巫不可自救',
    roles: { wolfbeauty: 1, wolf: 3, seer: 1, witch: 1, guard: 1, knight: 1, villager: 4 },
    rules: { witchSelfSave: 'never' },
  },
  crowhidden12: {
    id: 'crowhidden12',
    name: '12人乌鸦隐狼场',
    desc: '狼王+2狼+隐狼 + 预女猎乌 + 4民；项目配置，官方组成待核',
    roles: { wolfking: 1, wolf: 2, hiddenwolf: 1, seer: 1, witch: 1, hunter: 1, crow: 1, villager: 4 },
  },
  admirer12: {
    id: 'admirer12',
    name: '12人暗恋者场',
    desc: '4狼 + 预女猎 + 4民 + 暗恋者；项目配置，官方组成待核',
    roles: { wolf: 4, seer: 1, witch: 1, hunter: 1, admirer: 1, villager: 4 },
  },
  gargoyle12: {
    id: 'gargoyle12',
    name: '12人石像鬼守墓人场',
    desc: '3狼+石像鬼 + 预女猎守墓 + 4民；公开赛事组成，细则部分兼容',
    roles: { wolf: 3, gargoyle: 1, seer: 1, witch: 1, hunter: 1, gravedigger: 1, villager: 4 },
  },
};

const catalog = require('../../../content/rules/catalog.json');
for (const [id, evidence] of Object.entries(catalog.engineBoards)) {
  if (BOARDS[id]) Object.assign(BOARDS[id], evidence);
}

module.exports = { BOARDS };
