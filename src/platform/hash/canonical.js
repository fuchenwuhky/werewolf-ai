/**
 * @file 稳定序列化（canonical）：把对象按键名深度排序后再序列化，使**键序不影响哈希**。
 *
 * 为什么放在平台层：它是纯函数、与业务无关，却被引擎（规则摘要）、AI（journal 摘要）、
 * 平台自身（建局意图）和复盘（jobs）同时使用。放在引擎层会迫使平台层反向依赖引擎
 * （`platform/persistence/game-creation.js` 过去正是这样引用的）——分层方向不允许。
 */
'use strict';

/**
 * 深度按键名排序，得到"同一份数据只有一种形态"的值。
 *
 * 数组保持顺序（顺序是语义），对象按键名升序重排；标量原样返回。
 *
 * @param {*} value 任意可序列化值
 * @returns {*} 键序规范化的新值（不改原对象）
 */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    // 对象按键名升序重排；递归处理每个值（回调本身即"按键排序并递归"这一步）
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
  }
  return value;
}

module.exports = { canonical };
