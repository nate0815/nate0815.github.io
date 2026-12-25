/* Stop hook：收工前檢查文件是否已回填。
 *
 * 為什麼需要這支：文件分工規則寫在 AGENTS.md「收工前要回填文件」與 doc-sync skill，
 * 但規則只存在於文字裡，靠人（或 AI）在收工時記得 —— 這一定會漏。
 * 這支由 Claude Code 在每輪回答結束前執行，不依賴任何人記得。
 * (移植自 doc-system-kit。kit 版同時給 Codex CLI 用;本站只用 Claude Code,邏輯不變。)
 * 放在工具中立的 `.agents/hooks/`,由 .claude/settings.json 的 Stop hook 呼叫。
 *
 * 判斷很機械：觸發清單有異動 && 之後沒動過閘門檔 → 擋下並要求回填。
 * 「異動」＝還沒 commit 的變動 ＋ 這條分支上還沒進 main 的 commit(2026-12-25 跟 kit 同步)。
 * 拿 DEVLOG 當唯一閘門，是因為規則本身就要求「全部都要回這裡補一則」。
 *
 * 沒有 hook 的環境(網頁對話、Cowork 之類)不會有人呼叫這支,要由 AI 自己跑:
 *   node .agents/hooks/doc-sync-check.mjs --check
 * 判斷完全一樣,一定會印出結論;沒過 exit 1,查不了 exit 2。
 *
 * 語意判斷（實作是否牴觸 DESIGN 規格）不在這裡做 —— 那要讀得懂文意，
 * 是 doc-sync skill 的工作；本檔只做「有沒有回填」這種比對得出來的事。
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/* ══════════ 本站的設定,只需要改這一段 ══════════ */

/** 任一有異動就要求回填。順序即回報順序。結尾帶 `/` 視為目錄前綴。
 *  新增會影響網站行為的資料夾或設定檔時,記得加進來。 */
const TRIGGERS = [
  // 網站的程式、樣式、設定與 AI 代改的固定內容。
  // ⚠️ 刻意不含 source/_posts/:使用者自己發文不該被要求寫 DEVLOG。
  'scripts/',
  'source/css/',
  'source/js/',
  'source/_data/',
  'source/about/',
  'source/portfolio/',
  '_config.yml',
  '_config.fluid.yml',
  'package.json',
  '.github/',
  // 規格與文件、AI 守則本身
  'doc/DESIGN.md',
  'doc/TECH.md',
  'doc/WORKFLOW.md',
  'AGENTS.md',
  'CLAUDE.md',
  'README.md',
  '.agents/',
  '.claude/settings.json',
]

/** 閘門:這些**任一**有動就放行,全都沒動才擋。
 *  本站的 DEVLOG 沒有拆檔(時序紀錄直接加在 doc/DEVLOG.md 最上面),所以只有這一項。 */
const GATE = ['doc/DEVLOG.md']
/** 規格正本：出現在異動清單時多帶一段提醒。 */
const SPEC = 'doc/DESIGN.md'

/** 長命分支。已經在這些分支（或它們的 origin/ 版本）裡的 commit 不再檢查。
 *  就在長命分支上工作時，只拿 origin/ 的版本比，等於檢查「還沒 push 的 commit」。 */
const BASES = ['main']

/** 收件匣提醒:本站的 TECH 沒有收件匣,找不到這個標題就不會提醒。 */
const INBOX = { file: 'doc/TECH.md', heading: '目前收件匣', limit: 10 }

/* ══════════════════ 以下不必改 ══════════════════ */

const MANUAL = process.argv.includes('--check')

/** 檢查工具壞掉不該卡住工作 —— 當 hook 跑時，任何意外都靜默放行。
 *  手動跑相反：沉默會被當成通過，所以一定要講出來。 */
function bail(why) {
  if (MANUAL) {
    writeFileSync(1, `⚠ 查不了：${why}。請照 doc-sync skill「沒有 hook 時的收工清單」人工核對。\n`)
    process.exit(2)
  }
  process.exit(0)
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

const root = () => input.cwd || process.cwd()

/** core.quotepath=false：否則非 ASCII 檔名會被跳脫成 \345\225\237... 比對不到。 */
function git(...args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', '-C', root(), ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
  })
}

const unquote = (p) => p.replace(/^"|"$/g, '')

/** 工作區的異動：[{ path, deleted }]。
 *  --no-renames：改名拆成「刪舊檔＋加新檔」，把程式搬出觸發目錄才抓得到。
 *  -uall：未追蹤的目錄要展開成逐檔，否則整個 doc/ 只會是一行 "?? doc/"，抓不到 DEVLOG。 */
function dirtyChanges() {
  return git('status', '--porcelain', '-uall', '--no-renames')
    .split('\n')
    .filter(Boolean)
    .map((l) => ({ path: unquote(l.slice(3).trim()), deleted: l.slice(0, 2).includes('D') }))
}

/** 還沒進長命分支的 commit，新的在前：[[{ path, deleted }], …]。
 *  找不到可以比的基準（沒有 remote 又直接在 main 上）就回空陣列，退回只看工作區。 */
