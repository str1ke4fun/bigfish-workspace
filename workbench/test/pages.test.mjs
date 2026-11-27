import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { herToday } from '../assets/pages/her-today.js'
import { herMemory } from '../assets/pages/her-memory.js'
import { herGrowth } from '../assets/pages/her-growth.js'
import { biliToday } from '../assets/pages/bili-today.js'
import { biliFootprint } from '../assets/pages/bili-footprint.js'
import { biliManage } from '../assets/pages/bili-manage.js'
import { systemSettings } from '../assets/pages/system-settings.js'
import { systemTools } from '../assets/pages/system-tools.js'
import { systemLogs } from '../assets/pages/system-logs.js'
import { systemData } from '../assets/pages/system-data.js'
import { systemPrinciples } from '../assets/pages/system-principles.js'
const src = (name) => readFileSync(new URL(`../assets/pages/${name}`, import.meta.url), 'utf8')

test('她·今天契约与数据源', () => {
  assert.equal(herToday.id, 'her-today')
  assert.equal(herToday.nav, 'her')
  assert.equal(herToday.slug, 'today')
  const s = src('her-today.js')
  for (const call of ["fish('status')", "fish('state')", "fish('bili/status')", "fish('tools')",
    "fish('events?limit=40')", "fish('beliefs')", "fish('home')", "fish('away')",
    "local('/api/status.log')", "fish('rules')"]) assert.match(s, new RegExp(call.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(s, /inbox\s*\?\s*fish\('inbox'\)/)
  assert.match(s, /refresh\(\{\s*inbox:\s*false\s*\}\)/)
  assert.match(s, /postFish\('wake'/)
  assert.match(s, /postFish\('say'/)
  assert.match(s, /postFish\('decide'/)
  assert.doesNotMatch(s, /persona/)
  assert.doesNotMatch(s, /innerHTML/)
})

test('她·记忆只读且分五段', () => {
  const s = src('her-memory.js')
  assert.equal(herMemory.id, 'her-memory')
  assert.equal(herMemory.slug, 'memory')
  for (const call of ["fish('events?'", "fish('diary')", "fish('reports')", "fish('beliefs')", "fish('templates')"]) {
    assert.ok(s.includes(call), call)
  }
  assert.match(s, /事件[\s\S]*日记[\s\S]*日报[\s\S]*判断[\s\S]*模板/)
  assert.doesNotMatch(s, /postFish|local\(|innerHTML/)
})

test('她·成长只读，没有调人格滑杆', () => {
  const s = src('her-growth.js')
  assert.equal(herGrowth.id, 'her-growth')
  assert.equal(herGrowth.slug, 'growth')
  for (const k of ['pendingGate', 'stageForced', 'beliefCount', 'tension', 'solidCount', 'scarCount', 'stanceReady']) {
    assert.ok(s.includes(k), k)
  }
  assert.doesNotMatch(s, /postFish|local\(|innerHTML|type:\s*'range'/)
  assert.match(s, /这里没有数值滑杆/)
})

test('B站·今天不自动扫评论，只做两个快捷开关', () => {
  const s = src('bili-today.js')
  assert.equal(biliToday.id, 'bili-today')
  assert.equal(biliToday.slug, 'today')
  for (const call of ["fish('bili/status')", "fish('comment')", "fish('comment-body?",
    "fish('history?days=", "fish('outings')", "fish('risk')", "fish('owner')", "fish('config')",
    "postFish('wake?focus=browse'", "postFish('risk'"]) assert.ok(s.includes(call), call)
  assert.match(s, /comment\s*=\s*true/)
  assert.match(s, /comment:\s*false/)
  assert.match(s, /browse:\s*\{\s*enabled/)
  assert.match(s, /comment:\s*\{\s*enabled/)
  assert.doesNotMatch(s, /browse\.perDay|comment\.perDay|persona|innerHTML/)
})

test('B站·足迹只读，视频与评论分段', () => {
  const s = src('bili-footprint.js')
  assert.equal(biliFootprint.id, 'bili-footprint')
  assert.equal(biliFootprint.slug, 'footprint')
  for (const call of ["fish('history?days=", "fish('footprint?days=", "fish('comment-body?",
    "fish('bili/status')"]) assert.ok(s.includes(call), call)
  // 封面 / 抽帧是图片响应，走 /api/fish/cover|sheet/<bvid>，不是 JSON 助手。
  assert.match(s, /\/api\/fish\/cover\//)
  assert.match(s, /\/api\/fish\/sheet\//)
  assert.match(s, /视频足迹[\s\S]*评论足迹/)
  assert.doesNotMatch(s, /postFish|local\(|innerHTML/)
})

test('B站·管理收拢 B 站配置，不回显 cookie', () => {
  const s = src('bili-manage.js')
  assert.equal(biliManage.id, 'bili-manage')
  assert.equal(biliManage.slug, 'manage')
  for (const k of ['browse.perDay', 'browse.topN', 'browse.deepRead', 'browse.danmaku',
    'browse.keywords', 'browse.window', 'browse.voices', 'video.perDay', 'video.frames',
    'comment.perDay', 'comment.replyPerDay', 'comment.scanEveryMin', 'comment.atOwner',
    'avoid.keywords', 'avoid.upMids', 'avoid.minDuration', "fish('bili/status')"]) assert.ok(s.includes(k), k)
  assert.doesNotMatch(s, /growthDays|notify\.enabled|memory\.docBudget|persona|lastShown|lastScanAt/)
  assert.match(s, /type:\s*'password'/)
  assert.match(s, /if\s*\(cookie\)/)
  assert.match(s, /postFish\('owner'/)
  assert.match(s, /postFish\('risk'/)
  assert.doesNotMatch(s, /innerHTML/)
})

test('配置表单对缺失 / 错误类型是 Null-safe 的', () => {
  const s = readFileSync(new URL('../assets/config-form.js', import.meta.url), 'utf8')
  assert.match(s, /Array\.isArray/)
  assert.match(s, /typeof\s+value\s*===\s*'boolean'/)
  assert.match(s, /parseList/)
  assert.doesNotMatch(s, /innerHTML/)
})

test('系统·设置只留成长 / 通知 / 对话 / 记忆', () => {
  const s = src('system-settings.js')
  assert.equal(systemSettings.id, 'system-settings')
  assert.equal(systemSettings.slug, 'settings')
  for (const k of ['growthDays', 'wakesPerDay', 'daily', 'diary', 'absenceAfterDays',
    'notify.enabled', 'chat.rotateAfter', 'chat.replyChars',
    'memory.docBudget', 'memory.beliefsShown', 'memory.sleepEveryDays']) assert.ok(s.includes(k), k)
  assert.doesNotMatch(s, /browse\.|video\.|comment\.|avoid\.|owner\.|tools\.restrict|observe\.|persona/)
  assert.match(s, /配置搬家/)
})
test('工具白名单只在系统·工具与规则', () => {
  const s = src('system-tools.js')
  assert.equal(systemTools.id, 'system-tools')
  assert.equal(systemTools.slug, 'tools')
  for (const k of ['tools.restrict', 'tools.allow', "fish('tools')", "fish('rules')", "fish('selfcheck?net=1')"]) {
    assert.ok(s.includes(k), k)
  }
  assert.match(s, /重启 DSH 后生效/)
  assert.doesNotMatch(s, /persona|innerHTML/)
})

test('系统·日志四分段与导出', () => {
  const s = src('system-logs.js')
  assert.equal(systemLogs.id, 'system-logs')
  assert.equal(systemLogs.slug, 'logs')
  for (const call of ["fish('events?", "local('/api/status.log')", "fish('ledger?",
    "fish('log?lines=", "/api/fish/log/export", "postFish('log/clear'"]) assert.ok(s.includes(call), call)
  assert.match(s, /她的时间线[\s\S]*人工动作[\s\S]*工具台账[\s\S]*运行日志/)
  assert.match(s, /confirm\(/)
  assert.doesNotMatch(s, /persona|innerHTML/)
})
test('系统·数据危险操作在底部，观测只在数据页', () => {
  const s = src('system-data.js')
  assert.equal(systemData.id, 'system-data')
  assert.equal(systemData.slug, 'data')
  for (const call of ["/api/fish/backup", "postFish('backup/restore'", "postFish('import'",
    "postFish('reset'", "fish('paths')", "fish('update?", "fish('avatar/info'", "postFish('avatar'",
    "observe.enabled", "observe.port", "local('/api/frames')", "local('/api/gc'"]) assert.ok(s.includes(call), call)
  assert.match(s, /输入\s*restore|confirm:\s*'restore'/)
  assert.match(s, /输入\s*reset|confirm:\s*'reset'/)
  assert.doesNotMatch(s, /browse\.|comment\.|growthDays|persona|innerHTML/)
})
test('系统·原理是静态页，不依赖插件', () => {
  const s = src('system-principles.js')
  assert.equal(systemPrinciples.id, 'system-principles')
  assert.equal(systemPrinciples.slug, 'principles')
  assert.match(s, /principle-loop\.svg/)
  assert.match(s, /principle-memory\.svg/)
  assert.doesNotMatch(s, /fish\(|postFish\(|local\(|innerHTML/)
})

test('桌宠页吸收陪看：开关即授权，上次停止原因，她看到的这一会儿', () => {
  const s = src('pet.js')
  for (const call of ["fish('presence/status')", "postFish('presence/mode'"]) assert.ok(s.includes(call), call)
  assert.match(s, /confirmOn/)
  assert.match(s, /她看到的这一会儿/)
  assert.match(s, /stopReason/)
  assert.match(s, /4 小时上限/)
  assert.match(s, /陪看没开/)
  assert.match(s, /max-run/)
  assert.doesNotMatch(s, /他/)
})

test('桌宠页外观区有气泡透明度和宽度，走 pet/config', () => {
  const s = src('pet.js')
  assert.match(s, /bubbleOpacity/)
  assert.match(s, /bubbleWidth/)
  assert.match(s, /气泡/)
})

test('陪伴页已并入桌宠页，不再有独立文件', () => {
  assert.equal(existsSync(new URL('../assets/pages/her-presence.js', import.meta.url)), false)
})

test('桌宠页：状态、动作、外观、陪伴会话四块齐全', async () => {
  const { herPet } = await import('../assets/pages/pet.js')
  const s = src('pet.js')
  assert.equal(herPet.id, 'her-pet')
  assert.equal(herPet.slug, 'pet')
  for (const call of ["fish('pet/state')", "postFish('pet/act'", "postFish('pet/config'", "postFish('pet/rotate'"]) assert.ok(s.includes(call), call)
  assert.match(s, /在线|离线/)
  assert.match(s, /皮肤/)
  assert.doesNotMatch(s, /innerHTML|他/)
  // 七个动作试演按钮搬到桌宠页，原来在陪伴页的覆盖不丢。
  for (const m of ['waving', 'thinking', 'working', 'result', 'waiting', 'success', 'error']) {
    assert.ok(s.includes(m), m)
  }
})

test('桌宠页按在线壳上报目录分组试演动作，并提供休息覆盖', () => {
  const s = src('pet.js')
  assert.match(s, /s\.actions/)
  assert.match(s, /onclick:\s*\(ev\)\s*=>\s*act\(\{\s*action:\s*SPEC\.registeredActionSelect\.value\s*\}/)
  assert.match(s, /postFish\('pet\/act',\s*payload\)/)
  assert.match(s, /postFish\('pet\/rest'/)
  assert.match(s, /optgroup/)
  assert.match(s, /桌宠已上报/)
  assert.match(s, /sleep|wake|auto/)
})

test('桌宠页有「仅打开桌宠」链接，走 bigfishpet 协议且不碰陪看', () => {
  const s = src('pet.js')
  assert.match(s, /仅打开桌宠/)
  assert.match(s, /href: 'bigfishpet:\/\/open'/)
  assert.doesNotMatch(s, /openPet[^\n]*presence\/mode/)
})

test('工作台时间统一走本地格式化', () => {
  for (const f of ['pet.js', 'overview.js', 'her-today.js', 'system-logs.js', 'data.js', 'system-data.js']) {
    const s = src(f)
    assert.doesNotMatch(s, /\.slice\(11, 16\)/, f)
    assert.doesNotMatch(s, /text: row\.at\b/, f)
    assert.doesNotMatch(s, /\$\{info\.at \|\| ''\}/, f)
  }
})

test('桌宠页有托管模式卡，开关走 host-cua/mode 并点名终端/浏览器风险', () => {
  const s = src('pet.js')
  assert.match(s, /fish\('host-cua\/status'\)/)
  assert.match(s, /postFish\('host-cua\/mode'/)
  assert.match(s, /托管/)
  assert.match(s, /15 分钟/)
  assert.match(s, /background|后台/)
  assert.match(s, /detail/)
  assert.match(s, /input/)
  assert.match(s, /终端/)
  assert.match(s, /shell|网页/)
  assert.match(s, /actionCount|已操作/)
})

test('桌宠页有实验性托管入口，显示后端并可直达托管卡', () => {
  const s = src('pet.js')
  assert.match(s, /实验性/)
  assert.match(s, /hostCuaEntry/)
  assert.match(s, /backend/)
  assert.match(s, /去托管卡/)
  assert.match(s, /开启托管（实验）/)
})

test('桌宠页托管卡：profile、托管屏、白名单、候选、当前托管齐全', () => {
  const s = src('pet.js')
  for (const call of [
    "fish('host-cua/status')", "fish('host-cua/displays')", "fish('host-cua/visual')",
    "fish('config')", "postFish('config'",
  ]) assert.ok(s.includes(call), call)
  for (const k of [
    'hostCua', 'profile', 'textarea', '保存白名单', '加入白名单', '候选', '当前托管',
    'desk_state', 'desk_look', 'desk_claim', 'desk_dismiss', '读不到显示器',
    'assist', 'worker', 'pilot',
  ]) assert.ok(s.includes(k), k)
  // denied 候选才有「加入白名单」入口；接管与否留给模型。
  assert.match(s, /'denied'/)
  assert.match(s, /addCandidateToWhitelist/)
  assert.doesNotMatch(s, /innerHTML/)
})

test('桌宠页 profile / 屏幕 / 白名单只 patch hostCua，不改页面 id/nav', () => {
  const s = src('pet.js')
  assert.match(s, /postFish\('config',\s*\{\s*hostCua:\s*\{\s*profile:/)
  assert.match(s, /postFish\('config',\s*\{\s*hostCua:\s*\{\s*display:/)
  assert.match(s, /postFish\('config',\s*\{\s*hostCua:\s*\{\s*apps:/)
  assert.match(s, /id:\s*'her-pet'/)
  assert.match(s, /nav:\s*'her'/)
  assert.match(s, /slug:\s*'pet'/)
  // 候选轮询要能在离开 / 页面卸载时收掉。
  assert.match(s, /stopVisualPoll/)
  assert.match(s, /pagehide/)
})

test('桌宠页白名单 trim/去重，保存失败保留输入，轮询不重建候选 DOM', () => {
  const s = src('pet.js')
  assert.match(s, /function parseHostCuaApps/)
  assert.match(s, /split\(\/\\r\?\\n\//)
  assert.match(s, /seen\.has\(name\)/)
  assert.match(s, /输入还留着/)
  // 失败后重新置 dirty，防止配置回填覆盖用户文本。
  assert.match(s, /保存失败时不改 textarea[\s\S]*SPEC\.hostCuaAppsDirty = true/)
  // 保存成功但用户在请求期间又改了，也不覆盖。
  assert.match(s, /keepUserText/)
  // 内容签名不变时不重建列表，避免把「加入白名单」按钮换掉。
  assert.match(s, /hostCuaCandidatesSignature/)
  assert.match(s, /hostCuaTargetsSignature/)
})
