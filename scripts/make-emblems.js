/**
 * scripts/make-emblems.js
 * 生成全 17 角色专属高精暗黑哥特微雕矢量徽记（SVG）
 * 彻底替换原先“将卡牌人物头像强行塞入圆框”的简陋做法，
 * 提供每个角色专属的独特图腾与定制阵营外框。
 */
const fs = require('fs');
const path = require('path');

const OUT_DIR = path.join(__dirname, '..', 'web', 'assets', 'emblems');
if (!fs.existsSync(OUT_DIR)) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
}

// 统一的通用渐变与样式
const COMMON_DEFS = `
    <linearGradient id="g-gold" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#fff0c2"/>
      <stop offset="35%" stop-color="#d4af37"/>
      <stop offset="70%" stop-color="#aa8232"/>
      <stop offset="100%" stop-color="#5a4214"/>
    </linearGradient>
    <linearGradient id="g-silver" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#ffffff"/>
      <stop offset="40%" stop-color="#cfd8dc"/>
      <stop offset="75%" stop-color="#90a4ae"/>
      <stop offset="100%" stop-color="#455a64"/>
    </linearGradient>
    <linearGradient id="g-dark" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#1c2430"/>
      <stop offset="50%" stop-color="#0f1520"/>
      <stop offset="100%" stop-color="#05080f"/>
    </linearGradient>
    <linearGradient id="g-crimson" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#ff5252"/>
      <stop offset="50%" stop-color="#d32f2f"/>
      <stop offset="100%" stop-color="#5c0000"/>
    </linearGradient>
    <radialGradient id="g-glow-wolf" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#e53935" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#e53935" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="g-glow-god" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#ffd54f" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#ffd54f" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="g-glow-vil" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#8bc34a" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#8bc34a" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="g-glow-third" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#ec407a" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#ec407a" stop-opacity="0"/>
    </radialGradient>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="2" stdDeviation="2" flood-color="#000000" flood-opacity="0.8"/>
    </filter>
`;