function branchCommits() {
  try {
    const refs = git('for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes')
      .split('\n')
    const current = git('rev-parse', '--abbrev-ref', 'HEAD').trim()
    const bases = BASES.flatMap((b) => ['origin/' + b, b]).filter(
      (b) => b !== current && refs.includes(b)
    )
    // 在長命分支上時，要有它自己的 origin/ 版本才知道哪些是新的
    if (BASES.includes(current) && !bases.includes('origin/' + current)) return []
    if (bases.length === 0) return []
    return git('log', '-n', '200', '--no-merges', '--no-renames', '--name-status', '--format=%x00', 'HEAD', '--not', ...bases)
      .split('\0')
      .slice(1)
      .map((block) =>
        block
          .split('\n')
          .filter((l) => l.includes('\t'))
          .map((l) => ({ path: unquote(l.split('\t')[1]), deleted: l.startsWith('D') }))
      )
  } catch {
    return [] // 沒有任何 commit、detached HEAD 等：退回只看工作區
  }
}

let input = {}
if (!MANUAL) {
  try {
    input = JSON.parse(readStdin())
  } catch {
    bail()
  }
}

// 迴圈守門：已經擋過一次就放行。
// Claude Code 連續擋 8 次會強制覆蓋本 hook，這行讓同一批變動只擋一次。
if (input.stop_hook_active === true) bail()

/** 路徑是否命中清單。結尾帶 `/` 的項目視為目錄前綴，其餘要完全相等。 */
const matches = (f, list) => list.some((t) => (t.endsWith('/') ? f.startsWith(t) : f === t))

let top, dirty
try {
  top = git('rev-parse', '--show-toplevel').trim()
  dirty = dirtyChanges()
} catch {
  bail('這裡不是 git repo，或找不到 git')
}

const read = (f) => readFileSync(join(top, f), 'utf8')

/** 算不算真的回填：刪掉閘門檔、或留一個空檔都不算。 */
function isBackfill({ path, deleted }) {
  if (deleted || !matches(path, GATE)) return false
  try {
    return read(path).trim() !== ''
  } catch {
    return true // 那個 commit 之後檔案又被搬走了，當時有寫就算
  }
}

const commits = branchCommits()

// 從現在往回看，直到遇見最近一次回填；中間動到觸發清單的都還沒回填。
// 同一個 commit 同時動了程式與閘門檔，算已回填。
const hits = new Set()
for (const changes of [dirty, ...commits]) {
  if (changes.some(isBackfill)) break
  for (const c of changes) if (matches(c.path, TRIGGERS)) hits.add(c.path)
}
const hit = [...hits]

/** 收件匣超過上限就回一句提醒，否則回 null。只在這條分支動過那個檔時才數。 */
function inboxNotice() {
  if (![dirty, ...commits].flat().some((c) => c.path === INBOX.file)) return null
  let count = 0
  let level = 0
  try {
    for (const line of read(INBOX.file).split(/\r?\n/)) {
      const h = /^(#+)\s+(.*)/.exec(line)
      if (h && level && h[1].length <= level) break
      if (h && h[2].includes(INBOX.heading)) level = h[1].length
      else if (level && /^[-*] /.test(line)) count++
    }
  } catch {
    return null
  }
  if (count <= INBOX.limit) return null
  return `${INBOX.file} 的收件匣有 ${count} 條，超過上限 ${INBOX.limit} 條：發 PR 前請整併（整段搬進對應章節，不重新措辭）。`
}

const notice = inboxNotice()

if (hit.length === 0) {
  if (MANUAL) {
    // 規格的確認框在沒有 hook 的環境不會跳，所以回填過也要再提醒一次
    const spec = [dirty, ...commits].flat().some((c) => c.path === SPEC)
    const extra = [notice, spec && `${SPEC} 有異動：確認這次改動是人點頭過的，不是 AI 自行對齊實作。`]
    writeFileSync(1, ['✅ 可以收工：沒有未回填的異動。', ...extra.filter(Boolean).map((l) => '⚠ ' + l)].join('\n') + '\n')
  } else if (notice) {
    // systemMessage 是兩種工具共通的欄位：顯示給人看，不擋、也不會讓 AI 繼續動作
    writeFileSync(1, JSON.stringify({ systemMessage: notice }))
  }
  process.exit(0)
}

const lines = [
  '文件還沒回填就想結束。以下檔案有異動（含已 commit 的），之後 ' + GATE.join('／') + ' 都沒動：',
  '',
  ...hit.map((f) => '  - ' + f),
  '',
  '請執行 doc-sync skill 完成回填。重點順序：',
  '  1. 先拿這次變動對 ' + SPEC + ' —— 有牴觸就停下來回報等裁決，不要自行改 DESIGN',
  '  2. 沒牴觸再照路由表回填 TECH／WORKFLOW／README',
  '  3. 最後在 doc/DEVLOG.md 最上面加一段(做了什麼/為什麼/踩到的坑/待辦)',
]

if (notice) lines.push('', '⚠ ' + notice)

if (hit.includes(SPEC)) {
  lines.push(
    '',
    '⚠ ' + SPEC + ' 被改動了 —— 這是規格正本。請確認：',
    '  (a) 這次改動是人裁決過的，不是 AI 自行對齊實作',
    '  (b) DESIGN 開頭的「最後更新」已改日期,DEVLOG 寫明改了什麼與為什麼'
  )
}

if (MANUAL) {
  writeFileSync(1, '⛔ 還不能收工。\n' + lines.join('\n') + '\n')
  process.exit(1)
}

writeFileSync(1, JSON.stringify({ decision: 'block', reason: lines.join('\n') }))
