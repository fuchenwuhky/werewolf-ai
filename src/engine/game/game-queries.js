/**
 * game-queries.js — 对局玩家阵营、可见狼队友、夜晚行动主体与胜负判定查询
 *
 * 负责游戏内纯逻辑状态判定：
 * - 狼人可见队友计算（处理隐狼、石像鬼官方互认规则）；
 * - 夜晚袭杀行动狼人计算（普通狼与接刀狼规则）；
 * - 暗恋者动态阵营与屠边分类；
 * - 胜负条件（好人全灭/屠边/狼人全出局）即时判定。
 */
'use strict';

const { ROLES } = require('../rules/roles');

/**
 * 获取指定玩家可见的狼队队友列表
 * 规则：石像鬼谁都不认；隐狼认所有狼人，但其他狼人不知道隐狼
 * @param {Array<object>} wolves - 全场狼人玩家列表
 * @param {object} player - 目标玩家
 * @returns {Array<object>} 可见的狼队友列表
 */
function getMatesOf(wolves, player) {
  if (player.role === 'gargoyle') return [];
  // 逐个狼人判断是否满足「可刀」条件（存活、非特殊限制等，见函数体判据）
  return wolves.filter((w) => {
    if (w.seat === player.seat) return false;
    if (w.role === 'gargoyle') return false;
    if (player.role === 'hiddenwolf') return true;
    return w.role !== 'hiddenwolf';
  });
}

/**
 * 计算参与今夜袭击的狼人列表
 * 规则：普通狼人在场时隐狼/石像鬼不进刀；普通狼人死光后石像鬼或隐狼（开启配置时）接刀
 * @param {Array<object>} aliveWolves - 存活狼人列表
 * @param {object} rules - 对局规则
 * @returns {Array<object>} 执行今夜狼刀的玩家列表
 */
function getNightWolves(aliveWolves, rules) {
  // 普通狼：既不是隐狼也不是石像鬼
  const ordinary = aliveWolves.filter(p => p.role !== 'hiddenwolf' && p.role !== 'gargoyle');
  if (ordinary.length) return ordinary;
  // 可代为出刀者：石像鬼，以及（按规则开启时）隐狼
  const takers = aliveWolves.filter(p => p.role === 'gargoyle' || (p.role === 'hiddenwolf' && rules.hiddenWolfTakeover));
  return takers.length ? takers : [];
}

/**
 * 获取玩家的有效阵营类别（用于屠边 god / villager / wolf 判定）
 * @param {object} p - 玩家
 * @param {object} crush - 暗恋关系映射 (seat -> targetSeat)
 * @param {Function} playerGetter - 座位玩家查询函数 (seat -> player)
 * @returns {string} 阵营类别 ('god' | 'villager' | 'wolf' 等)
 */
function getCategoryOf(p, crush, playerGetter) {
  if (p.role === 'admirer' && crush[p.seat]) {
    const t = playerGetter(crush[p.seat]);
    if (t && t.role && ROLES[t.role]) return ROLES[t.role].category;
  }
  return (ROLES[p.role] && ROLES[p.role].category) || 'villager';
}

/**
 * 获取玩家的最终胜负阵营（折叠为 'wolf' 或 'good'）
 * @param {object} p - 玩家
 * @param {object} crush - 暗恋关系映射
 * @param {Function} playerGetter - 座位玩家查询函数
 * @returns {'wolf'|'good'} 最终胜负阵营
 */
function getFactionOf(p, crush, playerGetter) {
  return getCategoryOf(p, crush, playerGetter) === 'wolf' ? 'wolf' : 'good';
}

/**
 * 判定对局当前胜负状态
 * @param {Array<object>} alivePlayers - 存活玩家列表
 * @param {object} crush - 暗恋映射
 * @param {Function} playerGetter - 座位玩家查询函数
 * @returns {{winner: string, reason: string}|null}
 */
function checkGameWin(alivePlayers, crush, playerGetter) {
  // 阵营为狼的存活玩家
  const wolves = alivePlayers.filter((p) => getCategoryOf(p, crush, playerGetter) === 'wolf');
  if (wolves.length === 0) {
    return { winner: 'good', reason: '所有狼人已出局，好人阵营获胜！' };
  }
  // 阵营为神的存活玩家
  const gods = alivePlayers.filter((p) => getCategoryOf(p, crush, playerGetter) === 'god');
  // 阵营为民的存活玩家
  const villagers = alivePlayers.filter((p) => getCategoryOf(p, crush, playerGetter) === 'villager');
  if (gods.length === 0) {
    return { winner: 'wolf', reason: '所有神职出局，狼人屠边成功！' };
  }
  if (villagers.length === 0) {
    return { winner: 'wolf', reason: '所有平民出局，狼人屠边成功！' };
  }
  return null;
}

module.exports = {
  getMatesOf,
  getNightWolves,
  getCategoryOf,
  getFactionOf,
  checkGameWin,
};