const EMBLEMS = {
  // 1. 狼人 (wolf): 嗜血狼首与暗夜血痕
  wolf: {
    title: '狼人 · 嗜血狼首',
    desc: '高耳龇牙的哥特狂狼剪影与猩红嗜血眼眸',
    glow: 'g-glow-wolf',
    svg: `
      <!-- 狼牙黑曜石外盾 -->
      <path d="M32 4 L54 16 L48 44 L32 60 L16 44 L10 16 Z" fill="url(#g-dark)" stroke="url(#g-gold)" stroke-width="2" filter="url(#shadow)"/>
      <path d="M32 8 L50 18 L45 42 L32 55 L19 42 L14 18 Z" fill="none" stroke="#e53935" stroke-width="1" opacity="0.6"/>
      <!-- 内部发光 -->
      <circle cx="32" cy="32" r="22" fill="url(#g-glow-wolf)"/>
      <!-- 狂狼耳部与轮廓 -->
      <path d="M19 14 L27 25 L21 30 Z M45 14 L37 25 L43 30 Z" fill="url(#g-silver)" stroke="#0a0e17" stroke-width="1.2"/>
      <!-- 狼额与面庞 -->
      <path d="M25 24 Q32 20 39 24 L36 34 L32 40 L28 34 Z" fill="#263238" stroke="url(#g-gold)" stroke-width="1"/>
      <!-- 左右颊鬃 -->
      <path d="M18 30 L25 33 L21 39 L27 41 L22 47 L30 46 L32 54 L34 46 L42 47 L37 41 L43 39 L39 33 L46 30 Z" fill="#1e272e"/>
      <!-- 猩红狼眸 -->
      <path d="M24 28 L29 30 L25 32 Z M40 28 L35 30 L39 32 Z" fill="#ff1744" stroke="#ffebee" stroke-width="0.5"/>
      <!-- 鼻吻与獠牙 -->
      <path d="M29 36 L35 36 L32 41 Z" fill="#05080f"/>
      <path d="M28 42 L30 46 L32 42 L34 46 L36 42" fill="#ffffff" stroke="#05080f" stroke-width="0.8"/>
      <!-- 狼爪划痕 -->
      <path d="M11 26 L16 38 M15 22 L20 34" stroke="#ff1744" stroke-width="1.5" stroke-linecap="round" opacity="0.85"/>
    `
  },

  // 2. 狼王 (wolfking): 荆棘黑金王冠与巨狼之怒
  wolfking: {
    title: '狼王 · 荆棘王冠巨狼',
    desc: '佩戴带刺黑金荆棘王冠的咆哮巨狼面容',
    glow: 'g-glow-wolf',
    svg: `
      <!-- 重型战角盾 -->
      <path d="M32 3 L56 14 L50 46 L32 61 L14 46 L8 14 Z" fill="url(#g-dark)" stroke="url(#g-gold)" stroke-width="2.5" filter="url(#shadow)"/>
      <path d="M32 7 L52 17 L47 43 L32 56 L17 43 L12 17 Z" fill="none" stroke="#d32f2f" stroke-width="1.5"/>
      <circle cx="32" cy="34" r="22" fill="url(#g-glow-wolf)"/>
      <!-- 黑金荆棘王冠 -->
      <path d="M18 19 L22 9 L28 17 L32 8 L36 17 L42 9 L46 19 L40 23 L24 23 Z" fill="url(#g-gold)" stroke="#3e2723" stroke-width="1.2"/>
      <polygon points="32,12 34,16 32,20 30,16" fill="#d50000"/>
      <!-- 狼耳 -->
      <path d="M16 16 L23 27 L17 31 Z M48 16 L41 27 L47 31 Z" fill="#37474f"/>
      <!-- 怒吼狼面 -->
      <path d="M24 26 Q32 23 40 26 L38 38 L32 44 L26 38 Z" fill="#1a202c" stroke="url(#g-gold)" stroke-width="1"/>
      <path d="M15 32 L23 35 L19 43 L26 44 L22 51 L32 55 L42 51 L38 44 L45 43 L41 35 L49 32 Z" fill="#2d3748"/>
      <!-- 怒目赤瞳 -->
      <ellipse cx="26" cy="31" rx="3.5" ry="2" fill="#ff1744" transform="rotate(-15 26 31)"/>
      <ellipse cx="38" cy="31" rx="3.5" ry="2" fill="#ff1744" transform="rotate(15 38 31)"/>
      <circle cx="26" cy="31" r="1" fill="#fff"/>
      <circle cx="38" cy="31" r="1" fill="#fff"/>
      <!-- 咆哮巨吻与四獠牙 -->
      <path d="M27 41 Q32 38 37 41 L36 49 Q32 52 28 49 Z" fill="#0b0c10"/>
      <polygon points="28,41 30,47 31,41" fill="#ffffff"/>
      <polygon points="36,41 34,47 33,41" fill="#ffffff"/>
      <polygon points="29,48 31,44 32,48" fill="#ffffff"/>
      <polygon points="35,48 33,44 32,48" fill="#ffffff"/>
    `
  },

  // 3. 白狼王 (whitewolfking): 霜白银狼与雷霆之牙
  whitewolfking: {
    title: '白狼王 · 霜银暴风狼',
    desc: '霜白冰原巨狼、冰晶王冠与额间破晓雷霆印',
    glow: 'g-glow-wolf',
    svg: `
      <!-- 六角冰棱晶盾 -->
      <path d="M32 3 L57 17 L57 47 L32 61 L7 47 L7 17 Z" fill="url(#g-dark)" stroke="url(#g-silver)" stroke-width="2" filter="url(#shadow)"/>
      <path d="M32 7 L53 19 L53 45 L32 57 L11 45 L11 19 Z" fill="none" stroke="#80d8ff" stroke-width="1.2" opacity="0.8"/>
      <circle cx="32" cy="32" r="22" fill="url(#g-glow-wolf)"/>
      <!-- 霜白冰刺王冠 -->
      <path d="M20 18 L24 8 L29 16 L32 7 L35 16 L40 8 L44 18 Z" fill="url(#g-silver)" stroke="#00b0ff" stroke-width="1"/>
      <!-- 苍白银狼之首 -->
      <path d="M17 15 L25 26 L18 31 Z M47 15 L39 26 L46 31 Z" fill="#eceff1" stroke="#90a4ae" stroke-width="1"/>
      <path d="M23 25 Q32 21 41 25 L38 37 L32 44 L26 37 Z" fill="#cfd8dc"/>
      <!-- 冰刃鬃毛 -->
      <path d="M14 31 L23 34 L18 42 L26 43 L21 51 L32 56 L43 51 L38 43 L46 42 L41 34 L50 31 Z" fill="#eceff1" stroke="#b0bec5" stroke-width="0.8"/>
      <!-- 额心雷霆符印 -->
      <path d="M33 19 L29 26 H33 L30 32 L36 24 H32 Z" fill="#ffd700" stroke="#ffab00" stroke-width="0.6"/>
      <!-- 冷冽雷芒红瞳 -->
      <path d="M24 29 L30 31 L26 34 Z M40 29 L34 31 L38 34 Z" fill="#ff1744"/>
      <circle cx="27" cy="31" r="1" fill="#80d8ff"/>
      <circle cx="37" cy="31" r="1" fill="#80d8ff"/>
      <!-- 霜狼獠牙 -->
      <path d="M28 42 L30 47 L32 42 L34 47 L36 42" fill="#ffffff" stroke="#546e7a" stroke-width="0.8"/>
    `
  },

  // 4. 狼美人 (wolfbeauty): 魅心黑蔷薇与狐狼媚眸
  wolfbeauty: {
    title: '狼美人 · 魅心蔷薇眸',
    desc: '半掩在带刺黑蔷薇后的狐狼狭长媚眼与魅惑红丝',
    glow: 'g-glow-third',
    svg: `
      <!-- 哥特心形花镜框 -->
      <path d="M32 14 C24 4, 10 10, 10 24 C10 40, 26 50, 32 58 C38 50, 54 40, 54 24 C54 10, 40 4, 32 14 Z" fill="url(#g-dark)" stroke="#c2185b" stroke-width="2" filter="url(#shadow)"/>
      <path d="M32 18 C26 9, 14 14, 14 25 C14 38, 28 47, 32 54 C36 47, 50 38, 50 25 C50 14, 38 9, 32 18 Z" fill="none" stroke="url(#g-gold)" stroke-width="1" opacity="0.7"/>
      <circle cx="32" cy="30" r="18" fill="url(#g-glow-third)"/>
      <!-- 魅惑狐狼之眸 -->
      <path d="M18 30 Q32 20 46 30 Q32 40 18 30 Z" fill="#0d0408" stroke="#ff4081" stroke-width="1.2"/>
      <ellipse cx="32" cy="30" rx="7" ry="7" fill="#880e4f"/>
      <ellipse cx="32" cy="30" rx="4" ry="5.5" fill="#e91e63"/>
      <circle cx="34" cy="28" r="1.6" fill="#ffffff"/>
      <!-- 纤长睫羽与眼尾勾线 -->
      <path d="M44 28 Q48 24 51 22 M20 28 Q16 24 13 22 M32 20 V16" stroke="#f48fb1" stroke-width="1.2" stroke-linecap="round"/>
      <!-- 盛开带刺黑蔷薇 -->
      <g transform="translate(32, 44) scale(0.7)">
        <path d="M0 -8 C-8 -8 -10 0 0 8 C10 0 8 -8 0 -8 Z" fill="#ad1457" stroke="url(#g-gold)" stroke-width="1"/>
        <circle cx="0" cy="0" r="4" fill="#e91e63"/>
        <path d="M-6 4 Q-12 10 -14 6 M6 4 Q12 10 14 6" stroke="#4a148c" stroke-width="1.5" fill="none"/>
      </g>
      <!-- 心形血泪 -->
      <path d="M32 40 C30 38 28 39 28 41 C28 43 32 46 32 46 C32 46 36 43 36 41 C36 39 34 38 32 40 Z" fill="#ff1744"/>
    `
  },

  // 5. 隐狼 (hiddenwolf): 暗影兜帽与迷雾狼面
  hiddenwolf: {
    title: '隐狼 · 暗影无光面具',
    desc: '刺客深邃兜帽下的暗影半面具与游荡迷雾',
    glow: 'g-glow-wolf',
    svg: `
      <!-- 暗夜哑光八角盾 -->
      <path d="M20 4 L44 4 L58 18 L58 46 L44 60 L20 60 L6 46 L6 18 Z" fill="url(#g-dark)" stroke="#6d4c41" stroke-width="2" filter="url(#shadow)"/>
      <path d="M22 8 L42 8 L54 20 L54 44 L42 56 L22 56 L10 44 L10 20 Z" fill="none" stroke="#78909c" stroke-width="1" opacity="0.5"/>
      <!-- 隐匿深灰兜帽 -->
      <path d="M16 46 C14 26 22 10 32 10 C42 10 50 26 48 46 C44 50 38 52 32 52 C26 52 20 50 16 46 Z" fill="#1b2430" stroke="#37474f" stroke-width="1.2"/>
      <!-- 兜帽内深渊暗影 -->
      <path d="M20 44 C19 30 25 18 32 18 C39 18 45 30 44 44 C40 47 36 48 32 48 C28 48 24 47 20 44 Z" fill="#05080c"/>
      <!-- 潜行狼吻半面具 -->
      <path d="M25 32 Q32 29 39 32 L36 41 L32 46 L28 41 Z" fill="#2d3748" stroke="#4a5568" stroke-width="0.8"/>
      <!-- 隐约的幽灰眼眸 -->
      <ellipse cx="27" cy="33" rx="2" ry="1" fill="#90a4ae" transform="rotate(-10 27 33)"/>
      <ellipse cx="37" cy="33" rx="2" ry="1" fill="#90a4ae" transform="rotate(10 37 33)"/>
      <!-- 两缕轻雾缠绕 -->
      <path d="M8 38 Q18 32 26 38 Q34 44 52 36" fill="none" stroke="#cfd8dc" stroke-width="1.5" opacity="0.4" stroke-linecap="round"/>
      <path d="M14 48 Q26 42 38 48 Q46 52 56 46" fill="none" stroke="#cfd8dc" stroke-width="1.2" opacity="0.3" stroke-linecap="round"/>
    `
  },

  // 6. 石像鬼 (gargoyle): 展翅檐魔与石窟凝眸
  gargoyle: {
    title: '石像鬼 · 展翅檐魔',
    desc: '哥特檐角双角恶魔石像、巨型石蝠翼与不闭血眸',
    glow: 'g-glow-wolf',
    svg: `
      <!-- 大教堂檐口方尖基座 -->
      <path d="M32 4 L56 16 L52 48 L32 60 L12 48 L8 16 Z" fill="url(#g-dark)" stroke="#546e7a" stroke-width="2" filter="url(#shadow)"/>
      <path d="M32 8 L52 18 L48 45 L32 55 L16 45 L12 18 Z" fill="none" stroke="#78909c" stroke-width="1" opacity="0.4"/>
      <!-- 展开的石蝠巨翼 -->
      <path d="M22 28 Q8 16 6 34 Q14 36 18 42 Z" fill="#37474f" stroke="#263238" stroke-width="1"/>
      <path d="M42 28 Q56 16 58 34 Q50 36 46 42 Z" fill="#37474f" stroke="#263238" stroke-width="1"/>
      <!-- 恶魔双角 -->
      <path d="M24 22 Q18 10 14 13 Q18 20 23 25 Z" fill="#263238" stroke="url(#g-silver)" stroke-width="0.8"/>
      <path d="M40 22 Q46 10 50 13 Q46 20 41 25 Z" fill="#263238" stroke="url(#g-silver)" stroke-width="0.8"/>
      <!-- 石像鬼头颅与蹲伏躯干 -->
      <ellipse cx="32" cy="28" rx="8" ry="7" fill="#455a64" stroke="#263238" stroke-width="1"/>
      <path d="M26 33 L24 46 L32 50 L40 46 L38 33 Z" fill="#37474f"/>
      <!-- 粗糙石爪收拢 -->
      <path d="M27 46 L25 51 M30 48 L30 52 M37 46 L39 51 M34 48 L34 52" stroke="#90a4ae" stroke-width="1.2" stroke-linecap="round"/>
      <!-- 凝视血红石眸 -->
      <ellipse cx="29" cy="27" rx="2" ry="2.5" fill="#ff1744"/>
      <ellipse cx="35" cy="27" rx="2" ry="2.5" fill="#ff1744"/>
      <circle cx="29" cy="27" r="0.7" fill="#ffebee"/>
      <circle cx="35" cy="27" r="0.7" fill="#ffebee"/>
    `
  },

  // 7. 预言家 (seer): 全知之眼与八芒星宿
  seer: {
    title: '预言家 · 全知八芒星宿',
    desc: '悬浮于深蓝星轨的神圣全知之眼与占星水晶球',
    glow: 'g-glow-god',
    svg: `
      <!-- 八角星圣徽底盘 -->
      <path d="M32 3 L39 12 L50 8 L50 20 L61 25 L55 35 L61 45 L50 50 L50 62 L39 58 L32 67 L25 58 L14 62 L14 50 L3 45 L9 35 L3 25 L14 20 L14 8 L25 12 Z" transform="scale(0.85) translate(5, 5)" fill="url(#g-dark)" stroke="url(#g-gold)" stroke-width="1.8" filter="url(#shadow)"/>
      <circle cx="32" cy="32" r="21" fill="none" stroke="#5c6bc0" stroke-width="1" opacity="0.6"/>
      <circle cx="32" cy="32" r="18" fill="url(#g-glow-god)"/>
      <!-- 全知之眼神圣轮廓 -->
      <path d="M14 30 Q32 14 50 30 Q32 46 14 30 Z" fill="#0d1424" stroke="url(#g-gold)" stroke-width="2"/>
      <!-- 金色星轨虹膜 -->
      <circle cx="32" cy="30" r="8" fill="#1a237e" stroke="#ffd54f" stroke-width="1.2"/>
      <!-- 八芒星瞳孔 -->
      <path d="M32 23 L33.5 28.5 L39 30 L33.5 31.5 L32 37 L30.5 31.5 L25 30 L30.5 28.5 Z" fill="#ffd700"/>
      <circle cx="32" cy="30" r="1.5" fill="#ffffff"/>
      <!-- 圣光放射线 -->
      <path d="M32 14 V18 M32 42 V46 M16 30 H20 M44 30 H48 M21 19 L24 22 M43 41 L40 38 M43 19 L40 22 M21 41 L24 38" stroke="url(#g-gold)" stroke-width="1.2" stroke-linecap="round"/>
      <!-- 托盘与占卜水晶球 -->
      <ellipse cx="32" cy="48" rx="8" ry="4" fill="#3949ab" stroke="url(#g-silver)" stroke-width="1"/>
      <circle cx="32" cy="48" r="3" fill="#e8eaf6" opacity="0.8"/>
    `
  },

  // 8. 女巫 (witch): 双生秘术魔药与生死灵泉
  witch: {
    title: '女巫 · 双生药瓶与骷髅毒露',
    desc: '并列的复苏圣露药剂瓶与幽紫骷髅蚀骨毒液瓶',
    glow: 'g-glow-god',
    svg: `
      <!-- 哥特双菱秘术底座 -->
      <path d="M32 3 L57 18 L57 46 L32 61 L7 46 L7 18 Z" fill="url(#g-dark)" stroke="url(#g-gold)" stroke-width="2" filter="url(#shadow)"/>
      <path d="M32 7 L53 20 L53 44 L32 57 L11 44 L11 20 Z" fill="none" stroke="#ab47bc" stroke-width="1"/>
      <circle cx="32" cy="32" r="20" fill="url(#g-glow-god)"/>
      <!-- 左瓶：解药（复苏灵泉） -->
      <g transform="translate(23, 34) rotate(-10)">
        <path d="M-3 -14 H3 V-9 L7 -2 V10 C7 14 -7 14 -7 10 V-2 L-3 -9 Z" fill="#003314" stroke="#00e676" stroke-width="1.2"/>
        <path d="M-5 2 C-5 8 5 8 5 2 C5 -1 -5 -1 -5 2 Z" fill="#00e676" opacity="0.85"/>
        <ellipse cx="0" cy="-14" rx="3.5" ry="1.5" fill="url(#g-gold)"/>
        <!-- 悬浮复苏水滴 -->
        <path d="M0 -20 C-2 -18 -3 -16 -3 -15 C-3 -13 3 -13 3 -15 C3 -16 2 -18 0 -20 Z" fill="#69f0ae"/>
      </g>
      <!-- 右瓶：毒药（死灵蚀骨） -->
      <g transform="translate(41, 34) rotate(10)">
        <path d="M-3 -14 H3 V-9 L8 -1 V10 C8 15 -8 15 -8 10 V-1 L-3 -9 Z" fill="#1f002b" stroke="#ba68c8" stroke-width="1.2"/>
        <path d="M-6 3 C-6 9 6 9 6 3 C6 0 -6 0 -6 3 Z" fill="#ab47bc" opacity="0.85"/>
        <ellipse cx="0" cy="-14" rx="3.5" ry="1.5" fill="url(#g-gold)"/>
        <!-- 骷髅符文印记 -->
        <circle cx="0" cy="5" r="2.5" fill="#ffffff"/>
        <circle cx="-1" cy="4.5" r="0.7" fill="#000"/>
        <circle cx="1" cy="4.5" r="0.7" fill="#000"/>
        <rect x="-1.2" y="7" width="2.4" height="1.2" fill="#ffffff"/>
        <!-- 升腾毒烟 -->
        <path d="M0 -18 Q-3 -22 0 -25 Q3 -28 0 -31" fill="none" stroke="#e1bee7" stroke-width="1" stroke-linecap="round"/>
      </g>
    `
  },

  // 9. 猎人 (hunter): 交叉燧发双枪与破魔准星
  hunter: {
    title: '猎人 · 交叉双枪十字准星',
    desc: '英勇交叉的雕花燧发双猎枪与鹰眼四向十字瞄准星',
    glow: 'g-glow-god',
    svg: `
      <!-- 八角重装勋章盾 -->
      <path d="M20 4 L44 4 L60 20 L60 44 L44 60 L20 60 L4 44 L4 20 Z" fill="url(#g-dark)" stroke="#f4511e" stroke-width="2" filter="url(#shadow)"/>
      <path d="M22 8 L42 8 L56 22 L56 42 L42 56 L22 56 L8 42 L8 22 Z" fill="none" stroke="url(#g-gold)" stroke-width="1"/>
      <circle cx="32" cy="32" r="20" fill="url(#g-glow-god)"/>
      <!-- 左下至右上猎枪 -->
      <g transform="translate(32, 32) rotate(-45)">
        <rect x="-2" y="-22" width="4" height="28" fill="url(#g-silver)" stroke="#263238" stroke-width="0.8"/>
        <path d="M-2 6 L-3 18 Q-2 22 2 20 L2 6 Z" fill="#5d4037" stroke="#3e2723" stroke-width="0.8"/>
        <rect x="2" y="-1" width="3" height="5" fill="url(#g-gold)"/>
      </g>
      <!-- 右下至左上猎枪 -->
      <g transform="translate(32, 32) rotate(45)">
        <rect x="-2" y="-22" width="4" height="28" fill="url(#g-silver)" stroke="#263238" stroke-width="0.8"/>
        <path d="M-2 6 L-3 18 Q-2 22 2 20 L2 6 Z" fill="#5d4037" stroke="#3e2723" stroke-width="0.8"/>
        <rect x="-5" y="-1" width="3" height="5" fill="url(#g-gold)"/>
      </g>
      <!-- 中心破魔十字瞄准圈 -->
      <circle cx="32" cy="32" r="11" fill="none" stroke="#ff5722" stroke-width="1.8"/>
      <circle cx="32" cy="32" r="6" fill="none" stroke="url(#g-gold)" stroke-width="1"/>
      <circle cx="32" cy="32" r="2" fill="#ff1744"/>
      <!-- 准星四向标尺 -->
      <path d="M32 17 V24 M32 40 V47 M17 32 H24 M40 32 H47" stroke="#ffd54f" stroke-width="1.5" stroke-linecap="round"/>
    `
  },

  // 10. 守卫 (guard): 圣殿十字重盾与守护天使铁壁
  guard: {
    title: '守卫 · 圣十字棱镜重盾',
    desc: '坚不可摧的圣殿十字骑士塔盾与展开的守护钢羽',
    glow: 'g-glow-god',
    svg: `
      <!-- 重装骑士塔盾外廓 -->
      <path d="M12 8 L52 8 L52 34 Q52 52 32 60 Q12 52 12 34 Z" fill="url(#g-dark)" stroke="url(#g-gold)" stroke-width="2.2" filter="url(#shadow)"/>
      <path d="M16 12 L48 12 L48 33 Q48 48 32 55 Q16 48 16 33 Z" fill="none" stroke="#00897b" stroke-width="1.2"/>
      <circle cx="32" cy="32" r="18" fill="url(#g-glow-god)"/>
      <!-- 展开的左右守护天使之羽 -->
      <path d="M12 16 Q3 24 5 38 Q12 34 16 28 Z" fill="#37474f" stroke="url(#g-silver)" stroke-width="1"/>
      <path d="M52 16 Q61 24 59 38 Q52 34 48 28 Z" fill="#37474f" stroke="url(#g-silver)" stroke-width="1"/>
      <!-- 立体神圣大十字 -->
      <path d="M28 14 H36 V26 H46 V34 H36 V50 H28 V34 H18 V26 H28 Z" fill="url(#g-gold)" stroke="#3e2723" stroke-width="1.2"/>
      <!-- 十字中央守护宝石 -->
      <polygon points="32,27 35,30 32,33 29,30" fill="#00e676"/>
      <!-- 盾面加固铆钉 -->
      <circle cx="20" cy="16" r="1.5" fill="url(#g-silver)"/>
      <circle cx="44" cy="16" r="1.5" fill="url(#g-silver)"/>
      <circle cx="32" cy="52" r="1.5" fill="url(#g-silver)"/>
    `
  },

  // 11. 骑士 (knight): 裁决破晓重剑与展翅十字护手
  knight: {
    title: '骑士 · 裁决破晓长剑',
    desc: '挺拔耸立的重装决斗双刃阔剑、雄鹰展翅十字护手与裁决光芒',
    glow: 'g-glow-god',
    svg: `
      <!-- 皇家白银立式长盾 -->
      <path d="M14 6 L50 6 L50 36 C50 49 32 60 32 60 C32 60 14 49 14 36 Z" fill="url(#g-dark)" stroke="url(#g-gold)" stroke-width="2" filter="url(#shadow)"/>
      <path d="M18 10 L46 10 L46 34 C46 45 32 54 32 54 C32 54 18 45 18 34 Z" fill="none" stroke="#7c4dff" stroke-width="1.2"/>
      <circle cx="32" cy="32" r="18" fill="url(#g-glow-god)"/>
      <!-- 破晓裁决双刃阔剑剑身 -->
      <path d="M30 46 L30 14 L32 8 L34 14 L34 46 Z" fill="url(#g-silver)" stroke="#263238" stroke-width="0.8"/>
      <!-- 剑身中央破晓金道槽 -->
      <line x1="32" y1="12" x2="32" y2="44" stroke="#ffd700" stroke-width="1"/>
      <!-- 雄鹰展翅十字格挡护手 -->
      <path d="M16 46 Q32 44 48 46 L45 50 Q32 48 19 50 Z" fill="url(#g-gold)" stroke="#4e342e" stroke-width="1"/>
      <!-- 剑柄与配重金球 -->
      <rect x="30.5" y="50" width="3" height="6" fill="#3e2723"/>
      <circle cx="32" cy="58" r="2.5" fill="url(#g-gold)" stroke="#3e2723" stroke-width="0.6"/>
      <!-- 剑尖破晓裁决圣辉 -->
      <path d="M32 4 L34 8 L38 9 L34 11 L32 15 L30 11 L26 9 L30 8 Z" fill="#ffffff"/>
      <circle cx="32" cy="9" r="1.2" fill="#ffd700"/>
    `
  },

  // 12. 白痴 (idiot): 弄臣三叉铃铛帽与免死金牌
  idiot: {
    title: '白痴 · 弄臣冠帽与赦免金牌',
    desc: '戏剧感弄臣三叉铃铛帽与闪耀赦免免死金牌',
    glow: 'g-glow-god',
    svg: `
      <!-- 波浪卷边哥特盾 -->
      <path d="M16 6 Q32 12 48 6 Q58 20 56 40 Q46 56 32 60 Q18 56 8 40 Q6 20 16 6 Z" fill="url(#g-dark)" stroke="url(#g-gold)" stroke-width="2" filter="url(#shadow)"/>
      <path d="M18 10 Q32 15 46 10 Q54 22 52 38 Q44 52 32 55 Q20 52 12 38 Q10 22 18 10 Z" fill="none" stroke="#0288d1" stroke-width="1"/>
      <circle cx="32" cy="30" r="18" fill="url(#g-glow-god)"/>
      <!-- 三叉弄臣小丑帽 -->
      <path d="M16 30 C12 18 10 14 18 14 C22 14 26 22 28 26 C29 20 31 10 32 10 C33 10 35 20 36 26 C38 22 42 14 46 14 C54 14 52 18 48 30 Z" fill="#0288d1" stroke="url(#g-gold)" stroke-width="1.2"/>
      <!-- 三枚金色小铃铛 -->
      <circle cx="16" cy="14" r="2.5" fill="url(#g-gold)"/>
      <circle cx="32" cy="10" r="2.5" fill="url(#g-gold)"/>
      <circle cx="48" cy="14" r="2.5" fill="url(#g-gold)"/>
      <!-- 帽子卷边翻毛 -->
      <path d="M16 30 Q32 34 48 30 L46 34 Q32 38 18 34 Z" fill="#eceff1" stroke="#90a4ae" stroke-width="0.8"/>
      <!-- 悬挂的免死金牌印章 -->
      <line x1="32" y1="36" x2="32" y2="42" stroke="url(#g-gold)" stroke-width="1.5"/>
      <circle cx="32" cy="48" r="8" fill="url(#g-gold)" stroke="#5d4037" stroke-width="1.2"/>
      <circle cx="32" cy="48" r="6" fill="#fff9c4" stroke="#aa8232" stroke-width="0.8"/>
      <!-- “赦”字抽象赦免十字符 -->
      <path d="M29 48 H35 M32 45 V51 M30 46 L34 50 M34 46 L30 50" stroke="#b71c1c" stroke-width="1" stroke-linecap="round"/>
    `
  },

  // 13. 摄梦人 (dreamer): 月影捕梦网与三生安魂铃
  dreamer: {
    title: '摄梦人 · 月之捕梦网',
    desc: '新月下的细密捕梦蛛网、安魂风铃与灵体光羽',
    glow: 'g-glow-god',
    svg: `
      <!-- 新月环形织构架 -->
      <path d="M32 4 C47 4 60 17 60 32 C60 47 47 60 32 60 C17 60 4 47 4 32 C4 17 17 4 32 4 Z" fill="url(#g-dark)" stroke="url(#g-gold)" stroke-width="2" filter="url(#shadow)"/>
      <path d="M32 8 C45 8 56 19 56 32 C56 45 45 56 32 56 C19 56 8 45 8 32 C8 19 19 8 32 8 Z" fill="none" stroke="#7e57c2" stroke-width="1"/>
      <circle cx="32" cy="28" r="16" fill="url(#g-glow-god)"/>
      <!-- 哥特银霜新月 -->
      <path d="M22 14 C34 14 42 22 42 34 C42 42 38 48 32 52 C44 48 48 36 48 28 C48 16 36 10 22 14 Z" fill="url(#g-silver)" opacity="0.75"/>
      <!-- 捕梦网外圈与网纹 -->
      <circle cx="32" cy="28" r="14" fill="none" stroke="url(#g-silver)" stroke-width="1.2"/>
      <polygon points="32,15 41,21 44,31 38,40 26,40 20,31 23,21" fill="none" stroke="#b39ddb" stroke-width="0.8"/>
      <polygon points="32,20 37,24 39,30 35,35 29,35 25,30 27,24" fill="none" stroke="#b39ddb" stroke-width="0.8"/>
      <!-- 网心梦境晶石 -->
      <circle cx="32" cy="28" r="2.5" fill="#7c4dff" stroke="#ffffff" stroke-width="0.8"/>
      <!-- 垂落安魂铃铛与羽毛 -->
      <line x1="26" y1="42" x2="24" y2="48" stroke="url(#g-gold)" stroke-width="0.8"/>
      <circle cx="24" cy="49" r="1.5" fill="url(#g-gold)"/>
      <line x1="32" y1="42" x2="32" y2="52" stroke="url(#g-gold)" stroke-width="0.8"/>
      <circle cx="32" cy="53" r="2" fill="url(#g-gold)"/>
      <line x1="38" y1="42" x2="40" y2="48" stroke="url(#g-gold)" stroke-width="0.8"/>
      <circle cx="40" cy="49" r="1.5" fill="url(#g-gold)"/>
    `
  },

  // 14. 守墓人 (gravedigger): 破土铁铲、墓石与悼亡白花
  gravedigger: {
    title: '守墓人 · 破土青铜铲与悼亡白花',
    desc: '长柄铁铲、哥特墓石与墓前盛开的纯白彼岸花',
    glow: 'g-glow-god',
    svg: `
      <!-- 古老拱门石碑外框 -->
      <path d="M14 60 V26 C14 14 22 6 32 6 C42 6 50 14 50 26 V60 Z" fill="url(#g-dark)" stroke="url(#g-silver)" stroke-width="2" filter="url(#shadow)"/>
      <path d="M18 58 V28 C18 18 24 10 32 10 C40 10 46 18 46 28 V58 Z" fill="none" stroke="#5d4037" stroke-width="1.2"/>
      <circle cx="32" cy="32" r="18" fill="url(#g-glow-god)"/>
      <!-- 斑驳墓石浅刻十字 -->
      <path d="M30 18 H34 V30 H40 V34 H34 V44 H30 V34 H24 V30 H30 Z" fill="#2d3748" opacity="0.6"/>
      <!-- 斜插的长柄掘墓铁铲 -->
      <g transform="translate(36, 32) rotate(25)">
        <rect x="-1" y="-22" width="2" height="26" fill="#8d6e63" stroke="#3e2723" stroke-width="0.6"/>
        <path d="M-4 -24 H4 V-21 H-4 Z" fill="url(#g-gold)"/>
        <!-- 铁铲头 -->
        <path d="M-4 4 H4 V12 C4 16 0 18 0 18 C0 18 -4 16 -4 12 Z" fill="url(#g-silver)" stroke="#263238" stroke-width="0.8"/>
      </g>
      <!-- 翻起的泥土堆 -->
      <path d="M14 58 Q24 50 34 54 Q44 48 50 58 Z" fill="#3e2723"/>
      <!-- 墓前静穆盛开的六瓣悼亡白花 -->
      <g transform="translate(24, 48) scale(0.8)">
        <circle cx="0" cy="0" r="2" fill="#ffd54f"/>
        <path d="M0 -6 C1 -4 1 -2 0 0 C-1 -2 -1 -4 0 -6 Z" fill="#ffffff"/>
        <path d="M0 6 C1 4 1 2 0 0 C-1 2 -1 4 0 6 Z" fill="#ffffff"/>
        <path d="M-6 0 C-4 1 -2 1 0 0 C-2 -1 -4 -1 -6 0 Z" fill="#ffffff"/>
        <path d="M6 0 C4 1 2 1 0 0 C2 -1 4 -1 6 0 Z" fill="#ffffff"/>
        <path d="M-4 -4 C-3 -2 -1 -1 0 0 C-2 -3 -3 -3 -4 -4 Z" fill="#ffffff"/>
        <path d="M4 -4 C3 -2 1 -1 0 0 C2 -3 3 -3 4 -4 Z" fill="#ffffff"/>
      </g>
    `
  },

  // 15. 乌鸦 (crow): 展翅暗夜渡鸦与血咒黑羽
  crow: {
    title: '乌鸦 · 暗夜渡鸦与血咒黑羽',
    desc: '栖息于枯枝的展开漆黑双翼渡鸦与一枚漂浮的诅咒血羽',
    glow: 'g-glow-god',
    svg: `
      <!-- 荆棘枯枝环形盾 -->
      <path d="M32 4 C47 4 60 17 60 32 C60 47 47 60 32 60 C17 60 4 47 4 32 C4 17 17 4 32 4 Z" fill="url(#g-dark)" stroke="#546e7a" stroke-width="2" filter="url(#shadow)"/>
      <path d="M32 8 C45 8 56 19 56 32 C56 45 45 56 32 56 C19 56 8 45 8 32 C8 19 19 8 32 8 Z" fill="none" stroke="url(#g-gold)" stroke-width="1" opacity="0.6"/>
      <circle cx="32" cy="32" r="18" fill="url(#g-glow-god)"/>
      <!-- 横陈的枯木枝 -->
      <path d="M10 44 Q24 42 36 44 Q46 42 54 46" stroke="#3e2723" stroke-width="2.5" fill="none" stroke-linecap="round"/>
      <!-- 漆黑渡鸦躯体与展翅 -->
      <path d="M24 44 C22 36 24 28 30 22 C32 20 36 20 38 22 C40 26 38 36 34 44 Z" fill="#111822"/>
      <!-- 左翼 -->
      <path d="M26 30 Q12 18 8 28 Q18 34 24 38 Z" fill="#1a2332" stroke="#37474f" stroke-width="0.8"/>
      <!-- 右翼展开 -->
      <path d="M34 28 Q48 16 52 26 Q42 32 36 36 Z" fill="#1a2332" stroke="#37474f" stroke-width="0.8"/>
      <!-- 渡鸦锐利鸟喙与白银眼眸 -->
      <polygon points="37,21 44,23 37,25" fill="url(#g-gold)"/>
      <circle cx="34" cy="22" r="1.5" fill="#cfd8dc"/>
      <circle cx="34" cy="22" r="0.7" fill="#000000"/>
      <!-- 漂浮在身旁的血咒黑羽（+1票印记） -->
      <g transform="translate(44, 40) rotate(-30)">
        <path d="M0 -8 Q3 -2 2 8 Q-2 8 -1 -8 Z" fill="#090d14" stroke="#ff1744" stroke-width="1"/>
        <line x1="0" y1="-8" x2="0" y2="9" stroke="#ff5252" stroke-width="0.6"/>
      </g>
    `
  },

  // 16. 平民 (villager): 破晓燃烧火把与金黄麦穗
  villager: {
    title: '平民 · 破晓火炬与丰收麦穗',
    desc: '驱散长夜的烈焰火把与两侧饱满成熟的麦穗',
    glow: 'g-glow-vil',
    svg: `
      <!-- 原木质朴重铁圆盾 -->
      <path d="M32 4 C47 4 60 17 60 32 C60 47 47 60 32 60 C17 60 4 47 4 32 C4 17 17 4 32 4 Z" fill="url(#g-dark)" stroke="#7cb342" stroke-width="2" filter="url(#shadow)"/>
      <path d="M32 8 C45 8 56 19 56 32 C56 45 45 56 32 56 C19 56 8 45 8 32 C8 19 19 8 32 8 Z" fill="none" stroke="url(#g-gold)" stroke-width="1.2"/>
      <circle cx="32" cy="32" r="18" fill="url(#g-glow-vil)"/>
      <!-- 左右两株丰收金麦穗 -->
      <!-- 左麦穗 -->
      <g transform="translate(18, 34) rotate(-20)">
        <path d="M0 16 V-10" stroke="#fbc02d" stroke-width="1.2"/>
        <ellipse cx="-3" cy="-6" rx="2" ry="3.5" fill="url(#g-gold)" transform="rotate(-30 -3 -6)"/>
        <ellipse cx="3" cy="-4" rx="2" ry="3.5" fill="url(#g-gold)" transform="rotate(30 3 -4)"/>
        <ellipse cx="-3" cy="2" rx="2" ry="3.5" fill="url(#g-gold)" transform="rotate(-30 -3 2)"/>
        <ellipse cx="3" cy="4" rx="2" ry="3.5" fill="url(#g-gold)" transform="rotate(30 3 4)"/>
        <ellipse cx="0" cy="-10" rx="1.8" ry="3.5" fill="url(#g-gold)"/>
      </g>
      <!-- 右麦穗 -->
      <g transform="translate(46, 34) rotate(20)">
        <path d="M0 16 V-10" stroke="#fbc02d" stroke-width="1.2"/>
        <ellipse cx="-3" cy="-4" rx="2" ry="3.5" fill="url(#g-gold)" transform="rotate(-30 -3 -4)"/>
        <ellipse cx="3" cy="-6" rx="2" ry="3.5" fill="url(#g-gold)" transform="rotate(30 3 -6)"/>
        <ellipse cx="-3" cy="4" rx="2" ry="3.5" fill="url(#g-gold)" transform="rotate(-30 -3 4)"/>
        <ellipse cx="3" cy="2" rx="2" ry="3.5" fill="url(#g-gold)" transform="rotate(30 3 2)"/>
        <ellipse cx="0" cy="-10" rx="1.8" ry="3.5" fill="url(#g-gold)"/>
      </g>
      <!-- 正中央破晓火炬 -->
      <path d="M30 28 H34 L33 54 H31 Z" fill="#5d4037" stroke="#3e2723" stroke-width="1"/>
      <polygon points="28,28 36,28 34,22 30,22" fill="url(#g-gold)" stroke="#3e2723" stroke-width="0.8"/>
      <!-- 跃动的烈火 -->
      <path d="M32 8 C36 14 40 18 37 23 C35 26 29 26 27 23 C24 18 28 14 32 8 Z" fill="#ff9800"/>
      <path d="M32 12 C34 16 37 19 35 22 C34 24 30 24 29 22 C27 19 30 16 32 12 Z" fill="#ffeb3b"/>
    `
  },

  // 17. 暗恋者 (admirer): 哥特锁孔、隐秘爱心与命运红线
  admirer: {
    title: '暗恋者 · 锁孔秘瞳与羁绊红线',
    desc: '哥特心形铜锁孔透出的炽热爱心与系结的命运红丝带',
    glow: 'g-glow-third',
    svg: `
      <!-- 心形暗金锁扣外框 -->
      <path d="M32 12 C24 2, 8 8, 8 24 C8 42, 26 52, 32 60 C38 52, 56 42, 56 24 C56 8, 40 2, 32 12 Z" fill="url(#g-dark)" stroke="url(#g-gold)" stroke-width="2" filter="url(#shadow)"/>
      <path d="M32 16 C26 7, 12 12, 12 25 C12 39, 28 48, 32 55 C36 48, 52 39, 52 25 C52 12, 38 7, 32 16 Z" fill="none" stroke="#ec407a" stroke-width="1"/>
      <circle cx="32" cy="28" r="16" fill="url(#g-glow-third)"/>
      <!-- 哥特复古钥匙孔轮廓 -->
      <path d="M32 20 C28 20 25 23 25 27 C25 29 26 31 28 33 L27 42 H37 L36 33 C38 31 39 29 39 27 C39 23 36 20 32 20 Z" fill="#0d0408" stroke="url(#g-gold)" stroke-width="1.2"/>
      <!-- 锁孔深处透出的炽热爱心 -->
      <path d="M32 26 C30 23 28 24 28 26 C28 28 32 31 32 31 C32 31 36 28 36 26 C36 24 34 23 32 26 Z" fill="#ff1744"/>
      <!-- 缠绕锁孔的飘逸命运红线 -->
      <path d="M16 28 Q24 22 32 27 Q40 32 48 26" fill="none" stroke="#ff1744" stroke-width="2" stroke-linecap="round"/>
      <path d="M22 40 Q32 34 42 42" fill="none" stroke="#ff1744" stroke-width="1.8" stroke-linecap="round"/>
      <!-- 红线系结蝴蝶扣 -->
      <circle cx="32" cy="40" r="2" fill="#d50000"/>
      <path d="M32 40 Q26 44 24 48 M32 40 Q38 44 40 48" stroke="#ff1744" stroke-width="1.5" stroke-linecap="round"/>
    `
  }
};

let count = 0;
for (const [id, def] of Object.entries(EMBLEMS)) {
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" role="img" aria-labelledby="${id}-title ${id}-desc">
  <title id="${id}-title">${def.title}</title>
  <desc id="${id}-desc">${def.desc}</desc>
  <defs>
${COMMON_DEFS}
  </defs>
  <g id="emblem-${id}">
${def.svg}
  </g>
</svg>
`;
  const filePath = path.join(OUT_DIR, `${id}.svg`);
  fs.writeFileSync(filePath, content, 'utf8');
  count++;
}

console.log(`Successfully generated ${count} bespoke role SVG emblems in ${OUT_DIR}`);
