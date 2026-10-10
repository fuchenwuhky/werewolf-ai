# ISS：3 组生产路由因"导出名/方法名对不上"而永久 500（既有缺陷，非本次返工引入）

- 编号：ISS-20261010-001
- 发现时间：C01 后端 R1 返工 RF-C3 施工期间（差分验证阶段）
- 发现方式：真实 HTTP 差分比对时，某些请求在**基线与改动版上同时**返回 500，追查后确认是既有缺陷
- 影响：**用户可感知的功能整块不可用**
- 处置：**本次不修**（修＝改变行为，超出"零行为改动"授权）；请用户裁决是否立项

## 1 三条缺陷（已由施工方独立复核）

### ① `/api/translations/*` 整族永久 500

```js
// src/api/routing/route-dispatcher.js
const { handleTranslationRoutes } = require('../domains/content/translation-routes');
//      ^^^^^^^^^^^^^^^^^^^^^^ 解构这个名字

// src/api/domains/content/translation-routes.js 实际导出：
// dispatchTranslationRoutes, handleBatchTranslationStart
```

复核命令与结果：

```
$ node -e "console.log(Object.keys(require('./src/api/domains/content/translation-routes.js')).join(', '))"
dispatchTranslationRoutes, handleBatchTranslationStart
```

`handleTranslationRoutes` 为 `undefined` → 调用即抛 `TypeError` → 该前缀下所有请求返回
`500 {"error":"handleTranslationRoutes is not a function"}`。

### ② 3 条历史路由永久 500

```js
// route-dispatcher.js 解构：
handleHistoryCapabilities / handlePublicHistoryEvents / handlePublicGameHistoryEvents

// profile-history-routes.js 实际导出：
handleProfileGameHistory, handleProfilePrivateHistoryAccess, handleProfilePrivateHistory,
ownedPublicHistory, privateHistorySource
```

三个名字**都不存在** → 三条路由分别返回 500 `... is not a function`。

### ③ 批量翻译的"已归档对局"分支必抛

```js
// src/api/domains/content/translation-routes.js 的 collectScopeEvents 调用：
api.profiles.getGame(pid, gid)

$ node -e "const P=require('./src/profiles/catalog/store.js'); console.log(typeof P.ProfileStore.prototype.getGame)"
undefined
```

`getGame` 不存在 → 走到该分支即抛。

### ④ 附带：未命中分支时连接被挂住（不返回 404）

`dispatchConfig` 与 `dispatchTranslationRoutes` 都是 `async`，于是 `handle()` 里
`if (sys !== null)` 对 `/api/config*`、`/api/translations/*` 前缀**恒为真**；子分发器未命中任何分支时
返回 `Promise<null>`，`handle()` 直接 `return` 而**不写 404** → 请求挂到客户端超时。
实测 `GET /api/configx`、`GET /api/config/test`、`POST /api/config`、`PUT /api/config/test`
在基线与改动版上**同样**表现为超时。

## 2 为什么本次不修

1. **C01 后端 R1 返工的任务边界是"清零结构债务且行为零改动"**。修这四条＝改变 HTTP 行为，
   超出授权；施工方若"顺手修"，恰恰违反本轮最重要的约束。
2. 缺陷**不是本次返工引入的**：施工方在基线上逐字节复核过，四条在改动前就存在。
3. 按 GOV「发现未预期问题立即停止当前施工，写 ISS，等待有效 DEC」——本 ISS 即为该记录。

## 3 需要用户裁决的问题

1. 这四条是否立项修复？若是，属**新的功能修复工作**，需要单独的 PLN/RWK 与授权
   （因为它改的是 HTTP 行为与契约）。
2. 修复范围建议：①②③ 是"名字对不上"，修法明确但**必须确认正确的目标处理器**
   （例如 `/api/translations/*` 应当调用 `dispatchTranslationRoutes` 还是应当补一个
   `handleTranslationRoutes` 导出？这需要计划方判断设计意图，施工方不猜）。
   ④ 是 `async` 与 `!== null` 判定不匹配，修法涉及"未命中是否应回 404"的契约决定。
3. 是否需要在 C01 周期内修复，还是记入下一周期？

## 5 追加发现（RF-C4 施工期间）：账本接受数字型错误码后自我失效

### ⑤ `settle(id, { errorCode: 123 })` 会让账本文件在下次加载时失败关闭

`src/ai/accounting/request-ledger.js` 用正则校验错误码：

```js
/^[A-Z_0-9]{1,48}$/.test(errorCode || '')
```

数字 `123` 会被 `test()` 通过（正则会把入参转成字符串 `'123'`），于是**原样以 number 存进记录**。
但内存态校验 `valid()` 要求错误码是字符串 → 该记录判为不合法 → **下次加载这个账本文件时失败关闭**
（`LLM_LEDGER_UNAVAILABLE`），对局无法继续。

这是 `4478d42` 就有的行为，施工方按"行为冻结"原样保留，并用差分锁住了它。

**裁决问题**：是否算缺陷、是否立项修？修法涉及"数字错误码该被拒绝还是该被转成字符串"的**契约决定**，
且属行为变更，超出"只改注释与拆分"的授权。施工方不擅自修。

## 6 施工方复核证据

```
$ node -e "console.log(Object.keys(require('./src/api/domains/content/translation-routes.js')).join(', '))"
dispatchTranslationRoutes, handleBatchTranslationStart

$ node -e "console.log(Object.keys(require('./src/api/domains/profiles/profile-history-routes.js')).join(', '))"
handleProfileGameHistory, handleProfilePrivateHistoryAccess, handleProfilePrivateHistory, ownedPublicHistory, privateHistorySource

$ node -e "const P=require('./src/profiles/catalog/store.js'); console.log('getGame 存在：'+(typeof P.ProfileStore.prototype.getGame))"
getGame 存在：undefined
```

差异验证侧证据：真实 HTTP 差分中 `M60/M61/M64`（历史路由）、`M68/M69/M70`（翻译路由）、
`T08`（批量翻译归档分支）在基线与改动版上**返回完全相同的 500**；
`M06/M07/M08/M09`（未命中分支）在两侧**同样超时**。这正是"既有缺陷"的判据——
若为本次引入，两侧不会一致。

## 5 边界

- 本 ISS 不含任何代码改动。
- 结构债务清理（RF-C3）**不受此阻塞**，继续按批准路线推进。
- 未写任何"顺手修复"；未降低任何断言或阈值。
