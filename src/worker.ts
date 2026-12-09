// The plugin's worker: the CLI bridge, orchestration snapshot, gate/task management and
// template materialization. Runs for as long as the plugin is enabled (it owns a status
// bar item), polls a light refresh, and pushes 'state.changed' to open panels.
import { Bridge, BridgeError, causeOf, expandHome, realPath, shellPath, sleep, tail } from './bridge'
import type { WfCoordinatorCard, WfGate, WfJob, WfRun, WfSnapshot, WfSpecialist, WfStep, WfTask, WfTemplate, WfWorker } from './protocol'
import { applyPlaceholders, materialize, parseTemplate, rechecksDue, topoUnits } from './workflow'
import { parseYaml, type YamlValue } from './yaml'
import { homedir } from 'node:os'
import { existsSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as zlib from 'node:zlib'
import type { OrcaWorkerApi } from 'orca/worker'

/** Встроенная библиотека — `workflows/` и `workers/` в папке самого плагина: они приезжают
 *  вместе с установкой, поэтому видны на любой машине без настройки. Установленный плагин
 *  лежит в каталоге с хешем содержимого, и обновление подменяет его целиком — писать во
 *  встроенную библиотеку нельзя, для своей нужен каталог из настройки `libraryDir`.
 *  null — воркер загружен не из файла. */
function bundledLibrary(): string | null {
  try {
    const url = (import.meta as unknown as { url?: string }).url
    if (!url || !url.startsWith('file:')) return null
    return fileURLToPath(new URL('../workflows', url))
  } catch {
    return null
  }
}

/** Швы тестов: где встроенная библиотека, что существует и как создаётся каталог. */
export const librarySeams = {
  bundledDir: (): string | null => bundledLibrary(),
  exists: (path: string): boolean => existsSync(path),
  ensure: (path: string): void => mkdirSync(path, { recursive: true })
}

/** Швы тестов для уборки брошенных ранов (воркспейс удалён). */
export const orphanSeams = {
  now: (): number => Date.now(),
  /** Как часто смотреть. */
  sweepMs: 30_000,
  /** Ран должен выглядеть брошенным столько времени подряд — две проверки в разные моменты. */
  confirmMs: 60_000,
  /** Каталог воркспейса создан позже рана больше чем на это — воркспейс удалили и подняли заново. */
  rebornMs: 10 * 60_000,
  sweep: null as null | ((now?: number) => Promise<string[]>)
}

/** Test seam: один тик кодового автопилота (ран без агента-координатора) — гоняется в тестах
 *  напрямую и до конца, без таймера обновления. */
export const pilotSeams = { tick: null as null | ((runId: string, snap: WfSnapshot) => Promise<void>) }

/** Заголовок терминала-помощника моста (см. Bridge): не координатор ни в каком поколении. */
const HELPER_TITLE = 'workflow-view-runner'

const DEFAULT_REFRESH_MS = 10_000
const MIN_REFRESH_MS = 2_000
const MAX_REFRESH_MS = 120_000

function clampRefresh(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return DEFAULT_REFRESH_MS
  return Math.min(MAX_REFRESH_MS, Math.max(MIN_REFRESH_MS, Math.round(n)))
}

type Envelope<T> = { ok: boolean; result: T; error?: { message?: string } }

/** Ответ `orca agent launch --json` (result). Orca ≥ 1.4.287 кладёт хендл терминала в
 *  `outcome.handle` и отчитывается о промте; раньше хендл был в `terminal.handle`. */
type OrcaLaunchResult = {
  outcome?: { kind?: string; handle?: string }
  terminal?: { handle?: string }
  terminalId?: string
  prompt?: { delivery?: string; outcome?: string }
}
/** `prompt.outcome` запуска, при котором Орка считает промт доставленным (её руководство по
 *  handoff): `journaled` — сессия-чат, `handed-to-terminal` — терминал. */
const PROMPT_DELIVERED = new Set(['journaled', 'handed-to-terminal'])
/** Заголовок вкладки голого шелла: так называется терминал, в котором агент не поднялся.
 *  Агенты называют вкладку по-разному (Claude Code — собой, antigravity — «Terminal 2»),
 *  поэтому положительный список имён здесь не годится — только отрицательный. */
const BARE_SHELL_TITLE = /^(|terminal(\s*\d+)?|shell|zsh|bash|sh|fish|cmd|powershell|pwsh)$/i

export type CoordinatorCardLike = { agent: string; model: string | null; effort: string | null } | undefined
export type CoordinatorLaunch = {
  agent: string
  model: string | null
  effort: string | null
  /** 'form' — агент выбран в форме; 'card' — по карточке координатора; 'default' — ни того, ни другого. */
  source: 'form' | 'card' | 'default'
}
/** Кем запускать координатора. `formAgent` пуст — «по карточке»: карточка целиком (агент,
 *  модель, effort). Агент выбран в форме — это решение человека здесь и сейчас, оно сильнее
 *  карточки; модель и effort карточки к другому агенту не приделываем: модель — из формы или
 *  своя у агента по умолчанию.
 *  Effort едет только вместе с моделью (так требует Орка: `--effort` без `--model` отказ):
 *  своя модель из формы — effort из формы, иначе умолчание агента; карточная пара агент +
 *  модель — effort карточки, если формой не задан свой. Без модели усилий нет.
 *  До этого карточка перекрывала форму: выбранный в форме antigravity уходил лишь в шаги,
 *  а координатор поднимался по карточке (claude · opus). */
/** Отказ Орки в выводе команды. CLI с `--json` печатает конверт `{ ok: false, error: { code,
 *  message } }` на stdout (stderr пуст), а без него остаётся только «Command failed: bash -c …»
 *  со всей командой — у запуска координатора там целый бриф. Достаём код и текст Орки. */
export function orcaRefusal(error: unknown): { code: string; message: string } | null {
  const held = error as { stdout?: unknown; stderr?: unknown } | null
  const output = [held?.stdout, held?.stderr].filter((part): part is string => typeof part === 'string').join('\n')
  for (let i = output.length - 1; i >= 0; i--) {
    if (output[i] !== '{') continue
    try {
      const doc = JSON.parse(output.slice(i)) as { ok?: unknown; code?: unknown; message?: unknown; error?: { code?: unknown; message?: unknown } }
      const code = doc.error?.code ?? doc.code
      const message = doc.error?.message ?? doc.message
      if (doc.ok === false && typeof code === 'string' && typeof message === 'string') return { code, message }
    } catch {
      // не JSON с этой скобки — смотрим предыдущую
    }
  }
  return null
}

/** Модель из каталога Орки. `label` — имя, каким его видит Орка (алиас `opus` → «glm-5.4»);
 *  `efforts` — уровни погружения, которые модель поддерживает, `effortsKnown` — каталог их знает
 *  (у модели без рассуждений списка нет); `defaultEffort` — умолчание агента для этой модели. */
export type CatalogModel = {
  id: string
  label: string
  agent: string
  efforts: string[]
  effortsKnown: boolean
  defaultEffort: string | null
  isDefault: boolean
}

/** Уровни погружения, которые Орка ПРИНИМАЕТ ПРИ ЗАПУСКЕ (`orca agent launch --effort`). Орка
 *  сверяет их не с каталогом моделей, а со своим встроенным каталогом опций агента; у antigravity
 *  он от модели не зависит: low / medium / high (умолчание high). xhigh, который каталог моделей
 *  приписывает gemini-4-neon, Орка отклоняет: «Agent antigravity model gemini-4-neon does not
 *  support effort xhigh». У остальных агентов верим каталогу моделей (у claude он совпадает с меню
 *  Орки); ни того, ни другого — уровень не проверяем. */
const AGENT_EFFORTS: Record<string, string[]> = { antigravity: ['low', 'medium', 'high'] }
function launchEfforts(agent: string, model: string | null, catalog: CatalogModel[]): { levels: string[]; known: boolean } {
  const fixed = AGENT_EFFORTS[agent]
  if (fixed) return { levels: fixed, known: true }
  const entry = model ? catalog.find((m) => m.agent === agent && m.id === model) : undefined
  return entry && entry.effortsKnown ? { levels: entry.efforts, known: true } : { levels: [], known: false }
}

export function coordinatorLaunch(
  card: CoordinatorCardLike,
  formAgent: string,
  formModel: string,
  formEffort: string,
  fallbackAgent: string
): CoordinatorLaunch {
  const cardAgent = card?.agent ?? null
  const cardModel = cardAgent ? card?.model ?? null : null
  const cardEffort = cardModel ? card?.effort ?? null : null
  const agent = formAgent !== '' ? formAgent : cardAgent ?? fallbackAgent
  const model = formModel !== '' ? formModel : formAgent === '' ? cardModel : null
  const effort = !model ? null : formEffort !== '' ? formEffort : agent === cardAgent && model === cardModel ? cardEffort : null
  return { agent, model, effort, source: formAgent !== '' ? 'form' : cardAgent ? 'card' : 'default' }
}

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary)
}

function fromBase64(text: string): string {
  const bytes = Uint8Array.from(atob(text.replace(/\s+/g, '')), (c) => c.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

/** Pulls the first JSON document out of terminal output that may carry markers around it. */
function extractJson(text: string): string {
  const trimmed = text.trim()
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  return first >= 0 && last > first ? trimmed.slice(first, last + 1) : trimmed
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

/** The concise CLI view packs arrays (deps, options) as JSON strings; accept both shapes. */
function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value === 'string' && value.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? parsed.map(String) : []
    } catch {
      return []
    }
  }
  return []
}

function field(record: Record<string, unknown>, ...names: string[]): unknown {
  for (const name of names) {
    if (record[name] !== undefined && record[name] !== null) return record[name]
  }
  return null
}

let stopTimer: (() => void) | null = null
let activeBridge: Bridge | null = null

/** Test seam: the agent boot wait before verifying the coordinator terminal. */
export const coordLaunch = { bootWaitMs: 8_000 }
/** Test seam: сколько ждать, пока координатор выполнит решение из письма, и как часто перечитывать гейт. */
export const coordGate = { waitMs: 30_000, pollMs: 2_000 }

export default function activate(orca: OrcaWorkerApi): void {
  const bridge = new Bridge(orca)
  activeBridge = bridge
  let everUsed = false
  let refreshing = false
  // Эпоха панели: растёт при каждом перезапуске воркера (dev reload, вкл/выкл плагина).
  // Открытая панель запоминает эпоху своей загрузки и при несовпадении перезагружает
  // документ сама — иначе после dev-reload живёт «зомби» со старым JS и старым состоянием.
  let panelEpoch = Date.now()
  void orca.storage.get('panel.epoch').then((stored) => {
    const next = (typeof stored === 'number' ? stored : 0) + 1
    panelEpoch = next
    void orca.storage.set('panel.epoch', next).catch(() => undefined)
  }).catch(() => undefined)
  let lastSnapshot = ''
  stopTimer = null

  // ---- bridge helpers -------------------------------------------------------------------------

  async function cli<T>(command: string, timeoutMs?: number): Promise<T> {
    const envelope = await bridge.json<Envelope<T>>(command, timeoutMs)
    if (envelope && envelope.ok === true) return envelope.result
    throw new BridgeError(
      (envelope && envelope.error && envelope.error.message) || `команда не удалась: ${command.slice(0, 120)}`,
      'cli_error'
    )
  }

  // ---- snapshot --------------------------------------------------------------------------------

  /** Storage reads on the request path are raced: a hung storage call must not take the
   *  request (and the bridge queue behind it) down with it. */
  function storageGet<T>(key: string): Promise<T | null> {
    return Promise.race([
      orca.storage.get(key).catch(() => null),
      sleep(3_000).then(() => null)
    ]) as Promise<T | null>
  }

  /** Раны с путём воркспейса, записанным при подъёме (а не вычисленным по имени): только такой
   *  путь уборка брошенных ранов считает надёжным. Заполняется в listRuns. */
  const runPathStored = new Set<string>()

  async function listRuns(): Promise<WfRun[]> {
    const result = await cli<{ runs?: unknown } | unknown[]>('orca orchestration run-list --limit 20 --json')
    const rows: Record<string, unknown>[] = Array.isArray(result)
      ? (result as Record<string, unknown>[])
      : asArray<Record<string, unknown>>(result.runs)
    // Несколько ранов могут делить один ворктри (перезапуски в одно имя): панель привязывается
    // к новейшему. created_at в строках CLI нет — одним запросом из orchestration.db.
    const runCreatedAt = new Map<string, string>()
    const runUpdatedAt = new Map<string, string>()
    // Живые сессии ранов: координаторский чат (handle среди живых терминалов Орки) и
    // работающие воркеры — история помечает активные, чтобы человек не снёс ран под агентом.
    // Handle в базе живёт и после смерти чата, поэтому сверяем со списком терминалов.
    const runHandle = new Map<string, string>()
    const runSessionLive = new Map<string, boolean>()
    const runSession = new Map<string, string>()
    const runLive = new Map<string, number>()
    try {
      const db = `${homedir()}/Library/Application Support/orca/orchestration.db`
      const created = await bridge.run(
        `sqlite3 ${shellQuote(db)} "SELECT id, created_at, updated_at FROM runs;"`
      )
      for (const line of created.split('\n')) {
        const parts = line.split('|')
        if (parts.length >= 2) {
          runCreatedAt.set(parts[0].trim(), parts[1].trim())
          if (parts.length >= 3) runUpdatedAt.set(parts[0].trim(), parts[2].trim())
        }
      }
      const coords = await bridge.run(
        `sqlite3 ${shellQuote(db)} "SELECT id, coordinator_handle, coordinator_orca_session_id, coordinator_orca_session_id_generation, consumer_generation FROM runs;"`
      )
      for (const line of coords.split('\n')) {
        const parts = line.split('|')
        if (parts.length < 5) continue
        const [id, handle, sessionId, gen, consumer] = parts.map((x) => x.trim())
        // Терминал-помощник моста не координатор: движок записывает его после прямого действия
        // панели над раном без координатора (run-use от помощника). Считать его координатором —
        // значит показывать «у рана есть координатор» и слать решения гейтов в спящий sleep.
        if (handle !== '' && handle !== bridge.bridgeHandle) runHandle.set(id, handle)
        if (sessionId !== '') runSession.set(id, sessionId)
        runSessionLive.set(id, sessionId !== '' && gen !== '' && gen === consumer)
      }
      const live = await bridge.run(
        `sqlite3 ${shellQuote(db)} "SELECT dc.run_id, COUNT(*) FROM worker_dispatches wd JOIN dispatch_contexts dc ON wd.dispatch_id = dc.id WHERE wd.state IN ('starting','ready') GROUP BY dc.run_id;"`
      )
      for (const line of live.split('\n')) {
        const bar = line.indexOf('|')
        if (bar > 0) runLive.set(line.slice(0, bar).trim(), Number(line.slice(bar + 1).trim()) || 0)
      }
    } catch {
      // без дат панель возьмёт первый подходящий ран ворктри, как раньше
    }
    runPathStored.clear()
    let liveTerminals: Set<string> | null = null
    if (runHandle.size > 0) {
      try {
        const listing = await bridge.json<{ result?: { terminals?: Array<{ handle?: string; title?: string; agentIdentity?: string | null }> } }>('orca terminal list --json')
        // Координатор — агент, и Орка помечает терминал агента строкой agentIdentity. Голый шелл
        // этого поля не несёт вовсе (в JSON его нет): терминал-помощник моста (движок записывает
        // его после прямого действия панели — run-use от помощника; после перезапуска Орки он
        // называется «Terminal N») координатором не бывает, и мёртвый ран не должен выглядеть
        // «с сессией».
        liveTerminals = new Set(
          (listing.result?.terminals ?? [])
            .filter((t) => typeof t.agentIdentity === 'string' && t.agentIdentity !== '')
            .map((t) => t.handle as string)
        )
      } catch {
        // мост занят — считаем чаты по handle как живые (лучше лишний бейдж, чем ложное «можно удалять»)
      }
    }
    const out: WfRun[] = []
    for (const row of rows) {
      const runId = String(field(row, 'runId', 'id') ?? '')
      let projectPath: string | null = null
      let worktreePath: string | null = null
      try {
        const meta = await storageGet<{ projectPath?: unknown; worktreePath?: unknown }>(`runmeta.${runId}`)
        if (meta && typeof meta === 'object') {
          const wp = meta.worktreePath
          if (typeof wp === 'string' && wp !== '') {
            worktreePath = wp
            runPathStored.add(runId)
          }
        }
        if (meta && typeof meta === 'object') {
          const path = meta.projectPath
          if (typeof path === 'string' && path !== '') projectPath = realPath(path)
        }
        // AutoState knows the run's own worktree even when runmeta already carried the project.
        const auto = await storageGet<{ repoPath?: unknown; worktreeName?: unknown; worktreePath?: unknown }>(`auto.${runId}`)
        if (auto && typeof auto === 'object') {
          const path = auto.repoPath
          if (!projectPath && typeof path === 'string' && path !== '') projectPath = realPath(path)
          if (typeof auto.worktreePath === 'string' && auto.worktreePath !== '') {
            worktreePath = auto.worktreePath
            runPathStored.add(runId)
          } else if (worktreePath === null && typeof auto.worktreeName === 'string' && typeof path === 'string' && path !== '') {
            worktreePath = `${homedir()}/orca/workspaces/${path.split('/').filter(Boolean).pop()}/${auto.worktreeName}`
          }
        }
      } catch {
        // metadata is an extra; the run still lists without a project
      }
      const handle = runHandle.get(runId)
      out.push({
        runId,
        objective: String(field(row, 'objective') ?? ''),
        projectPath,
        worktreePath,
        createdAt: runCreatedAt.get(runId) ?? null,
        updatedAt: runUpdatedAt.get(runId) ?? null,
        hasCoordinator:
          (runSessionLive.get(runId) ?? false) ||
          (handle !== undefined && (liveTerminals === null || liveTerminals.has(handle))),
        liveWorkers: runLive.get(runId) ?? 0,
        coordinatorSessionId: runSession.get(runId) ?? null,
        coordinatorTerminal: handle ?? null
      })
    }
    return out
  }

  /** Задачи рана, закрытые БЕЗ выполнения, — из базы движка, одним запросом. В движке такая
   *  задача completed, а статуса «пропущен» у него нет. Два признака: результат помечен
   *  «ПРОПУЩЕН» (так закрывает координатор ненужные подшаги и наш пропуск через гейт) либо
   *  работа по ней не начиналась — ни своего запуска, ни запуска её частей: задача шага с
   *  РОЕМ сама не запускается, работу делают её дочерние задачи (--parent), и закрывается она
   *  сводкой, когда части выполнены, — это выполненный шаг, а не пропущенный. `note` — начало
   *  результата (почему закрыта). База недоступна — пусто: остаётся запись плагина `skipped.<run>`. */
  async function closedUnstarted(runId: string): Promise<Map<string, { marked: boolean; note: string | null }>> {
    const out = new Map<string, { marked: boolean; note: string | null }>()
    if (!/^run_[A-Za-z0-9]+$/.test(runId)) return out
    try {
      const db = `${homedir()}/Library/Application Support/orca/orchestration.db`
      const ownRun = 'EXISTS (SELECT 1 FROM dispatch_contexts d WHERE d.task_id = t.id)'
      const partRun = 'EXISTS (SELECT 1 FROM tasks k JOIN dispatch_contexts dk ON dk.task_id = k.id WHERE k.parent_id = t.id)'
      const marked = "trim(t.result) LIKE 'ПРОПУЩЕН%'"
      const raw = await bridge.run(
        `sqlite3 -readonly ${shellQuote(db)} "SELECT t.id, ${marked}, substr(replace(trim(t.result), char(10), ' '), 1, 240), ${ownRun}, ${partRun} FROM tasks t WHERE t.run_id = '${runId}' AND t.status = 'completed';"`
      )
      for (const line of raw.split('\n')) {
        // Столбцы: id | пометка | начало результата (в нём тоже бывает «|») | свой запуск | запуск частей.
        const [id, isMarked, ...rest] = line.split('|')
        if (!id?.startsWith('task_') || rest.length < 2) continue
        const isMarkedRow = isMarked === '1'
        const ownRun = rest[rest.length - 2] === '1'
        const partRun = rest[rest.length - 1] === '1'
        if (!isMarkedRow && (ownRun || partRun)) continue // выполнена — сама или частями
        // Причина — текст без самой пометки: «ПРОПУЩЕН: почему» → «почему».
        const note = (rest.slice(0, -2).join('|') || '').replace(isMarkedRow ? /^ПРОПУЩЕН\s*[:—-]?\s*/i : /^\s+/, '')
        out.set(id, { marked: isMarkedRow, note: note || null })
      }
    } catch {
      // база недоступна — пропуски остаются по записи плагина
    }
    return out
  }

  async function snapshot(runId: string | null): Promise<WfSnapshot> {
    const at = Date.now()
    const runs = await listRuns()
    if (!runId) {
      return { at, run: null, tasks: [], gates: [], workers: [], error: null, pilot: null }
    }
    const run = runs.find((r) => r.runId === runId) ?? (runId ? { runId, objective: '', projectPath: null, worktreePath: null, createdAt: null } : null)
    const [taskRows, readyRows, gateRows, workerRows] = await Promise.all([
      cli<{ tasks?: unknown }>(`orca orchestration task-list --run ${shellQuote(runId)} --json`),
      cli<{ tasks?: unknown }>(`orca orchestration task-list --run ${shellQuote(runId)} --ready --brief --json`),
      cli<{ gates?: unknown }>(`orca orchestration gate-list --run ${shellQuote(runId)} --full --json`),
      cli<{ workers?: unknown; dispatches?: unknown }>(`orca orchestration worker-list --run ${shellQuote(runId)} --json`)
    ])
    const readyIds = new Set(
      asArray<Record<string, unknown>>(readyRows.tasks).map((row) => String(field(row, 'id') ?? ''))
    )
    const tasks: WfTask[] = asArray<Record<string, unknown>>(taskRows.tasks).map((row) => {
      const id = String(field(row, 'id') ?? '')
      const rawStatus = String(field(row, 'status') ?? 'unknown')
      const dispatch = String(field(row, 'dispatchId') ?? '') || null
      return {
        id,
        title: String(field(row, 'taskTitle', 'title') ?? ''),
        status: dispatch ? 'dispatched' : readyIds.has(id) ? 'ready' : normalizeStatus(rawStatus),
        deps: stringList(field(row, 'deps')),
        order: null,
        optional: false,
        swarm: { enabled: false, limit: null },
        expectsVerdict: false,
        skipped: false,
        dispatchId: dispatch,
        agent: null,
        model: null,
        fallback: [],
        parentTaskId: null
      }
    })
    // Template config from instantiate: agent and model per task, when we raised the run.
    // Одно пустое чтение storage (сбой цикла) обнуляет ВСЕ штампы — порядок флоу и метки
    // деградируют («вне шаблона» под каждым шагом). Повторяем чтение: одиночный сбой
    // не должен доходить до снапшота.
    let autoStored = await orca.storage.get(`auto.${runId}`).catch(() => null)
    if (!autoStored) {
      await sleep(300)
      autoStored = await orca.storage.get(`auto.${runId}`).catch(() => null)
    }
    // Задачи, закрытые БЕЗ выполнения: в движке они completed. Панели нужны оба источника:
    //  - запись плагина `skipped.<run>` — пропуск через гейт с опцией skip (решение человека);
    //  - сама задача в базе движка — координатор закрыл её с пометкой «ПРОПУЩЕН» или просто
    //    закрыл, ни разу не запустив. Раньше читалась только запись плагина: закрытые
    //    координатором optional-подшаги показывались выполненными.
    const skippedStored = await storageGet<Record<string, unknown>>(`skipped.${runId}`).catch(() => null)
    const skippedSet = new Set(
      skippedStored && typeof skippedStored === 'object' ? Object.keys(skippedStored).filter((k) => k !== '') : []
    )
    const closed = await closedUnstarted(runId)
    const markSkipped = (task: WfTask): void => {
      const byGate = skippedSet.has(task.id)
      const rec = closed.get(task.id)
      task.skipped = byGate || rec !== undefined
      task.skippedBy = byGate ? 'gate' : rec ? (rec.marked ? 'marked' : 'unstarted') : null
      task.skipNote = rec?.note ?? null
    }
    let autoGates: Record<string, { goto?: string | null }> = {}
    if (autoStored && typeof autoStored === 'object') {
      const autoData = (autoStored as {
        tasks?: Record<string, { agent?: string; model?: string | null; fallback?: string[] }>
        children?: Record<string, string>
        optionals?: Record<string, { parentTaskId: string }>
        gates?: Record<string, { goto?: string | null }>
      }) ?? {}
      autoGates = autoData.gates ?? {}
      const autoTasks = autoData.tasks ?? {}
      for (const task of tasks) {
        const cfg = autoTasks[task.id]
        if (cfg) {
          task.agent = cfg.agent ?? task.agent
          task.model = cfg.model ?? null
          task.fallback = cfg.fallback ?? []
          task.order = typeof cfg.order === 'number' ? cfg.order : null
        }
        task.parentTaskId = autoData.children?.[task.id] ?? autoData.optionals?.[task.id]?.parentTaskId ?? null
        if (autoData.optionals?.[task.id]) task.optional = true
        markSkipped(task)
      }
    }
    for (const task of tasks) markSkipped(task)
    // Manual agent notes for runs raised before per-step configuration existed.
    const agentsStored = await orca.storage.get(`agents.${runId}`)
    if (agentsStored && typeof agentsStored === 'object') {
      const noted = agentsStored as Record<string, string>
      for (const task of tasks) {
        const agent = noted[task.id]
        if (agent && !task.agent) task.agent = agent
      }
    }
    const byTitleAgent = new Map(
      asArray<Record<string, unknown>>(workerRows.workers ?? workerRows.dispatches).map((row) => [
        String(field(row, 'taskId') ?? ''),
        String(field(row, 'agent') ?? '') || null
      ])
    )
    for (const task of tasks) {
      // A finished dispatch's row can outlive its agent identity; never erase a known agent.
      const live = byTitleAgent.get(task.id)
      if (live) task.agent = live
    }
    const gates: WfGate[] = asArray<Record<string, unknown>>(gateRows.gates).map((row) => {
      const taskId = String(field(row, 'taskId', 'task_id') ?? '')
      const rawResolution = field(row, 'resolution')
      return {
        id: String(field(row, 'id') ?? ''),
        taskId,
        taskTitle: tasks.find((t) => t.id === taskId)?.title ?? taskId,
        question: String(field(row, 'question') ?? ''),
        options: stringList(field(row, 'options')),
        status: String(field(row, 'status') ?? 'pending') === 'resolved' ? 'resolved' : 'pending',
        resolution: typeof rawResolution === 'string' && rawResolution !== '' ? rawResolution : null,
        // on_skip знает только шаблон — движок хранит лишь question/options; берём из состояния рана
        onSkip: autoGates[taskId]?.goto ? { goto: autoGates[taskId].goto as string } : null
      }
    })
    const workersRaw = asArray<Record<string, unknown>>(workerRows.workers ?? workerRows.dispatches)
    const workers: WfWorker[] = []
    const unresolved = new Set<string>()
    for (const row of workersRaw) {
      const dispatchId = String(field(row, 'dispatchId', 'id') ?? '')
      // verdict3 — третья редакция ключа: в первой вердикт без строки VERDICT молча
      // дефолтился в approve; во вторую чтение по dispatchId без taskId затирало
      // подтверждённое значение дефолтом. Смена ключа самовосстанавливает бейджи
      // живых ранов (фоновый проход перечитает отчёты); 'none' = вердикт не
      // определился — нейтральная точка, без повторных чтений.
      const stored = await storageGet<'approve' | 'request-changes' | 'none'>(`verdict3.${dispatchId}`)
      if (stored === 'none') unresolved.add(dispatchId)
      workers.push({
        dispatchId,
        taskId: String(field(row, 'taskId') ?? '') || null,
        taskTitle: tasks.find((t) => t.id === String(field(row, 'taskId') ?? ''))?.title ?? null,
        state: String(field(row, 'state', 'status') ?? '?'),
        verdict: stored && stored !== 'none' ? stored : null
      })
    }
    // Свежезавершённая попытка без вердикта: один фоновый проход — прочитать отчёт и
    // сохранить (write-through в readWorkerReport), затем панель увидит его в снимке.
    for (const w of workers) {
      if (w.state === 'succeeded' && w.verdict === null && !unresolved.has(w.dispatchId) && !verdictFilling.has(w.dispatchId)) {
        verdictFilling.add(w.dispatchId)
        void readWorkerReport(w.dispatchId, w.taskId)
          .catch(() => undefined)
          .finally(() => { verdictFilling.delete(w.dispatchId); wakeSoon() })
      }
    }
    // Попытки шага — в порядке создания. worker-list отдаёт диспетчеры свежими первыми,
    // а панель нумерует попытки по индексу: без сортировки реран становится «попыткой №1».
    // Времени в строках CLI нет — берём created_at из orchestration.db (один запрос на ран);
    // неизвестные id держат относительный порядок CLI (хвост сравнения).
    try {
      const db = `${homedir()}/Library/Application Support/orca/orchestration.db`
      const out = await bridge.run(
        `sqlite3 ${shellQuote(db)} "SELECT id, created_at FROM dispatch_contexts WHERE run_id = '${runId.replace(/'/g, '')}';"`
      )
      const createdAt = new Map<string, string>()
      for (const line of out.split('\n')) {
        const bar = line.indexOf('|')
        if (bar > 0) createdAt.set(line.slice(0, bar).trim(), line.slice(bar + 1).trim())
      }
      if (createdAt.size > 0) {
        const cliIndex = new Map(workers.map((w, i) => [w.dispatchId, i]))
        workers.sort(
          (a, b) =>
            (createdAt.get(a.dispatchId) ?? '9999').localeCompare(createdAt.get(b.dispatchId) ?? '9999') ||
            (cliIndex.get(a.dispatchId) ?? 0) - (cliIndex.get(b.dispatchId) ?? 0)
        )
      }
    } catch {
      // порядок останется как отдал CLI — попытки покажутся свежими первыми, но не сломается
    }
    const pilotState = await loadAuto(runId)
    // Шаги-ревью юниты должны вердиктить: их успешная попытка без VERDICT — нейтральная
    // точка, а не зелёная галочка. У остальных воркеров (планировщик, ресерчеры) успеха
    // самого по себе достаточно — им галочка положена.
    const reviewTasks = new Set(Object.keys(pilotState?.reviews ?? {}))
    for (const task of tasks) if (reviewTasks.has(task.id)) task.expectsVerdict = true
    const autoPilotOn = true // легаси-раны (driver=autopilot) ведутся всегда; новые — координатором
    const pilot = pilotState
      ? {
          on: pilotState.driver === 'coordinator' ? true : autoPilotOn && !pilotState.stopped,
          // stopped пишет только автопилот; у coordinator-рана это всегда мусор
          // (например, от чужого окна ручного запуска) — не показываем
          stopped: pilotState.driver === 'coordinator' ? null : pilotState.stopped ?? null,
          actions: pilotState.actions,
          driver: pilotState.driver ?? 'autopilot',
          coordinatorTerminal: pilotState.coordinatorTerminal ?? null,
          coordinator: pilotState.coordinator ?? null
        }
      : null
    return { at, run, tasks: orderTasks(tasks), gates, workers, error: null, pilot }
  }

  function normalizeStatus(raw: string): WfTask['status'] {
    if (raw === 'pending' || raw === 'blocked' || raw === 'succeeded' || raw === 'failed') return raw
    if (raw === 'completed' || raw === 'done') return 'succeeded'
    if (raw === 'dispatched' || raw === 'working') return 'dispatched'
    return 'unknown'
  }

  /** Pipeline order: dependencies first, then what depends on them; stable for parallel steps. */
  function orderTasks(tasks: WfTask[]): WfTask[] {
    const byId = new Map(tasks.map((t) => [t.id, t]))
    const emitted = new Set<string>()
    const out: WfTask[] = []
    let progress = true
    while (out.length < tasks.length && progress) {
      progress = false
      for (const task of tasks) {
        if (emitted.has(task.id)) continue
        const ready = task.deps.every((dep) => !byId.has(dep) || emitted.has(dep))
        if (ready) {
          emitted.add(task.id)
          out.push(task)
          progress = true
        }
      }
    }
    // A cycle would loop forever above; keep whatever is left in input order.
    for (const task of tasks) if (!emitted.has(task.id)) out.push(task)
    return out
  }

  // ---- refresh + status bar --------------------------------------------------------------------

  // ---- брошенные раны ---------------------------------------------------------------------------
  /** Удаляет раны, чей воркспейс удалён. Такого рана продолжить нельзя, а в истории он жил
   *  вечно — «при удалении воркспейса опять не удаляются раны». Два признака, по записанному
   *  при подъёме пути:
   *  - каталога нет, и Орка его больше не знает (воркспейс удалили и больше не поднимали);
   *  - каталог создан заново позже рана больше чем на `rebornMs` — воркспейс удалили и подняли
   *    опять с тем же именем, а раны прежней жизни остались (свой ворктри рана рождается
   *    секундами позже самого рана, взятый готовый — много раньше, так что живые не попадают).
   *  Активный ран не трогается: координатор сейчас работает или ждёт человека (сессия в state
   *  working/blocked/waiting — спящий чат «done» не в счёт: Орка держит такие неделями), его
   *  терминал жив, работают воркеры.
   *  Решение подтверждается двумя проверками не ближе чем за `confirmMs`: разовый сбой чтения
   *  не должен удалять чужой ран. */
  let orphanSweepAt = 0
  const orphanSeen = new Map<string, number>()
  async function sweepOrphans(now: number = Date.now()): Promise<string[]> {
    if (now - orphanSweepAt < orphanSeams.sweepMs) return []
    orphanSweepAt = now
    // Выключатель: настройка плагина purgeOrphans (в настройках Орки) — кто хочет хранить историю
    // ранов удалённых воркспейсов, выключает уборку.
    if ((await orca.settings.get('purgeOrphans')) === false) {
      orphanSeen.clear()
      return []
    }
    const runs = await listRuns()
    const withPath = runs.filter((r) => r.worktreePath !== null && runPathStored.has(r.runId))
    if (withPath.length === 0) {
      orphanSeen.clear()
      return []
    }
    // Одной командой: каждому пути — время создания каталога либо «нет».
    const paths = [...new Set(withPath.map((r) => r.worktreePath as string))]
    const quoted = (p: string): string => shellPath(p)
    const statOut = await bridge.run(
      paths.map((p) => `if [ -d ${quoted(p)} ]; then printf 'born|%s|%s\\n' "$(stat -f %B ${quoted(p)} 2>/dev/null)" ${quoted(p)}; else printf 'gone||%s\\n' ${quoted(p)}; fi`).join('; ')
    )
    const dirState = new Map<string, { kind: 'born'; epoch: number } | { kind: 'gone' }>()
    for (const line of statOut.split('\n')) {
      const [kind, value, ...rest] = line.split('|')
      const path = rest.join('|')
      if (path === '') continue
      dirState.set(path, kind === 'born' && Number(value) > 0 ? { kind: 'born', epoch: Number(value) } : { kind: 'gone' })
    }
    let knownPaths: Set<string> | null = null
    try {
      const wts = await bridge.json<{ result?: { worktrees?: Array<{ path?: string }> } }>('orca worktree list --json')
      knownPaths = new Set((wts.result?.worktrees ?? []).map((w) => w.path ?? '').filter(Boolean).map((p) => realPath(p)))
    } catch {
      knownPaths = null // списка нет — считаем, что воркспейс ещё есть: по отсутствию каталога не удаляем
    }
    // Занятые сессии: координатор работает или ждёт человека. Спящий чат (done) активностью
    // не считается — иначе раны давно удалённых воркспейсов жили бы вечно.
    const busySessions = new Set<string>()
    try {
      const agents = await bridge.json<{ result?: { agents?: Array<{ orcaSessionId?: string | null; state?: string | null }> } }>('orca agent list --json')
      for (const a of agents.result?.agents ?? []) if (a.orcaSessionId && a.state && a.state !== 'done') busySessions.add(a.orcaSessionId)
    } catch {
      // списка сессий нет — активность рана решают терминал координатора и число его воркеров
    }
    const liveTerminals = new Set<string>()
    try {
      const listing = await bridge.json<{ result?: { terminals?: Array<{ handle?: string; title?: string; agentIdentity?: string | null }> } }>('orca terminal list --json')
      for (const t of listing.result?.terminals ?? []) if (t.handle && typeof t.agentIdentity === 'string' && t.agentIdentity !== '') liveTerminals.add(t.handle)
    } catch {
      // терминалов нет — как выше
    }
    const candidates = new Map<string, string>()
    for (const run of withPath) {
      const path = run.worktreePath as string
      const state = dirState.get(path)
      let reason: string | null = null
      if (state?.kind === 'gone' && knownPaths !== null && !knownPaths.has(realPath(path))) reason = 'воркспейс удалён'
      if (state?.kind === 'born' && run.createdAt && Number.isFinite(Date.parse(`${run.createdAt.replace(' ', 'T')}Z`))) {
        const created = Date.parse(`${run.createdAt.replace(' ', 'T')}Z`)
        if (state.epoch * 1000 - created > orphanSeams.rebornMs) reason = 'воркспейс удалён и создан заново'
      }
      if (reason === null) continue
      const active =
        run.liveWorkers > 0 ||
        (!!run.coordinatorSessionId && busySessions.has(run.coordinatorSessionId)) ||
        (!!run.coordinatorTerminal && liveTerminals.has(run.coordinatorTerminal))
      if (!active) candidates.set(run.runId, reason)
    }
    for (const id of [...orphanSeen.keys()]) if (!candidates.has(id)) orphanSeen.delete(id)
    const purged: string[] = []
    for (const [id, reason] of candidates) {
      const first = orphanSeen.get(id) ?? now
      orphanSeen.set(id, first)
      if (now - first < orphanSeams.confirmMs) continue
      orphanSeen.delete(id)
      try {
        await purgeRun(id)
        purged.push(id)
        orca.log(`ран ${id} удалён: ${reason}`)
      } catch (error) {
        orca.log(`ран ${id} не удалось удалить (${reason}): ${message(error)}`)
      }
    }
    if (purged.length > 0) void refresh()
    return purged
  }
  orphanSeams.sweep = (now?: number) => sweepOrphans(now ?? Date.now())
  pilotSeams.tick = (runId, snap) => autopilot(runId, snap)

  async function refresh(): Promise<void> {
    if (refreshing || !everUsed) return
    refreshing = true
    try {
      const storedRun = (await orca.storage.get('html.runId')) ?? (await orca.storage.get('state.selectedRunId'))
      let runId = typeof storedRun === 'string' && storedRun !== '' ? storedRun : null
      // Ран удалили, а html.runId ещё смотрит на него: не снапшотим труп и не затираем
      // кэш пустотой — отвязываемся, панель перепривяжется к живому рану сессии.
      if (runId) {
        const known = await cli<{ runs?: unknown } | unknown[]>('orca orchestration run-list --limit 20 --json')
        const rows: Record<string, unknown>[] = Array.isArray(known) ? (known as Record<string, unknown>[]) : asArray<Record<string, unknown>>(known.runs)
        const alive = rows.some((row) => String(field(row, 'runId', 'id') ?? '') === runId)
        if (!alive) {
          await orca.storage.delete('html.runId').catch(() => undefined)
          runId = null
        }
      }
      let snap: WfSnapshot
      try {
        snap = await snapshot(runId)
      } catch (error) {
        snap = { at: Date.now(), run: null, tasks: [], gates: [], workers: [], error: message(error), pilot: null }
      }
      // `at` changes every snapshot; compare the payload so quiet runs stay quiet
      // (otherwise panel and worker ping-pong state.changed forever).
      const serialized = JSON.stringify({ ...snap, at: 0 })
      if (serialized !== lastSnapshot && (runId !== null || snap.run !== null)) {
        lastSnapshot = serialized
        await orca.storage.set('state.snapshot', snap)
        orca.panels.post('state.changed', {
          at: snap.at,
          pendingGates: snap.gates.filter((g) => g.status === 'pending').length,
          readyTasks: snap.tasks.filter((t) => t.status === 'ready').length
        })
      }
      await updateStatusBar(snap)
      // Брошенные раны (воркспейс удалён) убираются сами; отказ уборки не мешает обновлению.
      void sweepOrphans().catch((error) => orca.log(`уборка брошенных ранов: ${message(error)}`))
      // Auto-pilot: drive the pipeline forward off the same snapshot.
      if (runId) void autopilot(runId, snap).catch((error) => orca.log(`autopilot: ${message(error)}`))
    } finally {
      refreshing = false
    }
  }

  // ---- auto-pilot ---------------------------------------------------------------------------------
  // One-time description, then the pipeline runs itself: ready tasks start with their
  // template agent/model, review verdicts drive on_reject loops, RUN: <id> requests start
  // optional sub-steps. Gates stay the only human stops.

  type AutoState = {
    worktreeName: string
    repoPath: string | null
    baseBranch: string | null
    firstStarted: boolean
    tasks: Record<string, { stepId: string; agent: string; model: string | null; effort: string | null; fallback: string[] }>
    /** Agents already tried per task, the failover chain's position. */
    triedAgents: Record<string, string[]>
    /** Sub-step tasks -> their owning block task, for nested display. */
    children: Record<string, string>
    /** 'coordinator' — a live agent session drives this run; the code autopilot stays off. */
    driver: 'coordinator' | 'autopilot' | null
    /** The coordinator agent's terminal, when driver is 'coordinator'. */
    coordinatorTerminal: string | null
    /** Кем запущен координатор (агент, модель, effort; форма или карточка) — панель показывает в ране. */
    coordinator?: CoordinatorLaunch | null
    reviews: Record<string, { devTaskId: string; devStepId: string; maxRounds: number; source: 'verdict' | 'failure' }>
    optionals: Record<string, { parentTaskId: string; stepId: string }>
    /** Задача, удерживаемая гейтом, → on_skip.goto её шага (для кнопки skip в панели). */
    gates?: Record<string, { goto: string | null }>
    verdicts: Record<string, 'approve' | 'request-changes'>
    rounds: Record<string, number>
    actions: number
    stopped: string | null
    /** Настоящий путь воркспейса рана (сессионная привязка панели): известен сразу, когда ран
     *  поднят в существующем воркспейсе, иначе — после создания ворктри. */
    worktreePath?: string | null
    /** Файл брифа относительно ворктри (`.orca/coordinator-brief.<runId>.md`). Нет у ранов,
     *  поднятых до раздельных брифов: их координатор знает старый общий путь. */
    briefRel?: string
  }

  async function saveAuto(runId: string, state: AutoState): Promise<void> {
    await orca.storage.set(`auto.${runId}`, state)
  }

  async function loadAuto(runId: string): Promise<AutoState | null> {
    const stored = await orca.storage.get(`auto.${runId}`)
    return stored && typeof stored === 'object' ? (stored as AutoState) : null
  }

  let piloting = false
  async function autopilot(runId: string, snap: WfSnapshot): Promise<void> {
    const autopilotOn = await orca.settings.get('autoPilot')
    if (autopilotOn === false || piloting) return
    const state = await loadAuto(runId)
    if (!state || state.stopped) return
    if (state.driver === 'coordinator') return // a live agent session leads this run
    piloting = true
    try {
      await driveAutopilot(runId, snap, state)
    } finally {
      piloting = false
    }
  }

  async function driveAutopilot(runId: string, snap: WfSnapshot, state: NonNullable<Awaited<ReturnType<typeof loadAuto>>>): Promise<void> {
    {
    const byId = new Map(snap.tasks.map((t) => [t.id, t]))
    // Флаги запуска воркера — из карточки перезапускаемой задачи (агент, модель, effort):
    // перезапуски после ревью, перепроверка и подшаги должны ставить того же воркера, что и
    // первый старт. Не наша задача — агент по умолчанию, как раньше.
    const startFlags = (cfg: { agent: string; model: string | null; effort: string | null } | undefined): string =>
      launchFlags(cfg ?? { agent: 'claude', model: null, effort: null })
    let acted = false
    const act = async (what: string, fn: () => Promise<unknown>): Promise<void> => {
      if (acted) return
      acted = true
      state.actions += 1
      orca.log(`autopilot[${runId}]: ${what}`)
      try {
        try {
          await fn()
        } catch (error) {
          // The bridge terminal was recreated since the run began: rebind it as the run's
          // coordinator and retry the mutation once.
          if (!message(error).includes('consumer_fenced')) throw error
          orca.log(`autopilot[${runId}]: перепривязка моста к рану (run-use)`)
          await bridge.run(`orca orchestration run-use --id ${shellQuote(runId)} --json`)
          await fn()
        }
      } catch (error) {
        const text = message(error)
        if (/task_not_startable/.test(text)) {
          // Another driver (a panel view, a parallel tick) already started it: success.
          await saveAuto(runId, state)
          return
        }
        if (/selector_not_found/.test(text)) {
          // The named worktree is missing (its creation was the attempt that failed earlier):
          // transient — recreate the worktree on the next tick instead of stopping the run.
          state.firstStarted = false
          await saveAuto(runId, state)
          return
        }
        state.stopped = `ошибка: ${text}`
        await saveAuto(runId, state)
        return
      }
      await saveAuto(runId, state)
    }

    // 1. Start ready tasks (the very first one creates the worktree).
    for (const task of snap.tasks) {
      if (acted) break
      if (task.status !== 'ready') continue
      const cfg = state.tasks[task.id]
      if (!cfg) continue // not ours (manual task) — leave for the person
      let worktree = `name:${state.worktreeName}`
      if (!state.firstStarted) {
        state.firstStarted = true
        const repoFlag = state.repoPath ? ` --repo ${shellQuote(await repoSelector(state.repoPath))}` : ''
        const baseFlag = state.baseBranch ? ` --base-branch ${shellQuote(state.baseBranch)}` : ''
        await act(`старт ${cfg.stepId} (new worktree ${state.worktreeName})`, async () =>
          bridge.run(
            `orca orchestration worker-start --task ${shellQuote(task.id)} --worktree new-top-level${repoFlag}${baseFlag} --name ${shellQuote(
              state.worktreeName
            )} ${startFlags(cfg)} --json`,
            90_000
          )
        )
        if (acted) break
      }
      await act(`старт ${cfg.stepId} (в ${worktree})`, async () =>
        bridge.run(
          `orca orchestration worker-start --task ${shellQuote(task.id)} --worktree ${shellQuote(
            `name:${state.worktreeName}`
          )} ${startFlags(cfg)} --json`,
          90_000
        )
      )
    }
    if (acted) return

    // A finished task loses its dispatchId in the concise task list; the run's worker
    // list still remembers it — verdicts and RUN: probes need that dispatch.
    const dispatchOf = (taskId: string): string | null => {
      const task = byId.get(taskId)
      if (task?.dispatchId) return task.dispatchId
      const row = snap.workers.find((w) => w.taskId === taskId)
      return row?.dispatchId ?? null
    }

    // 2. Freshly succeeded review units: parse the verdict once, then act.
    for (const task of snap.tasks) {
      if (acted) break
      if (task.status !== 'succeeded') continue
      const review = state.reviews[task.id]
      if (!review || state.verdicts[task.id]) continue
      const reviewDispatch = dispatchOf(task.id)
      if (!reviewDispatch) continue
      const report = await readWorkerReport(reviewDispatch, task.id)
      let verdict = parseVerdict(report)
      if (!hasVerdictLine(report)) {
        const fromInbox = await verdictFromInbox(task.id, reviewDispatch)
        if (fromInbox) verdict = fromInbox
      }
      state.verdicts[task.id] = verdict
      if (verdict === 'request-changes') {
        const devTask = byId.get(review.devTaskId)
        if (devTask && devTask.status !== 'succeeded') {
          // Another rejecting check already sent the work back: fold into the same round —
          // forward the remarks to the live dev dispatch; the re-check pass re-runs this
          // check after the rework instead of burning a second round on it.
          const cfg = state.tasks[task.id]
          const devDispatch = dispatchOf(review.devTaskId)
          if (devDispatch) {
            await bridge
              .run(
                `orca orchestration send --to dispatch:${devDispatch} --subject "Замечания проверки ${cfg?.stepId ?? task.id}" --body ${shellQuote(
                  extractRemarks(report)
                )} --json`
              )
              .catch(() => undefined)
          }
          await saveAuto(runId, state)
          continue
        }
        const round = (state.rounds[review.devTaskId] ?? 0) + 1
        state.rounds[review.devTaskId] = round
        if (round > review.maxRounds) {
          state.stopped = `ревью отклонило работу ${review.maxRounds} раз — конвейер остановлен`
          await saveAuto(runId, state)
          return
        }
        const devCfg = state.tasks[review.devTaskId]
        await act(`перезапуск ${review.devStepId} (раунд ${round}/${review.maxRounds})`, async () => {
          delete state.verdicts[review.devTaskId]
          const devDispatch = dispatchOf(review.devTaskId)
          if (devDispatch) {
            await bridge.run(
              `orca orchestration send --to dispatch:${devDispatch} --subject "Замечания ревью (раунд ${round})" --body ${shellQuote(
                extractRemarks(report)
              )} --json`
            )
          }
          return bridge.run(
            `orca orchestration worker-start --task ${shellQuote(review.devTaskId)} --worktree ${shellQuote(
              `name:${state.worktreeName}`
            )} ${startFlags(devCfg)} --json`,
            90_000
          )
        })
        if (acted) return
        // Restart the reviewer right after the reworked dev task finishes: record the pair.
        state.rounds[`__retry_review_${review.devTaskId}`] = 1
        await saveAuto(runId, state)
        return
      }
      // approve: nothing to do, the DAG continues on its own.
      await saveAuto(runId, state)
    }
    if (acted) return

    // 3. After a reworked dev task completes, re-run the checks that rejected it — the
    //    reviewer of a parented step and the children of a check container alike (a stale
    //    green must not wave the block through; a failed check gets its re-run here too).
    //    One per tick; the mark clears once nothing is due.
    for (const mark of Object.keys(state.rounds)) {
      if (acted) break
      if (!mark.startsWith('__retry_review_')) continue
      const devTaskId = mark.slice('__retry_review_'.length)
      const devTask = byId.get(devTaskId)
      if (!devTask || devTask.status !== 'succeeded') continue
      const statuses: Record<string, string> = {}
      for (const [id, t] of byId) statuses[id] = t.status
      const due = rechecksDue(state.reviews, statuses, state.verdicts, devTaskId)
      if (due.length === 0) {
        delete state.rounds[mark]
        await saveAuto(runId, state)
        continue
      }
      const taskId = due[0]
      const cfg = state.tasks[taskId]
      await act(`перепроверка после правок (${cfg?.stepId ?? taskId})`, async () => {
        // The fresh report must re-enter loop 2 — drop the cached verdict of the old attempt.
        delete state.verdicts[taskId]
        return bridge.run(
          `orca orchestration worker-start --task ${shellQuote(taskId)} --worktree ${shellQuote(
            `name:${state.worktreeName}`
          )} ${startFlags(cfg)} --json`,
          90_000
        )
      })
    }
    if (acted) return

    // 4. Watched child failures (block on_reject): reject -> retry the goto task.
    for (const [reviewTaskId, review] of Object.entries(state.reviews)) {
      if (acted) break
      if (review.source !== 'failure') continue
      const childTask = byId.get(reviewTaskId)
      if (childTask?.status !== 'failed' || state.verdicts[reviewTaskId]) continue
      state.verdicts[reviewTaskId] = 'request-changes'
      const round = (state.rounds[review.devTaskId] ?? 0) + 1
      state.rounds[review.devTaskId] = round
      if (round > review.maxRounds) {
        state.stopped = `подшаг падал ${review.maxRounds} раз — конвейер остановлен`
        await saveAuto(runId, state)
        return
      }
      const devCfg = state.tasks[review.devTaskId]
      await act(`подшаг упал — перезапуск ${review.devStepId} (${round}/${review.maxRounds})`, async () => {
        delete state.verdicts[review.devTaskId]
        return bridge.run(
          `orca orchestration worker-start --task ${shellQuote(review.devTaskId)} --worktree ${shellQuote(
            `name:${state.worktreeName}`
          )} ${startFlags(devCfg)} --json`,
          90_000
        )
      })
      if (acted) return
      // The failed check re-runs after the rework (loop 3), not by failover alone.
      state.rounds[`__retry_review_${review.devTaskId}`] = 1
      await saveAuto(runId, state)
      return
    }
    if (acted) return

    // 5. A failed task with an unused fallback agent: restart it on the next one.
    for (const task of snap.tasks) {
      if (acted) break
      if (task.status !== 'failed') continue
      const cfg = state.tasks[task.id]
      if (!cfg) continue
      state.triedAgents ??= {}
      const tried = state.triedAgents[task.id] ?? [cfg.agent]
      const chain = [cfg.agent, ...(cfg.fallback ?? [])]
      const next = chain.find((a) => a && !tried.includes(a))
      if (!next) continue // chain exhausted — the failure stays for the person to see
      tried.push(next)
      state.triedAgents[task.id] = tried
      // Модель и effort шага едут на следующий агент цепочки, только если тот знает эту модель
      // (id моделей у агентов разные) — иначе умолчание агента, как велит бриф (правило 2b).
      const keepsModel = cfg.model !== null && (await modelKnownTo(next, cfg.model))
      await act(`шаг ${cfg.stepId} упал на ${tried[tried.length - 2]} — фейловер на ${next}`, async () => {
        // The failover attempt gets a clean verdict slot: its fresh report must re-enter loop 2.
        delete state.verdicts[task.id]
        return bridge.run(
          `orca orchestration worker-start --task ${shellQuote(task.id)} --worktree ${shellQuote(
            `name:${state.worktreeName}`
          )} ${launchFlags({ agent: next, model: keepsModel ? cfg.model : null, effort: cfg.effort })} --json`,
          90_000
        )
      })
    }
    if (acted) return

    // 6. RUN: <sub-step-id> requests in succeeded parent reports start optional sub-steps.
    for (const [optionalTaskId, link] of Object.entries(state.optionals)) {
      if (acted) break
      if (byId.get(optionalTaskId)?.status && byId.get(optionalTaskId)?.status !== 'pending') continue
      if (state.rounds[`__opt_started_${optionalTaskId}`]) continue
      const parent = byId.get(link.parentTaskId)
      if (!parent || parent.status !== 'succeeded') continue
      const parentDispatch = dispatchOf(link.parentTaskId)
      if (!parentDispatch) continue
      const report = await readWorkerReport(parentDispatch, link.parentTaskId)
      const wants = new RegExp(`RUN:\\s*${link.stepId}\\b`).test(report)
      if (!wants) continue
      state.rounds[`__opt_started_${optionalTaskId}`] = 1
      const cfg = state.tasks[optionalTaskId]
      await act(`опциональный подшаг ${link.stepId} по запросу из отчёта`, async () =>
        bridge.run(
          `orca orchestration worker-start --task ${shellQuote(optionalTaskId)} --worktree ${shellQuote(
            `name:${state.worktreeName}`
          )} ${startFlags(cfg)} --json`,
          90_000
        )
      )
    }
    void runId
    }
  }

  /** Bounded worker report text: the assistant's spoken text from the dispatch transcript
   *  (worker-read answers {transcript:{messages:[{role,blocks:[{type,text}]}]}}); the old
   *  flat rows[] shape stays as a fallback. */
  async function readWorkerReport(dispatchId: string, taskId?: string | null): Promise<string> {
    try {
      const out = await bridge.run(
        `orca orchestration worker-read --dispatch ${shellQuote(dispatchId)} --limit 200 --json`,
        15_000
      )
      const parsed = JSON.parse(extractJson(out)) as {
        result?: {
          rows?: Array<{ text?: string }>
          transcript?: { messages?: Array<{ role?: string; blocks?: Array<{ type?: string; text?: string }> }> }
        }
      }
      const spoken = (parsed.result?.transcript?.messages ?? [])
        .filter((m) => m.role === 'assistant')
        .flatMap((m) => (m.blocks ?? []).filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text as string))
        .join('\n\n')
      if (spoken.trim() !== '') {
        // Вердикт попытки парсится один раз и хранится; панель не перечитывает отчёт.
        // Пишем только УВЕРЕННОЕ значение: явная строка в теле, иначе сабджект done-сообщения
        // (ревьюеры иногда оставляют вердикт только там). Ничего не нашли — сентинел 'none':
        // бейдж покажет нейтральную точку, а не врущий зелёный; движок дефолтит approve сам.
        // taskId === undefined (чтение по одному dispatchId) — вообще не пишем: нечем
        // подтвердить вердикт, перезапись затёрла бы уже сохранённый.
        if (taskId !== undefined) {
          let verdict: 'approve' | 'request-changes' | 'none'
          if (hasVerdictLine(spoken)) verdict = parseVerdict(spoken)
          else if (taskId) {
            const fromInbox = await verdictFromInbox(taskId, dispatchId)
            verdict = fromInbox ?? 'none'
          } else verdict = 'none'
          void orca.storage.set(`verdict3.${dispatchId}`, verdict).catch(() => undefined)
        }
        return spoken.slice(-8000)
      }
      return (parsed.result?.rows ?? []).map((r) => r.text ?? '').join('\n')
    } catch {
      return ''
    }
  }

  /** Файл брифа координатора — СВОЙ у каждого рана, путь относительно ворктри. В одном воркспейсе
   *  может жить несколько ранов: общий файл перезаписывался бы последним поднятым, и координатор,
   *  потерявший контекст, перечитал бы чужой бриф — и повёл чужой ран. */
  function briefRelPath(runId: string): string {
    return `.orca/coordinator-brief.${runId}.md`
  }

  /** Промт запуска координатора — короткий указатель на файл брифа, не сам бриф. Орка несёт в
   *  команде запуска лишь промт до ~512 байт (в zsh — до 8 КБ, строками не длиннее 512); больший
   *  она вставляет в терминал, дождавшись сигнала готовности TUI. Для antigravity эта вставка
   *  дважды за день попала в агента, ещё не загрузившего модели: «failed to construct executor:
   *  plan model not specified». Промт-аргумент агент обрабатывает сам, когда готов. Бриф лежит
   *  в ворктри рана и остаётся источником всех правил. Одной строкой, без кавычек — для команды. */
  function launchPrompt(runId: string): string {
    return `Ты координатор рана ${runId}: прочитай ${briefRelPath(runId)} — цель, флоу и правила там; веди ран по нему.`
  }
  /** Признак в терминале агента: промт принят, но агент не смог начать (модели не загрузились). */
  const EXECUTOR_FAILED = 'failed to construct executor'

  /** Карточка координатора для шаблона: `coordinator-<id шаблона>`, нет — общий `coordinator`. */
  function coordinatorFor(templateId: string, specialists: WfSpecialist[]): WfSpecialist | undefined {
    return specialists.find((sp) => sp.slug === `coordinator-${templateId}`) ?? specialists.find((sp) => sp.slug === 'coordinator')
  }

  /** Карточка координатора как её видит панель: кто ведёт и содержимое карточки — чтобы править
   *  её из формы поднятия рана без потери (промпт, рой, fallback пишутся обратно). */
  const coordinatorCard = (card: WfSpecialist | undefined): WfCoordinatorCard | null =>
    card
      ? { slug: card.slug, agent: card.agent, model: card.model, effort: card.effort, origin: card.origin, spec: card.spec, swarm: card.swarm, fallback: card.fallback }
      : null

  /** Специализированная карточка (`coordinator-<id>`) вкладывается в бриф целиком: это роль и
   *  правила именно этого флоу, которых в универсальном брифе нет. Общая карточка не
   *  вкладывается: её правила уже живут в брифе, а два списка с расхождениями хуже одного;
   *  от любой карточки при запуске берутся агент, модель и effort. Карточка без текста —
   *  не ошибка: так для флоу задаётся только агент или модель координатора. */
  function coordinatorSpec(coordinator: WfSpecialist | undefined): string | null {
    if (!coordinator || coordinator.slug === 'coordinator') return null
    const spec = coordinator.spec?.trim() ?? ''
    return spec === '' ? null : `Карточка «${coordinator.slug}»:\n${spec}`
  }

  /** Карточка координатора этого флоу должна читаться: битая — ран не поднимаем вовсе,
   *  иначе он молча пойдёт с общими правилами вместо специфичных. Вызов — до run-create. */
  function coordinatorCardChecked(templateId: string, specialists: WfSpecialist[]): WfSpecialist | undefined {
    const coordinator = coordinatorFor(templateId, specialists)
    if (coordinator?.error) {
      throw new BridgeError(`карточка координатора «${coordinator.slug}» не читается: ${coordinator.error}`, 'cli_error')
    }
    return coordinator
  }

  /** Флаги воркера для worker-start — готовым фрагментом команды, одно место для команд
   *  автопилота, «Запустить» в панели и брифа: агент всегда, модель и effort из карточки (Орка
   *  принимает --effort лишь вместе с --model). В кавычках: id модели бывает со скобками
   *  (`glm-5.3[1m]`), без кавычек zsh читает их как шаблон. */
  function launchFlags(unit: { agent: string | null; model: string | null; effort: string | null }): string {
    if (!unit.agent) return ''
    return `--agent ${shellQuote(unit.agent)}${unit.model ? ` --model ${shellQuote(unit.model)}` : ''}${
      unit.model && unit.effort ? ` --effort ${shellQuote(unit.effort)}` : ''
    }`
  }
  /** С кем запускать воркера шага — одно правило для задач рана, автопилота и брифа: агент,
   *  модель и effort из карточки; шаг того же агента, что выбран в форме, без своей модели
   *  получает модель формы (id моделей у агентов разные — чужому агенту её не подставляем). */
  function unitLaunch(
    unit: { agent: string | null; model: string | null; effort: string | null },
    formAgent: string,
    formModel: string
  ): { agent: string | null; model: string | null; effort: string | null } {
    return {
      agent: unit.agent,
      model: unit.model ?? (formModel !== '' && unit.agent === formAgent ? formModel : null),
      effort: unit.model ? unit.effort : null
    }
  }
  /** The coordinator agent's brief: the objective, the whole flow and the ground rules.
   *  Шаги — уже разрешённые по карточкам (agent/model/effort на месте): координатор запускает
   *  воркеров сам, и в брифе должен стоять готовый фрагмент команды запуска каждого. */
  function coordinatorBrief(
    runId: string,
    template: WfTemplate,
    objective: string,
    worktreeName: string,
    projectPath: string | null,
    context: string | null = null,
    roleSpec: string | null = null,
    formAgent: string = '',
    formModel: string = ''
  ): string {
    const launchOf = (unit: { agent: string | null; model: string | null; effort: string | null }): string =>
      launchFlags(unitLaunch(unit, formAgent, formModel))
    const flow = template.steps
      .map((step, i) => {
        const who = step.specialist
          ? `воркер ${step.specialist}`
          : step.agent
            ? `агент ${step.agent}`
            : (step.sub?.length ?? 0) > 0
              ? 'контейнер проверок (своего воркера нет)'
              : 'барьер'
        const extra = [
          step.agent ? `запуск воркера: ${launchOf(step)} (как задано, не заменяй)` : null,
          step.swarm?.enabled
            ? `РОЙ (параллельные инстансы воркера шага, до ${step.swarm.limit ?? 'скольких потребуется'}): задачу шага НЕ запускай как единственную. Раздели работу по плану на НЕЗАВИСИМЫЕ части по разным файлам/модулям (пересекаются — делай эти части последовательно). На каждую часть: task-create --spec '<СПЕКА ЗАДАЧИ ШАГА ДОСЛОВНО (узнай её: orca orchestration dispatch-show --task <task шага> — поле spec; это текст карточки воркера: роль, границы, верификация) + в конце допиши раздел «ЧАСТЬ РАБОТЫ: <конкретика части>»>' --task-title "<шаг>#k <часть>" --deps <deps шага> --parent <task шага>; затем стартуй ВСЕ части сразу (worker-start --task каждой, --worktree name:${worktreeName} и флаги запуска шага) — это разные задачи, движок исполняет их одновременно. Собери отчёты всех частей (worker-read), после завершения ВСЕХ закрой задачу шага: task-update --id <task шага> --status completed --result <сводка по частям>. Часть одна — обычный запуск задачи шага.`
            : null,
          (step.fallback ?? []).length > 0 ? `fallback: ${step.fallback.join(' → ')}` : null,
          step.gate
            ? `ГЕЙТ ПОСЛЕ этого шага (подтверждает его результат): ${step.gate.question} — стоп для человека, ответ двигает флоу дальше${
                step.gate.options.includes('skip')
                  ? `; вариант skip = человек пропускает следующий шаг${step.onSkip ? ` и продолжает с шага ${step.onSkip.goto} (всё между — тоже пропускается)` : ''}`
                  : ''
              }`
            : null,
          step.onReject ? `on_reject → ${step.onReject.goto} (≤${step.onReject.maxRounds})` : null,
          step.onSkip ? `on_skip → ${step.onSkip.goto}` : null
        ].filter(Boolean)
        const phaseText = (phase: string | undefined, optional: boolean, stepId: string, hasWorker: boolean): string => {
          const p = phase ?? (optional ? 'after_end' : 'before_end')
          if (!hasWorker) {
            // Контейнер проверок: фазы отсчитываются не от воркера, а от соседей по блоку.
            if (optional) return ' (optional: реши сам по сути диффа; не нужен — пропусти и не жди)'
            return p === 'after_end'
              ? ` (добивочная проверка блока «${stepId}»: стартуй после основных проверок, ход конвейера не держит)`
              : ` (проверка блока «${stepId}»: стартуй по готовности вместе с соседями; итог блока — отчёты всех запущенных проверок)`
          }
          if (optional) {
            return ` (optional, ${p === 'before_start' ? `ДО старта воркера шага «${stepId}»` : p === 'parallel' ? `ПАРАЛЛЕЛЬНО воркеру шага «${stepId}»` : p === 'before_end' ? `после РАБОТЫ воркера «${stepId}», до потребления его отчёта` : `ПОСЛЕ отчёта шага «${stepId}»`}: реши сам по сути задачи; не нужен — пропусти)`
          }
          return p === 'before_start' ? ` (готовит шаг «${stepId}»: проходит ДО старта его воркера, шаг ждёт его)`
            : p === 'parallel' ? ` (ПАРАЛЛЕЛЬНО воркеру шага «${stepId}», не с соседними: стартуй их одновременно, когда зависимости позволяют; итог шага — ОБА отчёта; request-changes в любом — цикл доработки)`
              : p === 'before_end' ? ` (ПОСЛЕ работы воркера «${stepId}», ДО потребления его отчёта: сначала воркер завершает работу, затем этот подшаг проверяет/дополняет, и только потом считай отчёт шага финальным и иди дальше)`
                : ` (после отчёта шага «${stepId}»: стартуй по RUN: из отчёта или сам)`
        }
        const subs = (step.sub ?? []).map((c) =>
          `      • ${c.id} — ${c.specialist ?? c.agent}${c.agent ? ` [запуск: ${launchOf(c)}]` : ''}${phaseText(c.phase, c.optional === true, step.id, Boolean(step.specialist || step.agent))}`
        )
        return `${i + 1}. ${step.id} (${who}${extra.length > 0 ? '; ' + extra.join('; ') : ''})` + (subs.length > 0 ? '\n' + subs.join('\n') : '')
      })
      .join('\n')
    const trimmed = objective.trim()
    const kickoff = [
      trimmed === ''
        ? 'Заголовок от человека: не задан.'
        : `Заголовок от человека (не постановка, только имя задачи): «${trimmed}».`,
      'ТВОЙ ПЕРВЫЙ ХОД — ВСЕГДА уточнение, даже при полном заголовке. Одним сообщением в этом чате:',
      '1) перескажи своё понимание (цель, описание);',
      '2) задай вопросы по пробелам: что именно делаем, зачем/для кого, границы (что НЕ делаем), критерии готовности;',
      '3) предложи план первого шага.',
      'Если всё очевидно из заголовка — всё равно перескажи понимание и спроси подтверждения одним сообщением; после «да»/уточнений веди флоу.'
    ].join('\n')
    return [
      `Ты координатор рана ${runId}.`,
      ...(roleSpec
        ? [
            'РОЛЬ И СПЕЦИФИКА ЭТОГО ФЛОУ — карточка координатора, обязательна. Она главнее правил этого брифа во всём, что касается смысла флоу (артефакты, порядок работы, отчёт); команды движка бери из раздела «Действия» ниже.',
            roleSpec,
            ''
          ]
        : []),
      kickoff,
      'ПОЛНОЕ описание задачи (из затравки + интервью) пересылай планировщику при старте: сразу после worker-start отправь его в его диспетчер — orca orchestration send --to dispatch:<dispatch_id> --body <полное описание> --json. Воркеры получают затравку в своей задаче; полный текст идёт от тебя.',
      `Бриф сохранён в ${briefRelPath(runId)} ворктри рана — потерял контекст, перечитай его.`,
      `Репозиторий: ${projectPath ?? 'см. воркспейс'}. Ворктри воркеров: name:${worktreeName}.`,
      ...(context && context.trim() !== ''
        ? [`КОНТЕКСТ ОТ ПРЕДЫДУЩЕЙ РАБОТЫ (передал человек): ${context.trim()}. Первым делом прочитай перечисленные артефакты (отчёты, план, openspec-изменение, файлы) и используй их факты как данность; то, что в них зафиксировано, не переспрашивай — уточняй только пробелы, которых там нет.`]
        : []),
      '',
      'Флоу (веди строго по порядку):',
      flow,
      '',
      'Действия:',
      `1. Немедленно: orca orchestration run-use --id ${runId} --json`,
      `2. orca orchestration task-list --run ${runId} --json — стартуй готовые шаги: orca orchestration worker-start --task <id> --worktree name:${worktreeName} <запуск воркера> --json, где <запуск воркера> — флаги --agent/--model/--effort из строки шага (у подшага — «[запуск: …]»), дословно. Подшаг (строка «•») принадлежит своему шагу — его фаза отсчитывается от ЭТОГО шага, не от соседних. Получил task_not_startable — значит рано: зависимости не закрыты, вернись позже. Не перетасовывай порядок сам.`,
      '2a. Агент, модель и effort воркера в строке шага — выбор человека, а не подсказка. Не заменяй их по своему усмотрению, даже если, по-твоему, другому агенту доступны нужные инструменты (Jira, Confluence, поиск): запусти как задано. Считаешь, что нужен другой агент, — всё равно запусти как задано и напиши об этом человеку в чат.',
      '2b. fallback (a → b) в строке шага — цепочка на случай ПРОВАЛА воркера: пока воркер работает, агент не меняй; воркер провалился — перезапусти шаг на следующем агенте цепочки (модель шага бери, только если этот агент её поддерживает, иначе — умолчание агента).',
      '3. Отчёты завершившихся — worker-read; строка VERDICT: approve | request-changes в отчёте ревью управляет циклами доработки. Цикл доработки = ПЕРЕЗАПУСК целевого шага: task-update --id <task> --status pending, затем worker-start заново с теми же флагами запуска из строки шага (замечания ревью передай в --prompt-файле или сообщением в диспетчер). СВОИ задачи (task-create) НЕ создавай — раунды считает движок, всё нужное уже в задачах шаблона.',
      '3a. Контейнер проверок (шаг без воркера): итог блока — отчёты всех запущенных проверок. request-changes или падение ЛЮБОЙ запущенной проверки = блок реджектнут: перезапусти on_reject-цель блока, собрав замечания ВСЕХ отклонивших проверок в один раунд (не по одному на проверку); после доработки перезапусти только отклонившие/падавшие проверки — одобрившие не дублируй.',
      '3b. task-create разрешён ТОЛЬКО в двух случаях: (1) рой-части шага с РОЙ (рецепт выше); (2) RUN-подшаги, которые воркер явно запросил строками «RUN: …» в отчёте. ВСЁ остальное — перезапуск существующей задачи: task-update --id <task> --status pending, затем worker-start с теми же флагами запуска из строки шага (замечания передай сообщением в диспетчер). Под запретом в частности: повтор проверки, доработка после ревью, упавшие тесты, fixup, «dev followup», доводка перед коммитом, «ещё чуть-чуть» — для каждой такой работы в шаблоне ЕСТЬ шаг, используй его. Лишняя задача выпадает из шаблона, уезжает в конец плана, теряет вердикт-историю и захламляет план. Сомневаешься, создавать ли задачу — значит НЕ создавать: ищи шаг шаблона.',
      '4. Вопросы воркеров — orchestration check; отвечай reply, решай сам всё, что решаемо.',
      '4a. optional-подшаги — условные: если тип задачи явно не требует (например, нет бэкенда — не запускай бэкенд-проверку), пропускай их и не жди.',
      'Факты и контекст (главная твоя работа между шагами):',
      '• Отчёт каждого шага — источник фактов для следующих. Прочитал отчёт — вынь из него фактический блок (пути, версии, решения, замечания) и пересылай следующему воркеру при старте: разработчику — план + замечания ревью + факты ресёрча; ревьюеру — артефакт + факты, влияющие на проверку.',
      '• Запуская подшаг по RUN: из отчёта родителя — передай ему ТОЧНЫЙ список вопросов/фактов, которые родитель просил собрать (скопируй их из отчёта, не пересказывай).',
      '• Результат подшага верни родителю дословно в этом же ключе: воркер.wait — не жди; worker-read отчёт подшага и приложи его факты к следующему раунду родителя.',
      '• Ничего не додумывай за воркеров: пересылай факты как есть, свои выводы помечай отдельно.',
      '5. Не можешь решить — напиши человеку в этот чат (суть, варианты, рекомендация) и заверши ход.',
      `6. Гейт из флоу — стоп для человека. Задай вопрос в этот чат (что именно подтверждается, варианты) и ЗАВЕРШИ ХОД — ответ придёт сюда сообщением, опрашивать ничего не нужно. Ответил человек в чате — возьми id гейта: orca orchestration gate-list --run ${runId} --json; сам закрой его: orca orchestration gate-resolve --id <gate_id> --resolution <решение> --json — и веди флоу по исходу. Нажал человек кнопку в панели — придёт письмо «Гейт решён человеком: …» с готовой командой: выполни её и продолжай. Шаг за гейтом не стартуй до решения.`,
      '6a. Письмо «Гейт решён человеком: skip» — пропуск по решению человека: выполни команды из письма по порядку (они закрывают перечисленные задачи с пометкой ПРОПУЩЕН и закрывают гейт как skip). Закрытые задачи НЕ запускай и не создавай взамен; продолжай флоу с шага, названного в письме (on_skip из брифа), как будто пропущенные шаги выполнены.',
      '6b. Письмо «Человек перезапустил шаг: …» — верни названные задачи в pending его командами и продолжай флоу с этого шага. Решение человека из панели — такое же решение, как ответ в чате: выполняй без повторных вопросов.',
      `6c. Команда вернула отказ run_required («No Run is bound») или consumer_fenced («needs the coordinator bound to the Run») — ран отвязан от тебя. Выполни orca orchestration run-use --id ${runId} --json и повтори команду.`,
      '7. Итог: когда последний шаг завершён, собери сводку по флою и закончи.'
    ].join('\n')
  }

  /** `VERDICT: approve|request-changes` in the report tail; default approve on failure to say.
   *  The LAST match wins: reports sometimes echo the protocol text («…одна из: VERDICT: approve
   *  VERDICT: request-changes») before the real verdict line — the first match would green
   *  a rejected review. */
  function parseVerdict(report: string): 'approve' | 'request-changes' {
    const matches = [...report.slice(-4000).matchAll(/VERDICT:\s*(approve|request-changes)/gi)]
    const match = matches[matches.length - 1]
    return match && match[1].toLowerCase() === 'request-changes' ? 'request-changes' : 'approve'
  }

  /** True when the report says the verdict explicitly (not the approve default). */
  function hasVerdictLine(report: string): boolean {
    return /VERDICT:\s*(approve|request-changes)/i.test(report.slice(-4000))
  }

  function parseJsonSafe<T>(text: string): T | null {
    try {
      return JSON.parse(text) as T
    } catch {
      return null
    }
  }

  /** Reviewers sometimes put the verdict only in their done-message subject; the run inbox
   *  keeps it. One extra bridge call, only when the report is silent. */
  /** Вердикт попытки из её done-сообщения. Скоуп — ДИСПЕТЧЕР, не задача: у задачи
   *  бывает несколько попыток, и task-скоупинг брал свежий worker_done рерана для
   *  старой попытки (раскрыл попытку №1 — её вердикт «поправился» на чужой approve).
   *  Старые сообщения без payload.dispatchId сверяются по taskId. */
  async function verdictFromInbox(taskId: string, dispatchId?: string): Promise<'approve' | 'request-changes' | null> {
    try {
      const raw = await bridge.run('orca orchestration inbox --json')
      const parsed = parseJsonSafe<{ result?: { messages?: Array<{ type?: string; subject?: string; payload?: { taskId?: string; dispatchId?: string } }> } }>(raw)
      const read = (m: { subject?: string }): 'approve' | 'request-changes' | null =>
        /request-changes/i.test(m.subject ?? '') ? 'request-changes'
          : /\bapprove\b/i.test(m.subject ?? '') ? 'approve'
          : null
      const done = (parsed?.result?.messages ?? []).filter((m) => m.type === 'worker_done')
      // первый проход — строго по диспетчеру попытки; старые сообщения без
      // payload.dispatchId — второй проход по taskId (может взять чужой реран,
      // но лучше так, чем терять вердикт совсем)
      if (dispatchId) {
        const hit = done.find((m) => (m.payload ?? {}).dispatchId === dispatchId)
        const v = hit ? read(hit) : null
        if (v) return v
      }
      const legacy = done.find((m) => (m.payload ?? {}).taskId === taskId)
      return legacy ? read(legacy) : null
    } catch {
      return null
    }
  }

  function extractRemarks(report: string): string {
    const idx = report.lastIndexOf('VERDICT:')
    const remarks = idx >= 0 ? report.slice(Math.max(0, idx - 3000), idx) : report.slice(-3000)
    return remarks.trim().slice(0, 2500) || 'См. полный отчёт ревьюера.'
  }

  async function updateStatusBar(snap: WfSnapshot): Promise<void> {
    const pendingGates = snap.gates.filter((g) => g.status === 'pending').length
    const ready = snap.tasks.filter((t) => t.status === 'ready').length
    const text = snap.error ? 'WF: ошибка' : pendingGates > 0 ? `WF: ⏳ ${pendingGates} гейт(ов)` : ready > 0 ? `WF: ▶ ${ready}` : 'WF: ок'
    await orca.host.call('statusBar.update', {
      id: 'wf-status',
      text,
      tone: pendingGates > 0 ? 'warning' : snap.error ? 'danger' : 'neutral',
      tooltip: snap.error ?? (snap.run ? snap.run.objective : 'Workflow View')
    })
  }

  // The refresh loop reads the interval setting every cycle, so Settings changes apply at once.
  let stopped = false
  let wakeTimer: ReturnType<typeof setTimeout> | null = null
  const wakeSoon = (): void => {
    if (wakeTimer) clearTimeout(wakeTimer)
    wakeTimer = setTimeout(() => {
      wakeTimer = null
      void refresh()
    }, 1_000)
  }
  const verdictFilling = new Set<string>()
  const eventsSub = orca.events.on('agent.status.changed', wakeSoon)
  // The bridge is pinned to the project's own workspace, so focus changes do not touch it —
  // only the project cache goes stale.
  const workspaceSub = orca.events.on('workspace.changed', () => {
    projectCache = null // focus moved: re-detect the project on the next ask
    wakeSoon()
  })
  const loop = async (): Promise<void> => {
    while (!stopped) {
      const storedMs = await orca.settings.get('refreshMs')
      const ms = clampRefresh(storedMs)
      await new Promise((resolve) => setTimeout(resolve, ms))
      if (stopped) break
      await refresh()
    }
  }
  void loop()
  stopTimer = () => {
    stopped = true
    if (wakeTimer) clearTimeout(wakeTimer)
    eventsSub.dispose()
    workspaceSub.dispose()
  }

  // ---- templates ---------------------------------------------------------------------------------

  /** Откуда взята библиотека: `bundled` — встроенная (только для чтения), иначе свой каталог
   *  из настройки `libraryDir`. `configured` — что вписано в настройке (пусто = не задано). */
  type Library = { dir: string; bundled: boolean; configured: string }
  // A local path expansion, no bridge round-trip: reading the library must not depend
  // on any workspace's focus.
  async function resolveLibrary(): Promise<Library> {
    const stored = await orca.settings.get('libraryDir')
    const configured = typeof stored === 'string' ? stored.trim() : ''
    if (configured !== '') {
      const dir = expandHome(configured)
      if (librarySeams.exists(dir)) return { dir, bundled: false, configured }
    }
    // Своего каталога нет — не задан или его не существует: работает встроенная библиотека,
    // а Настройки показывают, что вписанный каталог не найден.
    const dir = librarySeams.bundledDir()
    return {
      dir: dir ?? expandHome('~/.orca/workflow-view/workflows'),
      bundled: dir !== null,
      configured
    }
  }
  async function libraryDir(): Promise<string> {
    return (await resolveLibrary()).dir
  }
  const READONLY_LIBRARY =
    'встроенная библиотека плагина — только для чтения: её заменяет обновление. Укажи свой каталог в Настройках («Каталог библиотеки шаблонов») и повтори'
  /** Запись в библиотеку (копирование шаблона, удаление) — только в свой каталог. */
  async function writableLibrary(): Promise<string> {
    const lib = await resolveLibrary()
    if (lib.bundled) throw new BridgeError(READONLY_LIBRARY, 'cli_error')
    return lib.dir
  }
  // Строка в `orca plugin logs`: какая библиотека в работе — первое, что смотрят, если
  // «шаблонов нет».
  void resolveLibrary()
    .then((lib) => orca.log(`библиотека шаблонов: ${lib.dir}${lib.bundled ? ' (встроенная, только для чтения)' : ''}`))
    .catch(() => undefined)

  async function workflowsDir(source: 'library' | 'project', projectPath: string | null): Promise<string> {
    if (source === 'library') return libraryDir()
    if (!projectPath) throw new BridgeError('проект не выбран — открой панель в воркспейсе проекта или выбери проект в списке', 'cli_error')
    return `${projectPath.replace(/\/+$/, '')}/.orca/workflows`
  }

  /** Reads many files in one bridge command; answers path -> content. Base64 keeps the
   *  payload immune to the terminal's line wrapping. */
  async function readFiles(dir: string, files: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    if (files.length === 0) return out
    const parts = files.map((f) => `echo __FILE__${f}; base64 < ${shellQuote(`${dir}/${f}`)} || true`)
    const output = await bridge.run(parts.join('; '))
    let current: string | null = null
    const chunks: string[] = []
    for (const line of output.split('\n')) {
      if (line.startsWith('__FILE__')) {
        if (current) out[current] = fromBase64(chunks.join(''))
        current = line.slice('__FILE__'.length).trim()
        chunks.length = 0
      } else if (current) {
        chunks.push(line.trim())
      }
    }
    if (current) out[current] = fromBase64(chunks.join(''))
    return out
  }

  async function listTemplates(source: 'library' | 'project', projectPath: string | null): Promise<WfTemplate[]> {
    everUsed = true
    const dir = await workflowsDir(source, projectPath)
    // One bridge command does the whole listing: marker + base64 per yaml file, so a directory
    // of templates costs a single terminal round-trip instead of one per file.
    const listing = await bridge.run(
      `for f in ${shellPath(dir)}/*.yaml; do [ -f "$f" ] || continue; echo "__WF_LS__\${f##*/}"; base64 < "$f"; echo __WF_LE__; done`
    )
    const files: Record<string, string> = {}
    let current: string | null = null
    const chunks: string[] = []
    for (const line of listing.split('\n')) {
      if (line.startsWith('__WF_LS__')) {
        if (current) files[current] = fromBase64(chunks.join(''))
        current = line.slice('__WF_LS__'.length).trim()
        chunks.length = 0
      } else if (line.trim() === '__WF_LE__') {
        if (current) files[current] = fromBase64(chunks.join(''))
        current = null
        chunks.length = 0
      } else if (current !== null) {
        chunks.push(line.trim())
      }
    }
    if (current) files[current] = fromBase64(chunks.join(''))
    const yamlFiles = Object.keys(files)
    if (yamlFiles.length === 0) return []
    const templates: WfTemplate[] = []
    const specFiles: Record<string, string | null> = {}
    for (const file of yamlFiles) {
      const fallbackId = file.replace(/\.workflow\.yaml$|\.yaml$/, '')
      try {
        const parsed = parseTemplate(file, parseYaml(files[file] ?? ''))
        templates.push({
          id: parsed.id,
          title: parsed.title,
          source,
          sourcePath: dir,
          file,
          steps: parsed.steps,
          error: null,
          workers: parsed.workers,
          workersFolder: null,
          stepFolders: [],
          missingWorkers: [],
          coordinator: null,
          coordinatorGeneral: null
        })
        for (const step of parsed.steps) if (parsed.specFiles[step.id]) specFiles[parsed.specFiles[step.id] as string] = null
      } catch (error) {
        templates.push({
          id: fallbackId,
          title: fallbackId,
          source,
          sourcePath: dir,
          file,
          steps: [],
          error: message(error),
          workers: null,
          workersFolder: null,
          missingWorkers: [],
          coordinator: null,
          coordinatorGeneral: null
        })
      }
    }
    // Resolve worker cards into steps (agents, models, failover chains) for the preview,
    // and surface steps whose worker has no card. Одноимённая карточка из папки шаблона (явное
    // `workers` или папка с именем его id) заменяет общую — превью показывает агента той
    // карточки, что пойдёт в ран; `workersFolder` называет папку, когда она что-то заменила.
    const every: WfSpecialist[] = []
    const common = await loadSpecialists(source === 'project' ? projectPath : null, false, [], every)
    for (const template of templates) {
      if (template.error) continue
      const folder = workerFolderOf(template)
      const specialists = bindWorkerFolder(folder, common, every)
      template.workersFolder = specialists.some((card) => card.file === `${folder}/${card.slug}.yaml`) ? folder : null
      const resolved = resolveSteps(template, specialists, {}, every)
      template.steps = resolved
      // Карточку каждого воркера ищем там же, где её ищет ран: папка шага → карточки шаблона.
      const missing: string[] = []
      const library: string[] = []
      const stepFolders: string[] = []
      for (const step of resolved) {
        const cards = stepCards(step, specialists, every)
        if (cards.some((card) => card.file === `${step.id}/${card.slug}.yaml`)) stepFolders.push(step.id)
        for (const unit of [step, ...(step.sub ?? [])] as Array<{ specialist?: string | null; agent?: string | null }>) {
          if (!unit.specialist) continue
          const card = cards.find((c) => c.slug === unit.specialist)
          if (!card && !unit.agent) missing.push(unit.specialist)
          if (card?.origin === 'library') library.push(unit.specialist)
        }
      }
      template.missingWorkers = [...new Set(missing)]
      template.stepFolders = stepFolders
      // Карточка координатора шаблона (агент, модель, effort) — панель подписывает ею «по карточке».
      template.coordinator = coordinatorCard(coordinatorFor(template.id, specialists))
      // Общая карточка — отдельным полем: в форме на неё можно переключиться, не потеряв её промпт.
      template.coordinatorGeneral = coordinatorCard(specialists.find((sp) => sp.slug === 'coordinator'))
      // Проектный шаблон: воркеры, у которых нет карточки в проекте, работают библиотечной —
      // панель называет их, чтобы подмена не была тайной.
      template.libraryWorkers = source === 'project' ? [...new Set(library)] : []
    }
    // Resolve specFile contents in one more round-trip when any template uses them.
    const specDirs = Object.keys(specFiles)
    if (specDirs.length === 0) return templates
    const specs = await readFiles(dir, specDirs)
    for (const template of templates) {
      if (template.error) continue
      template.steps = template.steps.map((step) => {
        const rel = specFilesFor(template, step)
        return rel ? { ...step, spec: specs[rel] ?? step.spec } : step
      })
    }
    return templates
  }

  /** The spec path a step declares (re-parsed from the file we already read; cheap). */
  function specFilesFor(template: WfTemplate, step: WfStep): string | null {
    void template
    return step.specFile
  }

  // ---- specialists (aip-style) -----------------------------------------------------------------

  /** Затемнённая карточка: файл с тем же именем, что у уже принятой карточки того же каталога. */
  type ShadowedCard = { file: string; by: string }

  /** Loads `<repo>/.orca/workers/*.yaml` and the library's `workers/` in one batch. A card answers
   *  to its flat file name (`plan/code-researcher.yaml` → `code-researcher`) and to its path
   *  without the extension (`plan/code-researcher`). One card per flat name: the project's card
   *  beats the library's, and inside one directory the shallowest file wins (`web-searcher.yaml`
   *  over `plan/web-searcher.yaml`), ties broken by path. Files that lost go to `shadowed` — the
   *  editor tells the person, otherwise they sit on disk without any effect.
   *  Прежде порядок был «как отсортировал find»: `plan/web-searcher.yaml` стоял раньше корневого
   *  (p < w) и побеждал, а `docs-researcher.yaml` — раньше `plan/…` (d < p) и побеждал уже он. */
  /** Одна карточка из файла каталога воркеров; неразборчивая — с текстом ошибки вместо падения списка. */
  function parseWorkerCard(content: string, slug: string, rel: string, origin: WfSpecialist['origin']): WfSpecialist {
    try {
      const raw = parseYaml(fromBase64(content)) as { [k: string]: unknown }
      return {
        slug,
        // Путь карточки относительно `.orca/workers` — править и удалять её нужно в её файле.
        file: `${rel}.yaml`,
        agent: String(raw.agent ?? 'claude'),
        model: typeof raw.model === 'string' ? raw.model : null,
        effort: typeof raw.effort === 'string' ? raw.effort : null,
        swarm: {
          enabled: (raw as { swarm?: { enable?: unknown } }).swarm?.enable === true,
          limit: typeof (raw as { swarm?: { limit?: unknown } }).swarm?.limit === 'number' && ((raw as { swarm?: { limit?: number } }).swarm?.limit as number) > 0
            ? Math.floor((raw as { swarm?: { limit?: number } }).swarm?.limit as number)
            : null
        },
        fallback: Array.isArray(raw.fallback) ? raw.fallback.map(String) : typeof raw.fallback === 'string' && raw.fallback !== '' ? [String(raw.fallback)] : [],
        // `prompt:` is the card key; `spec:` is the legacy spelling still used by
        // the shipped demo cards and older projects — read both.
        spec: typeof raw.prompt === 'string' ? raw.prompt : typeof raw.spec === 'string' && raw.spec !== '' ? raw.spec : null,
        error: null,
        origin
      }
    } catch (error) {
      return { slug, file: `${rel}.yaml`, agent: 'claude', model: null, effort: null, swarm: { enabled: false, limit: null }, fallback: [], spec: null, error: message(error), origin }
    }
  }

  /** `every` (если передан) собирает ВСЕ карточки, включая затемнённые: они ни на что не влияют
   *  по плоскому слагу, но шаблон с папкой (`workers`) берёт их из своей папки. */
  async function loadSpecialists(
    projectPath: string | null,
    onlyProject = false,
    shadowed: ShadowedCard[] = [],
    every: WfSpecialist[] = []
  ): Promise<WfSpecialist[]> {
    const root = projectPath ? projectPath.replace(/\/+$/, '') : null
    const dirs: Array<string> = []
    if (root) dirs.push(`${root}/.orca/workers`)
    if (!onlyProject) {
      const lib = (await libraryDir()).replace(/\/workflows$/, '')
      dirs.push(`${lib}/workers`)
    }
    const out: WfSpecialist[] = []
    // Cross-directory dedup: seenSlugs lives OUTSIDE the dir loop — the project's cards win
    // over the library demos (dirs order). A Map built from the list keeps the LAST duplicate,
    // so without this the library's demo card silently overwrote the project card for every
    // colliding slug (empty spec -> task-create dies mid-instantiate).
    const seenSlugs = new Set<string>()
    for (const dir of dirs) {
      let listing = ''
      // Откуда карточка: проект или библиотека. Проектная карточка побеждает библиотечную
      // с тем же именем; шаги без проектной карточки работают библиотечной — панель их называет.
      const origin: WfSpecialist['origin'] = root !== null && dir === `${root}/.orca/workers` ? 'project' : 'library'
      try {
        listing = await bridge.run(
          `cd ${shellPath(dir)} 2>/dev/null && find . -type f -name '*.yaml' | sort | while read -r f; do echo "__WF_LS__$f"; base64 < "$f"; echo __WF_LE__; done; true`
        )
      } catch (error) {
        // A missing directory answers empty (the `cd … 2>/dev/null &&` guard); anything
        // else is an infrastructure failure — propagate it instead of pretending the
        // project has no worker cards (which would fake missingWorkers on every step).
        if (error instanceof BridgeError) throw error
        continue
      }
      // Файлы каталога: сначала карточки у корня, затем вложенные — по глубине, при равной
      // глубине по пути. Так одноимённые карточки решаются всегда в пользу корневой.
      const files: Array<{ rel: string; content: string }> = []
      let current: { rel: string; chunks: string[] } | null = null
      const close = (): void => {
        if (current) files.push({ rel: current.rel, content: current.chunks.join('') })
        current = null
      }
      for (const line of listing.split('\n')) {
        if (line.startsWith('__WF_LS__')) {
          close()
          current = { rel: line.slice('__WF_LS__'.length).trim(), chunks: [] }
        } else if (line.trim() === '__WF_LE__') {
          close()
        } else if (current) {
          current.chunks.push(line.trim())
        }
      }
      close()
      const depth = (rel: string): number => rel.replace(/^\.\//, '').split('/').length
      files.sort((x, y) => depth(x.rel) - depth(y.rel) || x.rel.localeCompare(y.rel))
      const winnerFile = new Map<string, string>()
      for (const file of files) {
        const rel = file.rel.replace(/^\.\//, '').replace(/\.yaml$/, '')
        // Nested layout: `plan/code-researcher.yaml` answers both to `code-researcher`
        // (flat name) and `plan/code-researcher`.
        const slug = rel.includes('/') ? rel.slice(rel.lastIndexOf('/') + 1) : rel
        const card = parseWorkerCard(file.content, slug, rel, origin)
        every.push(card)
        if (seenSlugs.has(slug)) {
          // Проиграла одноимённой карточке этого же каталога: файла она не заменяет и не действует.
          if (winnerFile.has(slug)) shadowed.push({ file: `${rel}.yaml`, by: winnerFile.get(slug) as string })
          continue
        }
        seenSlugs.add(slug)
        seenSlugs.add(rel)
        winnerFile.set(slug, `${rel}.yaml`)
        out.push(card)
      }
    }
    return out
  }

  /** Папка карточек шаблона: явная (`workers: <папка>`) или, по умолчанию, названная его id —
   *  шаблон `research` смотрит в `.orca/workers/research/` без всяких полей. */
  function workerFolderOf(template: { id: string; workers?: string | null }): string {
    return template.workers?.trim() || template.id
  }

  /** Карточки шаблона с папкой: карточка `<папка>/<слаг>.yaml` заменяет общую с тем же слагом —
   *  так два флоу с одинаковыми слагами работают разными карточками (общие — на одном агенте,
   *  в папке — на другом). Своей карточки нет — остаётся общая. Папки нет — тоже.
   *  `every` — все карточки, включая затемнённые: карточка папки почти всегда такая. */
  function bindWorkerFolder(folder: string | null | undefined, cards: WfSpecialist[], every: WfSpecialist[]): WfSpecialist[] {
    if (!folder) return cards
    const own = new Map<string, WfSpecialist>()
    for (const card of every) {
      if (card.file !== `${folder}/${card.slug}.yaml`) continue
      if (!own.has(card.slug) || card.origin === 'project') own.set(card.slug, card)
    }
    if (own.size === 0) return cards
    const bound = cards.map((card) => own.get(card.slug) ?? card)
    const known = new Set(bound.map((card) => card.slug))
    for (const [slug, card] of own) if (!known.has(slug)) bound.push(card)
    return bound
  }

  /** Карточки воркеров шага: сначала его собственная папка — `<id шага>/<слаг>.yaml` (по ТЗ),
   *  затем те, что действуют для шаблона (`base`). */
  function stepCards(step: { id: string }, base: WfSpecialist[], every: WfSpecialist[]): WfSpecialist[] {
    return bindWorkerFolder(step.id, base, every)
  }

  /** Карточки для шаблона: общие (проект побеждает библиотеку, менее вложенный файл — более
   *  вложенный) и с подменой из папки шаблона — явной (`workers`) или названной его id. */
  async function templateCards(
    template: { id: string; workers?: string | null },
    projectPath: string | null
  ): Promise<{ cards: WfSpecialist[]; every: WfSpecialist[] }> {
    const every: WfSpecialist[] = []
    const cards = await loadSpecialists(projectPath, false, [], every)
    return { cards: bindWorkerFolder(workerFolderOf(template), cards, every), every }
  }

  /** Файл карточки внутри каталога воркеров. `file` — путь существующей карточки относительно
   *  него (только вниз, имя файла совпадает со слагом); без него — `<slug>.yaml` в корне.
   *  Карточки живут и во вложенных папках (`plan/web-searcher.yaml`); запись по плоскому имени
   *  создавала в корне вторую, одноимённую, и правка не действовала. */
  function cardFileIn(root: string, slug: string, file: string | undefined | null): string {
    if (file === undefined || file === null || file.trim() === '') return `${root}/${slug}.yaml`
    const rel = file.trim().replace(/^\.?\//, '')
    if (!/^[-A-Za-z0-9_]+(?:\/[-A-Za-z0-9_]+)*\.yaml$/.test(rel)) throw new BridgeError(`это не файл карточки: ${file}`, 'cli_error')
    if (rel.split('/').pop() !== `${slug}.yaml`) throw new BridgeError(`файл «${rel}» не принадлежит воркеру «${slug}»`, 'cli_error')
    return `${root}/${rel}`
  }

  /** Resolves `specialist:` references into agent/model/spec, in steps and sub-children.
   *  Карточка воркера шага — сперва из папки шага (`.orca/workers/<id шага>/<слаг>.yaml`), затем
   *  из карточек шаблона (`base`: папка шаблона уже учтена), затем общие. Папка шага названа его
   *  id — так шаги «план», «тесты», «код-ревью» разработки держат своих воркеров каждый у себя,
   *  а одноимённые карточки других шагов и общие их не подменяют. */
  function resolveSteps(template: WfTemplate, base: WfSpecialist[], specs: Record<string, string>, every: WfSpecialist[] = []): WfStep[] {
    const resolveUnit = (
      bySlug: Map<string, WfSpecialist>,
      specialist: string | null,
      agent: string | null,
      model: string | null,
      effort: string | null,
      fallback: string[],
      spec: string | null,
      specFile: string | null
    ): { agent: string | null; model: string | null; effort: string | null; fallback: string[]; spec: string | null } => {
      const specOverride = specFile ? (specs[specFile] ?? spec) : spec
      if (!specialist) return { agent, model, effort: model ? effort : null, fallback, swarm: { enabled: false, limit: null }, spec: specOverride ?? spec }
      const sp = bySlug.get(specialist)
      if (!sp) return { agent, model, effort: model ? effort : null, fallback, swarm: { enabled: false, limit: null }, spec: specOverride ?? spec }
      const finalModel = model ?? sp.model
      return {
        agent: agent ?? sp.agent,
        model: finalModel,
        effort: finalModel ? (effort ?? sp.effort) : null,
        fallback: fallback.length > 0 ? fallback : sp.fallback,
        swarm: sp.swarm,
        spec: specOverride ?? sp.spec
      }
    }
    return template.steps.map((step) => {
      const bySlug = new Map(stepCards(step, base, every).map((c) => [c.slug, c]))
      const own = resolveUnit(bySlug, step.specialist, step.agent, step.model, step.effort, step.fallback ?? [], step.spec, step.specFile)
      const sub = (step.sub ?? []).map((child) => ({
        ...child,
        ...resolveUnit(bySlug, child.specialist, child.agent, child.model, child.effort, child.fallback ?? [], child.spec, child.specFile)
      }))
      return { ...step, ...own, sub }
    })
  }

  // ---- instantiate ---------------------------------------------------------------------------------

  let stepsById = new Map<string, WfStep>()

  async function loadTemplate(
    source: 'library' | 'project',
    projectPath: string | null,
    templateId: string
  ): Promise<WfTemplate> {
    const templates = await listTemplates(source, projectPath)
    const template = templates.find((t) => t.id === templateId)
    if (!template) throw new BridgeError(`шаблон "${templateId}" не найден`, 'cli_error')
    if (template.error) throw new BridgeError(`шаблон "${templateId}": ${template.error}`, 'cli_error')
    return template
  }

  async function saveJob(job: WfJob, runId?: string | null): Promise<void> {
    const stored = await orca.storage.get('jobs')
    const jobs = (typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>) : {}) as Record<
      string,
      WfJob
    >
    if (runId !== undefined && runId !== null) job.runId = runId
    jobs[job.id] = job
    const ids = Object.keys(jobs).sort()
    for (const id of ids.slice(0, Math.max(0, ids.length - 20))) delete jobs[id]
    await orca.storage.set('jobs', jobs)
    orca.panels.post('job.progress', { job })
  }

  async function runInstantiate(input: {
    source: 'library' | 'project'
    projectPath: string | null
    templateId: string
    objective: string
    baseBranch: string | null
    worktreeName: string
    /** Агент, выбранный в форме: им запускается координатор. Пусто — по карточке координатора
     *  (`coordinator-<id шаблона>`, нет — `coordinator`); нет и её — агент по умолчанию из настроек. */
    agent?: string | null
    /** Точное имя git-ветки рана без префикса логина; null — пусть Orca даст <логин>/<имя>. */
    branch?: string | null
    /** Контекст от предыдущей работы (ворктри/ран/файлы) — уходит в бриф координатора. */
    context?: string | null
    /** Модель из формы: координатору — если агент выбран в форме; шагам ТОГО ЖЕ агента без своей
     *  модели — как запасная (id моделей у агентов разные). */
    raiseModel?: string | null
    /** Погружение координатора из формы — только вместе с моделью из формы. */
    raiseEffort?: string | null
  }): Promise<string> {
    const formAgent = (input.agent ?? '').trim()
    const formModel = (input.raiseModel ?? '').trim()
    const formEffort = (input.raiseEffort ?? '').trim()
    // Адрес от панели мог быть закэширован ещё до переезда (через симлинк): дальше он идёт
    // в селекторы Орки, которые симлинки не разрешают, — приводим к настоящему сразу.
    if (input.projectPath) input.projectPath = realPath(input.projectPath)
    if (input.source === 'project' && input.projectPath) bridge.pin(input.projectPath)
    const template = await loadTemplate(input.source, input.projectPath, input.templateId)
    const job: WfJob = {
      id: `job_${Date.now().toString(36)}`,
      kind: 'instantiate',
      label: template.title,
      status: 'running',
      step: 'run-create',
      runId: null,
      error: null
    }
    await saveJob(job)
    void (async () => {
      try {
        const objectiveSeed = input.objective.trim()
        // Имя ворктри решаем до всего остального: оно уходит в плейсхолдеры, состояние рана и бриф.
        // Имя совпало с существующим воркспейсом — ран поднимается В НЁМ: новая сессия
        // координатора в этом воркспейсе, отдельный ворктри не нужен (тест-кейсы пишутся к коду,
        // который лежит именно здесь; план и openspec остаются на месте). Ранов в одном воркспейсе
        // может быть несколько: панель привязывается к самому свежему, бриф у каждого рана свой.
        // Совпадение сверяем и по папке: displayName может не совпадать с ней (воркспейс
        // «YCLPRODUCT-68» лежит в momento-re). Селектор `name:` Орка понимает только displayName —
        // рана запоминаем его, что бы ни было вписано в форму.
        type ListedWorktree = { displayName?: string; path?: string }
        const tailOf = (p: string | undefined): string => (p ?? '').replace(/\/+$/, '').split('/').pop() ?? ''
        let reuseExisting = false
        let reusePath: string | null = null
        try {
          const taken = await bridge.json<{ result?: { worktrees?: ListedWorktree[] } }>('orca worktree list --json')
          const wanted = input.worktreeName
          const clash = (taken.result?.worktrees ?? []).find((w) => w.displayName === wanted || tailOf(w.path) === wanted)
          if (clash) {
            reuseExisting = true
            reusePath = (clash.path ?? '').trim() || null
            const shown = (clash.displayName ?? '').trim()
            if (shown !== '') input.worktreeName = shown
          }
        } catch {
          // списка ворктри нет — создаём с именем как есть; отказ создания скажет сам
        }
        const vars: Record<string, string> = {
          objective: objectiveSeed === '' ? 'Заголовок не задан; полную постановку передаст координатор после уточнения.' : objectiveSeed,
          repo: input.projectPath ?? '',
          base_branch: input.baseBranch ?? '',
          worktree: input.worktreeName
        }
        // Название рана — ровно то, что ввёл человек (первая строка, до 120 символов);
        // префикс титула шаблона убран — «development — …» не имел отношения к вводу.
        // Пустой заголовок — fallback на титул шаблона.
        // Карточки читаются ДО run-create: отсутствующий воркер или битая карточка
        // координатора — ошибка конфигурации, ран с ней не создаём (иначе в истории
        // остаётся пустой ран без задач).
        const { cards: specialists, every } = await templateCards(template, input.projectPath)
        const coordinator = coordinatorCardChecked(template.id, specialists)
        // Кем запускать координатора: явный выбор в форме сильнее карточки (coordinatorLaunch).
        const storedAgent = await orca.settings.get('defaultAgent')
        const launch = coordinatorLaunch(
          coordinator,
          formAgent,
          formModel,
          formEffort,
          typeof storedAgent === 'string' && storedAgent.trim() !== '' ? storedAgent.trim() : 'claude'
        )
        await assertLaunchable(launch)
        if (template.missingWorkers.length > 0) {
          throw new BridgeError(
            `нет карточек воркеров: ${template.missingWorkers.join(', ')} — создай их в .orca/workers или через кнопку «Воркеры» в редакторе`,
            'cli_error'
          )
        }
        const run = await cli<{ runId: string }>(
          `orca orchestration run-create --objective ${shellQuote(objectiveSeed === '' ? template.title : objectiveSeed.split('\n')[0].slice(0, 120))} --json`
        )
        // Which project this Run belongs to, so the panel can scope its Runs list.
        await orca.storage.set(`runmeta.${run.runId}`, {
          projectPath: input.projectPath,
          templateId: template.id,
          objective: input.objective,
          context: input.context ?? null,
          at: Date.now()
        })
        job.step = 'tasks'
        await saveJob(job, run.runId)
        stepsById = new Map(template.steps.map((s) => [s.id, s]))
        // Resolve specialists into the steps, then flatten blocks into task units.
        const specPaths = new Set<string>()
        for (const step of template.steps) {
          if (step.specFile) specPaths.add(step.specFile)
          for (const child of step.sub ?? []) if (child.specFile) specPaths.add(child.specFile)
        }
        const dir = await workflowsDir(input.source, input.projectPath)
        const specs = specPaths.size > 0 ? await readFiles(dir, [...specPaths]) : {}
        const resolved = resolveSteps(template, specialists, specs, every)
        const { units, blockWatches } = materialize(resolved)
        const taskOf = new Map<string, string>()
        for (const unit of topoUnits(units)) {
          if (!unit.agent) continue
          const spec = applyPlaceholders(unit.spec ?? '', vars)
          const title = applyPlaceholders(unit.title ?? unit.id, vars)
          const specFile = `/tmp/wfv-${job.id}-${unit.id}.md`
          await bridge.run(`printf %s ${shellQuote(toBase64(spec))} | base64 -d > ${specFile}`)
          const deps = unit.deps.map((d) => taskOf.get(d)).filter((d): d is string => Boolean(d))
          const depsFlag = deps.length > 0 ? ` --deps ${shellQuote(JSON.stringify(deps))}` : ''
          const task = await cli<{ taskId: string; id?: string }>(
            `orca orchestration task-create --run ${shellQuote(run.runId)} --task-title ${shellQuote(
              `${unit.id} ${title}`
            )} --spec-file ${specFile}${depsFlag} --json`
          )
          taskOf.set(unit.id, String(task.taskId ?? task.id ?? ''))
          job.step = `task ${unit.id}`
          await saveJob(job)
          if (unit.gate) {
            await bridge.run(
              `orca orchestration gate-create --task ${shellQuote(
                taskOf.get(unit.id) as string
              )} --question ${shellQuote(applyPlaceholders(unit.gate.question, vars))} --options ${shellQuote(
                JSON.stringify(unit.gate.options)
              )} --json`
            )
          }
        }
        job.step = 'materialized'
        await saveJob(job)
        // Auto-pilot bookkeeping: per-task step configs, review retry pairs, optional subs.
        const autoTasks: Record<string, { stepId: string; agent: string; model: string | null; effort: string | null; fallback: string[]; order: number }> = {}
        for (const unit of units) {
          const taskId = taskOf.get(unit.id)
          if (!taskId || !unit.agent) continue
          const launch = unitLaunch(unit, formAgent, formModel)
          autoTasks[taskId] = {
            stepId: unit.id,
            agent: unit.agent,
            model: launch.model,
            effort: launch.effort,
            fallback: unit.fallback ?? [],
            // Flow position of the unit: the CLI reorders task-list freely (status flips,
            // retries), so the panel must sort by this stamp to keep the template's order.
            order: topoUnits(units).findIndex((u) => u.id === unit.id)
          }
        }
        // aip semantics: on_reject on a review unit sends the work back to on_reject.goto.
        const autoReviews: Record<
          string,
          { devTaskId: string; devStepId: string; maxRounds: number; source: 'verdict' | 'failure' }
        > = {}
        for (const unit of units) {
          if (!unit.onReject) continue
          const reviewTaskId = taskOf.get(unit.id)
          const devTaskId = taskOf.get(unit.onReject.goto)
          if (reviewTaskId && devTaskId) {
            autoReviews[reviewTaskId] = {
              devTaskId,
              devStepId: unit.onReject.goto,
              maxRounds: unit.onReject.maxRounds,
              source: 'verdict'
            }
          }
        }
        // A parentless block with on_reject: any watched child failing counts as rejection.
        const stepIdToTask = new Map<string, string>()
        for (const unit of units) {
          const t = taskOf.get(unit.id)
          if (t) stepIdToTask.set(unit.id, t)
        }
        for (const watch of blockWatches) {
          const devTaskId = stepIdToTask.get(watch.goto)
          if (!devTaskId) continue
          for (const childId of watch.children) {
            const childTask = stepIdToTask.get(childId)
            if (childTask) {
              autoReviews[childTask] = { devTaskId, devStepId: watch.goto, maxRounds: watch.maxRounds, source: 'failure' }
            }
          }
        }
        // Optional sub-steps: started on a RUN: <id> request from the parent's report.
        const autoOptionals: Record<string, { parentTaskId: string; stepId: string }> = {}
        // Every sub-step task knows its owning block task, so the panel can nest them.
        const autoChildren: Record<string, string> = {}
        for (const unit of units) {
          if (unit.role !== 'child') continue
          const parentTaskId = stepIdToTask.get(unit.stepId)
          const ownTaskId = taskOf.get(unit.id)
          if (!ownTaskId) continue
          // A pure block (no spec of its own) has no parent task: anchor by the step id,
          // the panel renders such groups under a block header.
          autoChildren[ownTaskId] = parentTaskId && parentTaskId !== ownTaskId ? parentTaskId : `step:${unit.stepId}`
          if (unit.optional && parentTaskId) autoOptionals[ownTaskId] = { parentTaskId, stepId: unit.id }
        }
        // on_skip шага едет вместе с его гейтом: при материализации гейт лежит на удерживаемой
        // задаче — по её id снапшот и найдёт цель пропуска.
        const autoGates: Record<string, { goto: string | null }> = {}
        for (const unit of units) {
          if (!unit.gate) continue
          const taskId = taskOf.get(unit.id)
          if (taskId) autoGates[taskId] = { goto: unit.onSkip?.goto ?? null }
        }
        await orca.storage.set(`auto.${run.runId}`, {
          worktreeName: input.worktreeName,
          repoPath: input.projectPath,
          baseBranch: input.baseBranch,
          firstStarted: false,
          tasks: autoTasks,
          reviews: autoReviews,
          optionals: autoOptionals,
          children: autoChildren,
          gates: autoGates,
          verdicts: {},
          rounds: {},
          triedAgents: {},
          actions: 0,
          stopped: null,
          driver: 'coordinator',
          coordinatorTerminal: null,
          coordinator: launch,
          worktreePath: reusePath,
          briefRel: briefRelPath(run.runId)
        })
        // The run is led by a live coordinator agent. First make sure the run's worktree workspace
        // exists (the existing one named in the form, or a new one) — then launch the coordinator
        // session THERE — the main checkout stays untouched.
        // Ворктри готовится ДО перехватчика запуска координатора: его отказ — это провал
        // подъёма (рана без ворктри не куда стартовать), а не «координатор не поднялся,
        // поднимите вручную». Внутри того try отказ создания глушился, и панель получала
        // статус «готово» с советом, который не исполнить.
          const baseFlag = input.baseBranch ? ` --base-branch ${shellQuote(input.baseBranch)}` : ''
          // Явная ветка (--branch) подменяет сконструированное <логин>/<имя> целиком;
          // в имя ветки разрешён ограниченный набор символов git — остальное срезаем.
          const rawBranch = typeof input.branch === 'string' ? input.branch.trim() : ''
          const branchFlag = rawBranch !== '' ? ` --branch ${shellQuote(rawBranch.replace(/[^A-Za-z0-9._/-]+/g, '-').replace(/^-+|-+$/g, '') || rawBranch)}` : ''
          // Существующий воркспейс решён выше (reuseExisting): ветки из формы тогда не используются —
          // у воркспейса ветка уже есть, панель говорит об этом под полем. Новый ворктри создаётся
          // только когда такого имени нет.
          const worktreeName = input.worktreeName
          if (!reuseExisting) {
            // Репозиторий — по id: адрес проекта в реестре Орки может отличаться от настоящего
            // (переезд на другой логин: старый дом оставили симлинком), а реестр сравнивает
            // адреса строково — `--repo path:<настоящий>` даёт repo_not_found.
            const repoFlag = `--repo ${shellQuote(await repoSelector(input.projectPath ?? '.'))}`
            let createdOut = ''
            try {
              createdOut = await bridge.run(
                `orca worktree create ${repoFlag} --name ${shellQuote(worktreeName)}${baseFlag}${branchFlag} --json`,
                90_000
              )
            } catch (error) {
              throw new BridgeError(`ворктри «${worktreeName}» не создан: ${causeOf(error)}`, 'cli_error')
            }
            // CLI печатает отказ и с нулевым кодом выхода — разбираем ответ
            let createdDoc: { ok?: boolean; error?: { code?: unknown; message?: unknown } | null } | null = null
            try {
              createdDoc = JSON.parse(extractJson(createdOut)) as typeof createdDoc
            } catch {
              createdDoc = null // не-JSON ответ: ниже убедимся, что ворктри появился в списке
            }
            if (createdDoc && createdDoc.ok === false) {
              const err = createdDoc.error ?? null
              throw new BridgeError(
                `ворктри «${worktreeName}» не создан: ${String(err?.code ?? '')}${err?.message ? ' — ' + String(err.message) : ''}`,
                'cli_error'
              )
            }
          }
        // Ворктри должен существовать до запуска: иначе `agent launch` не найдёт воркспейс,
        // и ран останется с задачами, но без водителя. Проверка — вне перехватчика запуска
        // координатора: это провал подъёма, а не «координатор не поднялся».
        // Карточка координатора — по соглашению имени: `coordinator-<id шаблона>` (своя роль
        // и специфика флоу), нет такой — общий `coordinator`. Поле в шаблоне не нужно: у рана
        // ровно один шаблон — значит, и карточка предсказуема.
        // Шаги — разрешённые по карточкам: в брифе координатор получает готовые флаги запуска
        // каждого воркера (тот же расчёт, что записан в задачи рана), а не имена карточек.
        const brief = coordinatorBrief(
          run.runId,
          { ...template, steps: resolved },
          objectiveSeed,
          input.worktreeName,
          input.projectPath,
          input.context ?? null,
          coordinatorSpec(coordinator),
          formAgent,
          formModel
        )
        // The brief lives as a file too: any session in the run's worktree can pick up the
        // coordinator role (run-use + read the brief) — the role is portable, not nailed
        // to the one session the plugin launched.
        // Существующий воркспейс берём по пути, решённому при выборе имени; по имени ищем только
        // ворктри, созданный этим подъёмом.
        let runWorktreePath: string | null = reusePath
        try {
          if (!runWorktreePath) {
            const wts = await bridge.json<{ result?: { worktrees?: Array<{ displayName?: string; path?: string }> } }>('orca worktree list --json')
            runWorktreePath =
              (wts.result?.worktrees ?? []).find(
                (w) => w.displayName === input.worktreeName || (w.path ?? '').endsWith(`/${input.worktreeName}`)
              )?.path ?? null
          }
        } catch {
          // списка воркспейсов нет — путь остаётся прежним; ниже скажем, если ворктри не найден
        }
        if (runWorktreePath) {
          try {
            await bridge.run(
              `mkdir -p ${shellPath(`${runWorktreePath}/.orca`)} && echo ${shellQuote(toBase64(brief))} | base64 -d > ${shellPath(`${runWorktreePath}/${briefRelPath(run.runId)}`)}`
            )
          } catch (error) {
            // Бриф — источник правил координатора (промт запуска лишь указывает на файл): без него
            // ран не поведёшь — сворачиваем, пока нет ни водителя, ни воркеров.
            await purgeRun(run.runId).catch(() => undefined)
            throw new BridgeError(`бриф координатора не записан в ворктри рана: ${causeOf(error)}`, 'cli_error')
          }
        }
        // Координатору нужен существующий ворктри: без него `agent launch` просто не найдёт
        // воркспейс, и ран останется с задачами, но без водителя. Не молчим.
        if (!runWorktreePath) {
          throw new BridgeError(
            `ворктри «${input.worktreeName}» не найден в списке воркспейсов Орки — координатору некуда стартовать`,
            'cli_error'
          )
        }
        try {
          // The HOST agent.launch types the prompt the instant the terminal exists — a
          // still-booting agent CLI means the brief lands in a bare shell and is lost. The
          // CLI `orca agent launch` waits for the agent properly, so the coordinator starts
          // through it, in the run's own worktree; one verification + retry as a belt.
          /** Агент в терминале принял промт, но не смог начать (модели не загрузились) — сессия
           *  жива, а ран стоит: молчать об этом нельзя. Читаем экран терминала агента после
           *  его загрузки; чат-сессии (хендл не терминал) так не проверить — их ведёт Орка. */
          const assertCoordinatorStarted = async (handle: string, runId: string): Promise<void> => {
            if (!handle.startsWith('term_')) return
            await sleep(coordLaunch.bootWaitMs)
            try {
              const screen = await bridge.json<{ result?: { terminal?: { tail?: unknown[] } } }>(
                `orca terminal read --terminal ${shellQuote(handle)} --limit 200 --json`,
                10_000
              )
              const tail = asArray<unknown>(screen.result?.terminal?.tail).map((l) => String(l))
              if (!tail.some((l) => l.includes(EXECUTOR_FAILED))) return
            } catch {
              return // экран не читается — не выдумываем
            }
            throw new BridgeError(
              `агент принял промт, но не смог начать («${EXECUTOR_FAILED}») — не загрузились модели. Открой терминал координатора и отправь ему ещё раз: ${launchPrompt(runId)}`,
              'cli_error'
            )
          }
          const launchVerified = async (): Promise<string> => {
            const selector = runWorktreePath ? `path:${runWorktreePath}` : `name:${input.worktreeName}`
            // Агент, модель и effort — решено выше (`launch`): форма сильнее карточки,
            // effort идёт только вместе с моделью.
            for (let attempt = 0; attempt < 2; attempt++) {
              // Отказ команды (неизвестный агент, нет воркспейса) летит дальше — как и раньше.
              const out = await bridge.run(
                `orca agent launch --agent ${shellQuote(launch.agent)} --worktree ${shellQuote(selector)} --prompt ${shellQuote(launchPrompt(run.runId))}${
                  launch.model ? ` --model ${shellQuote(launch.model)}` : ''
                }${launch.model && launch.effort ? ` --effort ${shellQuote(launch.effort)}` : ''} --focus --json`,
                60_000
              )
              let result: OrcaLaunchResult | undefined
              try {
                result = (JSON.parse(extractJson(out)) as Envelope<OrcaLaunchResult>).result
              } catch {
                // не-JSON ответ — без хендла, доверяем запуску
              }
              // Хендл — из outcome.handle (Orca ≥ 1.4.287); раньше он лежал в terminal.handle.
              const handle = result?.outcome?.handle ?? result?.terminal?.handle ?? result?.terminalId ?? ''
              if (handle === '') return handle
              // Доставку промта подтверждает сама Орка: `prompt.outcome` `journaled` (чат) или
              // `handed-to-terminal` (терминал) — «промт доставлен» по её же руководству.
              // Прежняя проверка сверяла заголовок вкладки со списком имён агентов: antigravity
              // вкладку не переименовывает («Terminal 2») — живую сессию закрыли бы и запускали заново.
              if (result?.prompt?.outcome && PROMPT_DELIVERED.has(result.prompt.outcome)) {
                await assertCoordinatorStarted(handle, run.runId)
                return handle
              }
              await sleep(coordLaunch.bootWaitMs)
              // Без подтверждения из ответа смотрим терминал: Орка привязывает его к агенту
              // (agentIdentity). Не привязан и выглядит голым шеллом — промт упал мимо агента,
              // закрываем и повторяем; всё прочее (в т.ч. старая Орка с именем агента в заголовке) — верим.
              try {
                const listing = await bridge.json<{ result?: { terminals?: Array<{ handle?: string; title?: string; agentIdentity?: string }> } }>('orca terminal list --json')
                const term = (listing.result?.terminals ?? []).find((t) => t.handle === handle)
                if (!term || term.agentIdentity || !BARE_SHELL_TITLE.test((term.title ?? '').trim())) {
                  await assertCoordinatorStarted(handle, run.runId)
                  return handle
                }
                await bridge.run(`orca terminal close --terminal ${handle} || true`)
              } catch {
                return handle
              }
            }
            throw new BridgeError('агент координатора не поднялся через CLI (2 попытки)', 'cli_error')
          }
          const launchedTerminal = await launchVerified()
          const stored = await loadAuto(run.runId)
          if (stored) {
            stored.worktreePath = runWorktreePath
            stored.worktreeName = input.worktreeName
            stored.coordinatorTerminal = launchedTerminal
            await saveAuto(run.runId, stored)
          }
          job.step = 'coordinator'
          await saveJob(job, run.runId)
        } catch (error) {
          const refusal = orcaRefusal(error)
          if (refusal?.code === 'invalid_argument') {
            // Орка отвергла сам запрос запуска (агент, модель, погружение): ручным запуском это не
            // обходится, и ран с задачами остался бы без водителя навсегда — сворачиваем его.
            // Файл брифа этого рана — тоже: в ворктри не должен лежать бриф несуществующего рана.
            if (runWorktreePath) await bridge.run(`rm -f ${shellPath(`${runWorktreePath}/${briefRelPath(run.runId)}`)}`).catch(() => undefined)
            await purgeRun(run.runId).catch(() => undefined)
            throw new BridgeError(`Орка не запустила координатора: ${refusal.message}`, 'cli_error')
          }
          // The run exists and tasks are materialized; a failed launch leaves it to the panel.
          job.error = `координатор не поднялся: ${refusal?.message ?? causeOf(error)}. Ран готов, водитель поднимается вручную: открой ${launch.agent} в ворктри рана и дай ему две команды — (1) orca orchestration run-use --id ${run.runId} --json  (2) прочитай ${briefRelPath(run.runId)} и веди флоу по нему`
          await saveJob(job, run.runId)
        }
        job.step = 'done'
        job.status = 'done'
        await saveJob(job, run.runId)
        await refresh()
      } catch (error) {
        job.status = 'failed'
        job.error = causeOf(error)
        await saveJob(job)
      }
    })()
    return job.id
  }

  // ---- handlers ------------------------------------------------------------------------------------

  orca.panels.handle('runs.list', async () => {
    everUsed = true
    try {
      return { runs: await listRuns(), error: null, epoch: panelEpoch }
    } catch (error) {
      return { runs: [], error: message(error), epoch: panelEpoch }
    }
  })

  orca.panels.handle('workspaces.list', async () => {
    everUsed = true
    const list = await orca.host.call('workspace.list', undefined)
    return {
      workspaces: list.workspaces.map((w) => ({ id: w.id, kind: w.kind, name: w.name, path: w.path, branch: w.branch }))
    }
  })

  orca.panels.handle('projects.list', async () => {
    everUsed = true
    const result = await cli<{ repos?: unknown }>('orca repo list --json')
    const repos = asArray<Record<string, unknown>>(result.repos)
    return {
      projects: repos
        .filter((repo) => field(repo, 'kind') === 'git')
        .map((repo) => ({
          repoId: String(field(repo, 'id') ?? ''),
          name: String(field(repo, 'displayName') ?? ''),
          // Как в detectProject — настоящий адрес: реестр Орки хранит пути и через старый
          // симлинк, а панель сравнивает адреса при смене проекта.
          path: realPath(String(field(repo, 'path') ?? ''))
        }))
        .filter((p) => p.path !== '')
    }
  })

  orca.panels.handle('state.get', async ({ runId }) => {
    everUsed = true
    try {
      const snap = await snapshot(runId ?? null)
      if (runId) void autopilot(runId, snap)
      lastSnapshot = JSON.stringify({ ...snap, at: 0 })
      await orca.storage.set('state.snapshot', snap)
      return snap
    } catch (error) {
      const cached = await orca.storage.get('state.snapshot')
      if (cached && typeof cached === 'object') {
        // Honest staleness: the bridge failed, so say so instead of passing cache off as live.
        return { ...(cached as WfSnapshot), at: Date.now(), error: `мост недоступен (${message(error)}) — показан последний снимок` }
      }
      return { at: Date.now(), run: null, tasks: [], gates: [], workers: [], error: message(error), pilot: null }
    }
  })

  /** Привязывает хелпер-терминал моста к рану. Мутации задач (task-update, gate-resolve,
   *  worker-start) требуют run-bound отправителя: координатор биндит СВОЙ терминал, наш
   *  хелпер по умолчанию не привязан — без этого ручной ретрай из панели падал с
   *  run_required. Идемпотентно и дёшево, зовём перед каждой мутацией из панели. */
  /** Селектор репозитория для CLI — по id, а не по адресу. Адрес проекта в реестре Орки может
   *  отличаться от настоящего (переезд на другой логин: старый дом оставили симлинком), а
   *  реестр сравнивает адреса строково: `--repo path:<настоящий>` → repo_not_found. id от
   *  адреса не зависит. Реестр недоступен или репозитория в нём нет — остаётся путь. */
  async function repoSelector(projectPath: string): Promise<string> {
    try {
      const want = realPath(projectPath)
      const listed = await bridge.json<{ result?: { repos?: Array<{ id?: unknown; path?: unknown }> } }>('orca repo list --json')
      const hit = (listed.result?.repos ?? []).find(
        (r) => typeof r.id === 'string' && r.id !== '' && typeof r.path === 'string' && realPath(r.path) === want
      )
      if (hit && typeof hit.id === 'string') return `id:${hit.id}`
    } catch {
      // без реестра — как раньше, путём
    }
    return `path:${projectPath}`
  }

  /** Только для рана БЕЗ координатора: `run-use` делает помощника координатором и фенсит
   *  прежнего (consumer_fenced) — координатор-чат после этого отрезан от рана даже письмом. */
  async function bindRun(runId: string): Promise<void> {
    await bridge.run(`orca orchestration run-use --id ${shellQuote(runId)} --json`)
  }

  /** Привязан ли к рану координатор — сессия чата или терминал: ему Орка доставит письмо. */
  async function coordinatorOf(runId: string): Promise<string | null> {
    const run = (await listRuns()).find((r) => r.runId === runId)
    return run?.coordinatorSessionId || run?.coordinatorTerminal || null
  }

  /** Письмо координатору рана — единственный канал, которым панель двигает флоу, не трогая ран:
   *  Орка приносит его сообщением в чат/терминал координатора и будит его, а ран остаётся у него.
   *  Возвращает предупреждение Орки, когда доставить сейчас не удалось (координатор недоступен). */
  async function mailCoordinator(runId: string, subject: string, body: string): Promise<string | null> {
    const from = await bridge.senderFlag()
    const out = await bridge.run(
      `orca orchestration send --to ${shellQuote(`run:${runId}`)} --subject ${shellQuote(subject)} --body ${shellQuote(body)} --json${from}`
    )
    try {
      const doc = JSON.parse(extractJson(out)) as { result?: { warnings?: unknown } }
      const warnings = Array.isArray(doc.result?.warnings) ? (doc.result?.warnings as unknown[]).map(String) : []
      return warnings.length > 0 ? tail(warnings.join(' '), 300) : null
    } catch {
      return null
    }
  }

  /** Ждём, пока координатор выполнит решение из письма: гейт больше не pending. */
  async function waitGateResolved(runId: string, gateId: string, timeoutMs: number): Promise<boolean> {
    const until = Date.now() + timeoutMs
    while (Date.now() < until) {
      await sleep(coordGate.pollMs)
      try {
        const rows = await bridge.json<{ result?: { gates?: Array<{ id?: string; status?: string }> } }>(
          `orca orchestration gate-list --run ${shellQuote(runId)} --json`
        )
        const gate = (rows.result?.gates ?? []).find((g) => g.id === gateId)
        if (!gate || gate.status !== 'pending') return true
      } catch {
        // прочитаем ещё раз
      }
    }
    return false
  }

  /** Ещё не начатая задача (не работает, не завершена, не пропущена) — только такую skip и закрывает. */
  const isOpenTask = (t: WfTask): boolean => !t.skipped && !['succeeded', 'failed', 'dispatched'].includes(t.status)

  /** Что закрывает skip в гейте: удерживаемая задача и — при on_skip.goto — всё до целевого шага.
   *  Берём только ещё не начатое: работающее и завершённое не трогаем. */
  function skipTargets(
    snap: WfSnapshot,
    gate: WfGate,
    stepOf: (taskId: string) => string | null
  ): { held: WfTask | null; lead: WfTask[]; resumeAt: string | null } {
    const held = snap.tasks.find((t) => t.id === gate.taskId) ?? null
    if (!held) return { held: null, lead: [], resumeAt: null }
    const open = isOpenTask
    const heldStep = stepOf(held.id)
    const sameStep = (t: WfTask): boolean => heldStep !== null && stepOf(t.id) === heldStep
    const goto = gate.onSkip?.goto ?? null
    if (goto === null) {
      return { held, lead: snap.tasks.filter((t) => t.id !== held.id && sameStep(t) && open(t)), resumeAt: null }
    }
    const gotoOrders = snap.tasks.filter((t) => stepOf(t.id) === goto).map((t) => t.order)
    const gotoOrder = gotoOrders.length > 0 ? Math.min(...gotoOrders.filter((o): o is number => typeof o === 'number')) : NaN
    const from = held.order ?? 0
    if (!Number.isFinite(gotoOrder) || gotoOrder <= from) {
      throw new BridgeError(`on_skip.goto «${goto}»: шаг не найден в ране или не идёт после пропускаемого`, 'cli_error')
    }
    // По порядку флоу: задачи вне шаблона (без order) не пропускаем — они не часть шага
    const inRange = (t: WfTask): boolean => typeof t.order === 'number' && t.order >= from && t.order < gotoOrder && stepOf(t.id) !== null
    return {
      held,
      // дальние первыми: так очередь закрывается от хвоста к держимой задаче
      lead: snap.tasks.filter((t) => t.id !== held.id && (sameStep(t) || inRange(t)) && open(t)).sort((a, b) => (b.order ?? 0) - (a.order ?? 0)),
      resumeAt: goto
    }
  }

  /** Пропуск через гейт: задачи закрываются как completed с пометкой ПРОПУЩЕН (статуса «пропущен»
   *  у движка нет) и запоминаются в skipped.<run> — оттуда панель знает правду.
   *
   *  Порядок диктует движок: gate-resolve заново вычисляет статус удерживаемой задачи и возвращает
   *  её в ready даже из completed — поэтому закрыть её ДО решения гейта нельзя. Последующие задачи
   *  диапазона решение гейта не касается, их закрываем заранее; держимую — той же командой, что и
   *  решение, чтобы окно, в котором координатор может увидеть её готовой, было короче одного
   *  запуска CLI (проверено: ~0,4 с). */
  async function skipGate(runId: string, gateId: string, question?: string | null): Promise<{ ok: true; skipped: string[]; resumeAt: string | null }> {
    const snap = await snapshot(runId)
    const gate = snap.gates.find((g) => g.id === gateId)
    if (!gate) throw new BridgeError(`гейт ${gateId} не найден в ране`, 'cli_error')
    if (gate.status !== 'pending') throw new BridgeError('гейт уже решён', 'cli_error')
    const auto = await loadAuto(runId)
    const stepOf = (taskId: string): string | null => auto?.tasks?.[taskId]?.stepId ?? null
    const { held, lead, resumeAt } = skipTargets(snap, gate, stepOf)
    const skipped: string[] = []
    const remember = async (): Promise<void> => {
      if (skipped.length === 0) return
      const stored = (await storageGet<Record<string, unknown>>(`skipped.${runId}`).catch(() => null)) ?? {}
      const at = Date.now()
      for (const id of skipped) stored[id] = { at, gateId, goto: resumeAt }
      await orca.storage.set(`skipped.${runId}`, stored).catch(() => undefined)
    }
    const finish = async (): Promise<void> => {
      await remember()
      // Координатор узнаёт о skip из ящика: закрытые задачи нельзя запускать, флоу — с resumeAt
      try {
        await bridge.run(
          `orca orchestration send --to ${shellQuote(`run:${runId}`)} --subject ${shellQuote('Гейт решён человеком: skip')} --body ${shellQuote(
            `Человек ответил на гейт «${gate.question}» → skip. Пропущены (задачи закрыты с пометкой ПРОПУЩЕН — НЕ запускать их): ${[held, ...lead]
              .filter((t): t is WfTask => t !== null)
              .map((t) => `«${t.title}»`)
              .join(', ')}. Продолжай флоу${resumeAt ? ` с шага «${resumeAt}»` : ' со следующего шага за пропущенным'}.`
          )} --json`
        )
      } catch {
        // координатор увидит статусы при следующем ходе
      }
      void refresh()
    }
    if (!held) {
      await bridge.run(`orca orchestration gate-resolve --id ${shellQuote(gateId)} --resolution skip --json`)
      await finish()
      return { ok: true as const, skipped, resumeAt }
    }
    // Отказ — до любых мутаций: работающий или завершённый шаг пропустить нельзя, и половина
    // диапазона не должна остаться закрытой из-за того, что мы спохватились посреди.
    if (!isOpenTask(held)) {
      throw new BridgeError(
        held.skipped
          ? `шаг «${held.title}» уже пропущен`
          : `шаг «${held.title}» уже ${held.status === 'dispatched' ? 'выполняется' : 'завершён'} — пропустить нельзя`,
        'cli_error'
      )
    }
    const marker = `ПРОПУЩЕН: решение гейта «${question ?? gate.question}» (skip)`
    // Отправитель — явно в каждой команде: у моста retry дописывает --from только в конец строки
    const from = await bridge.senderFlag()
    for (const t of lead) {
      await bridge.run(
        `orca orchestration task-update --id ${shellQuote(t.id)} --status completed --result ${shellQuote(marker)} --json${from}`
      )
      skipped.push(t.id)
    }
    try {
      await bridge.run(
        `orca orchestration gate-resolve --id ${shellQuote(gateId)} --resolution skip --json${from} && ` +
          `orca orchestration task-update --id ${shellQuote(held.id)} --status completed --result ${shellQuote(marker)} --json${from}`,
        90_000
      )
      skipped.push(held.id)
    } catch (error) {
      // Единственный реальный отказ — координатор стартовал шаг в окне между двумя командами
      await remember()
      void refresh()
      throw new BridgeError(
        `гейт закрыт как skip, но шаг «${held.title}» уже стартован координатором — пропустить его не удалось` +
          (skipped.length > 0 ? `; шаги позади (${skipped.length}) закрыты как пропущенные` : '') +
          `. ${message(error)}`,
        'cli_error'
      )
    }
    await finish()
    return { ok: true as const, skipped, resumeAt }
  }

  orca.panels.handle('gate.resolve', async ({ gateId, resolution, runId, question }) => {
    everUsed = true
    // Без рана некому адресовать письмо — прямое решение, как раньше.
    if (!runId) {
      await bridge.run(`orca orchestration gate-resolve --id ${shellQuote(gateId)} --resolution ${shellQuote(resolution)} --json`)
      void refresh()
      return { ok: true as const, by: 'panel' as const, resolved: null, warning: null, skipped: [], resumeAt: null }
    }
    const snap = await snapshot(runId)
    const gate = snap.gates.find((g) => g.id === gateId)
    if (gate && gate.status !== 'pending') throw new BridgeError('гейт уже решён', 'cli_error')
    const q = typeof question === 'string' && question !== '' ? question : (gate?.question ?? 'гейт')
    // Ран без привязанного координатора: будить некого — решаем сами (помощник и так
    // ничей ран не отберёт). Продолжать флоу после этого некому — панель об этом скажет.
    if (!(await coordinatorOf(runId))) {
      if (resolution === 'skip') {
        const done = await skipGate(runId, gateId, question)
        return { ...done, by: 'panel' as const, resolved: true, warning: null }
      }
      await bindRun(runId)
      await bridge.run(`orca orchestration gate-resolve --id ${shellQuote(gateId)} --resolution ${shellQuote(resolution)} --json`)
      void refresh()
      return { ok: true as const, by: 'panel' as const, resolved: true, warning: null, skipped: [], resumeAt: null }
    }
    // Координатор на месте — флоу ведёт он. Письмо в его чат будит его и приносит готовые
    // команды; ран у него и остаётся. Прежний порядок — run-use от помощника, закрытие гейта,
    // письмо — отбирал ран у координатора (consumer_fenced): письмо уходило помощнику, а
    // координатор, даже разбуженный человеком, получал run_required на каждую мутацию.
    const mail = async (subject: string, body: string): Promise<string | null> => mailCoordinator(runId, subject, body)
    let skipped: string[] = []
    let resumeAt: string | null = null
    let warning: string | null = null
    if (resolution === 'skip') {
      if (!gate) throw new BridgeError(`гейт ${gateId} не найден в ране`, 'cli_error')
      const auto = await loadAuto(runId)
      const stepOf = (taskId: string): string | null => auto?.tasks?.[taskId]?.stepId ?? null
      const { held, lead, resumeAt: resume } = skipTargets(snap, gate, stepOf)
      // Работающий или завершённый шаг пропустить нельзя — отказ до того, как координатор начал.
      if (held && !isOpenTask(held)) {
        throw new BridgeError(
          held.skipped
            ? `шаг «${held.title}» уже пропущен`
            : `шаг «${held.title}» уже ${held.status === 'dispatched' ? 'выполняется' : 'завершён'} — пропустить нельзя`,
          'cli_error'
        )
      }
      const marker = `ПРОПУЩЕН: решение гейта «${q}» (skip)`
      const close = (id: string): string => `orca orchestration task-update --id ${id} --status completed --result '${marker}' --json`
      const commands = [
        ...lead.map((t) => close(t.id)),
        held
          ? `orca orchestration gate-resolve --id ${gateId} --resolution skip --json && ${close(held.id)}`
          : `orca orchestration gate-resolve --id ${gateId} --resolution skip --json`
      ]
      const closed = [held, ...lead].filter((t): t is WfTask => t !== null)
      warning = await mail('Гейт решён человеком: skip', [
        `Человек ответил на гейт «${q}» из панели → skip. Выполни команды по порядку, ничего не запуская:`,
        ...commands.map((c, i) => `${i + 1}) ${c}`),
        `Закрытые задачи (${closed.map((t) => `«${t.title}»`).join(', ')}) НЕ запускай и не создавай взамен. ` +
          `Продолжай флоу${resume ? ` с шага «${resume}»` : ' со следующего шага за пропущенным'}.`
      ].join('\n'))
      skipped = [...lead.map((t) => t.id), ...(held ? [held.id] : [])] // держимая — последней, как в прямом пути
      resumeAt = resume
    } else {
      const heldTask = snap.tasks.find((t) => t.id === gate?.taskId) ?? null
      warning = await mail(
        `Гейт решён человеком: ${resolution}`,
        `Человек ответил на гейт «${q}» из панели → ${resolution}. ` +
          `Закрой гейт командой: orca orchestration gate-resolve --id ${gateId} --resolution ${resolution} --json — ` +
          `и продолжай флоу по его исходу${heldTask ? ` (удерживаемый шаг «${heldTask.title}»)` : ''}.`
      )
    }
    // Координатор делает это за секунды; дождаться — значит показать человеку реальный итог.
    const resolved = await waitGateResolved(runId, gateId, coordGate.waitMs)
    if (resolved && skipped.length > 0) {
      const stored = (await storageGet<Record<string, unknown>>(`skipped.${runId}`).catch(() => null)) ?? {}
      const at = Date.now()
      for (const id of skipped) stored[id] = { at, gateId, goto: resumeAt }
      await orca.storage.set(`skipped.${runId}`, stored).catch(() => undefined)
    }
    void refresh()
    return { ok: true as const, by: 'coordinator' as const, resolved, warning, skipped: resolved ? skipped : [], resumeAt }
  })

  orca.panels.handle('task.start', async ({ taskId, agent, model, effort, worktree, runId }) => {
    everUsed = true
    if (runId) await bindRun(runId)
    const flags = launchFlags({ agent, model, effort })
    const result = await cli<{ dispatchId: string; state: string }>(
      `orca orchestration worker-start --task ${shellQuote(taskId)} --worktree ${shellQuote(worktree)}${flags ? ` ${flags}` : ''} --json`,
      90_000
    )
    void refresh()
    return { dispatchId: result.dispatchId, state: result.state }
  })

  type WfProject = { repoId: string; name: string; path: string }
  let projectCache: { at: number; project: WfProject | null; isWorkflow: boolean } | null = null
  orca.panels.handle('project.current', async () => {
    everUsed = true
    if (projectCache && Date.now() - projectCache.at < 60_000) {
      return { project: projectCache.project, isWorkflow: projectCache.isWorkflow }
    }
    const detected = await detectProject().catch(() => null)
    const runs = await listRuns().catch(() => [] as WfRun[])
    let project = detected
    let isWorkflow = false
    if (detected) {
      isWorkflow = runs.some((r) => r.projectPath === detected.path) || (await workflowDirsExist(detected.path))
    }
    if (!isWorkflow) {
      // Focus sits in a workspace that is not a workflow project (the home folder, a scratch
      // pad): keep the panel on the project of the most recent run instead of blanking it.
      const last = runs.find((r) => r.projectPath)?.projectPath
      if (last) {
        project = { repoId: detected?.repoId ?? '', name: last.split('/').filter(Boolean).pop() ?? last, path: last }
        isWorkflow = true
      }
    }
    // «Проект не найден» не кэшируем: открыл терминал (или фокус вернулся в проект) — проект
    // должен появиться уже со следующим запросом, а не через минуту.
    projectCache = project ? { at: Date.now(), project, isWorkflow } : null
    bridge.pin(project?.path ?? null)
    return { project, isWorkflow }
  })

  async function workflowDirsExist(projectPath: string): Promise<boolean> {
    try {
      const out = await bridge.run(
        `if [ -d ${shellPath(`${projectPath}/.orca/workflows`)} ] || [ -d ${shellPath(`${projectPath}/.orca/workers`)} ] || [ -d ${shellPath(`${projectPath}/.orca/specialists`)} ]; then echo __WF_PROJ__; fi; true`
      )
      return out.includes('__WF_PROJ__')
    } catch {
      return false
    }
  }

  async function detectProject(): Promise<WfProject | null> {
    // The bridge terminal lives in the focused workspace, and `orca terminal list` (run through
    // the bridge) carries each terminal's worktreeId "repoId::repoPath" — that names the project
    // without workspace.readContext, which can hang forever in some window states. readContext,
    // when it answers fast, still wins: it names the focused workspace's own first terminal.
    const [context, combined] = await Promise.all([
      Promise.race([
        orca.host.call('workspace.readContext', undefined).catch(() => null),
        sleep(3_000).then(() => null)
      ]),
      bridge.run(`echo __WFC__; orca terminal list --json; echo __WFR__; orca repo list --json; echo __WFE__`)
    ])
    const lines = combined.split('\n')
    const between = (from: string, to: string): string => {
      const start = lines.indexOf(from)
      const end = lines.indexOf(to, start + 1)
      return start >= 0 && end > start ? lines.slice(start + 1, end).join('\n') : ''
    }
    const terminalJson = between('__WFC__', '__WFR__')
    const repoJson = between('__WFR__', '__WFE__')
    const byTerminal = projectOfTerminal(terminalJson, repoJson, context?.terminals?.[0]?.id ?? '')
    // Терминала нет (воркспейс, где ещё не открыли ни один) или он не опознан — проект называет
    // сам воркспейс в фокусе.
    return byTerminal ?? (await projectOfFocusedWorkspace(context?.workspaceId))
  }

  function projectOfTerminal(terminalJson: string, repoJson: string, wanted: string): WfProject | null {
    if (!terminalJson) return null
    try {
      const listing = JSON.parse(extractJson(terminalJson)) as { result?: { terminals?: Array<{ handle?: string; worktreeId?: string }> } }
      const terminals = listing.result?.terminals ?? []
      const entry = terminals.find((t) => t.handle === wanted)
      const repoId = (entry?.worktreeId ?? '').split('::')[0]
      if (!repoId) return null
      const repos = JSON.parse(extractJson(repoJson)) as { result?: { repos?: Array<{ id?: string; displayName?: string; path?: string }> } }
      const repo = (repos.result?.repos ?? []).find((r) => r.id === repoId)
      if (!repo) return null
      // Адрес из реестра может идти через симлинк (переезд на другой логин): приводим к
      // настоящему — по нему Орка находит воркспейс, а панель сравнивает адреса ранов.
      return { repoId, name: repo.displayName ?? '', path: realPath(repo.path ?? '') }
    } catch {
      return null
    }
  }

  /** Проект воркспейса в фокусе — по его id, без терминалов. Так находится проект воркспейса,
   *  где ещё не открыли ни один терминал (открыл проект и сразу панель): раньше он оставался
   *  «не определён», и «↳ в проект» падал, не зная куда копировать. */
  async function projectOfFocusedWorkspace(workspaceId: string | undefined): Promise<WfProject | null> {
    if (!workspaceId) return null
    // project.list появился в Orca 1.4.259, а манифест обещает 1.4.248: на старой Орке запасового
    // определения нет — проект, как прежде, называет только терминал, иначе панель предложит
    // выбрать его вручную.
    if (!orca.host.has('project.list')) return null
    const timed = <T>(call: Promise<T>): Promise<T | null> =>
      Promise.race([call.catch(() => null), sleep(3_000).then(() => null)])
    const list = await timed(orca.host.call('workspace.list', undefined))
    const row = list?.workspaces.find((w) => w.id === workspaceId)
    if (!row || (!row.projectId && !row.project)) return null
    const projects = await timed(orca.host.call('project.list', undefined))
    const project =
      projects?.projects.find((p) => p.id === row.projectId) ??
      (row.project ? projects?.projects.find((p) => p.name === row.project) : undefined)
    if (!project || project.path === '') return null
    return { repoId: project.id, name: project.name, path: realPath(project.path) }
  }

  orca.panels.handle('template.list', async ({ source, projectPath }) => {
    if (source === 'project' && projectPath) bridge.pin(projectPath)
    return { templates: await listTemplates(source, projectPath ?? null) }
  })

  /** Сессии-доноры контекста для формы «Поднять Run»: прошлые раны плагина и живые
   *  агент-сессии в ворктри проекта. Выбор превращается в строку контекста. */
  orca.panels.handle('context.sessions', async ({ projectPath }) => {
    everUsed = true
    const out: Array<{ kind: 'run' | 'session'; label: string; value: string }> = []
    const runs = await listRuns().catch(() => [])
    // Воркер-сессии ранов (cwd = ворктри рана) не показываем: их артефакты
    // уже покрывает донор-ран того же ворктри, в списке они только шумят.
    const runWorktrees = new Set(runs.map((r) => (r.worktreePath ?? '').split('/').pop() ?? ''))
    try {
      for (const r of runs) {
        if (projectPath && r.projectPath && r.projectPath !== projectPath) continue
        const wtName = (r.worktreePath ?? '').split('/').pop() ?? ''
        if (wtName === '') continue
        out.push({
          kind: 'run',
          label: `ран: ${(r.objective || '(без заголовка)').slice(0, 44)} · ${wtName}`,
          value: `ран ${r.runId}, ворктри ${wtName}: артефакты .orca/ (план, отчёты шагов, бриф координатора) и openspec/changes/* в этом ворктри`
        })
      }
    } catch {
      // ранов нет — не страшно
    }
    // Агент-сессии из поискового индекса Орки (вкладка «Агенты»): заголовок, папка,
    // ветка. Широкие запросы + дедуп по сессии, свежие сверху.
    try {
      type Hit = { agent?: string; sessionId?: string; title?: string; cwd?: string; branch?: string | null; updatedAt?: string }
      const bySid = new Map<string, Hit>()
      for (const q of ['это', 'не', 'код', 'the', 'and']) {
        try {
          const raw = await bridge.run(`orca search ${shellQuote(q)} --sort newest --limit 100 --json`, 20_000)
          const doc = parseJsonSafe<{ result?: { hits?: Hit[] } }>(raw)
          for (const h of doc?.result?.hits ?? []) {
            if (!h.sessionId || !h.cwd || h.cwd.endsWith('/projects/chat')) continue
            if (!bySid.has(h.sessionId)) bySid.set(h.sessionId, h)
          }
        } catch {
          // один зонд не прошёл — второй может
        }
      }
      const recent = [...bySid.values()]
        // воркер-сессии живых ранов закрывают их доноры-раны; сессии из удалённых
        // ворктри бесполезны — папки нет, артефакты нечитаемы
        .filter((h) => Boolean(h.cwd) && existsSync(h.cwd as string))
        .filter((h) => !runWorktrees.has(h.cwd?.split('/').pop() ?? '\u0000'))
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
        .slice(0, 50)
      for (const h of recent) {
        const dir = h.cwd.split('/').pop() ?? h.cwd
        out.push({
          kind: 'session',
          label: `${h.agent ?? 'агент'}: ${(h.title ?? 'без заголовка').slice(0, 40)} · ${dir}`,
          value: `сессия ${h.agent ?? 'агента'} «${h.title ?? 'без заголовка'}» — рабочая папка ${h.cwd}${h.branch ? `, ветка ${h.branch}` : ''}: прочитай артефакты .orca/* и итоговые файлы в ней; детали — индекс сессий Орки (orca search), id ${h.sessionId}`
        })
      }
    } catch {
      // индекс недоступен — раны и терминалы остаются
    }
    try {
      const listing = await bridge.json<{ result?: { terminals?: Array<{ handle?: string; title?: string; worktreeId?: string; agentIdentity?: string }> } }>('orca terminal list --json')
      const seen = new Set<string>()
      for (const t of listing.result?.terminals ?? []) {
        const wt = t.worktreeId ?? ''
        if (wt === '' || wt.endsWith('/projects/chat')) continue
        // Сессия агента — та, что Орка привязала к агенту (agentIdentity: id агента); без поля
        // (старая Орка) — заголовок. Списка имён в заголовке мало: antigravity в него не входил.
        if (!t.agentIdentity && !/claude|codex|agent|zcode|opencode|glm|antigravity/i.test(t.title ?? '')) continue
        const wtName = wt.split('/').pop() ?? ''
        if (wtName === '' || seen.has(wtName)) continue
        // собственный терминал-помощник моста — не сессия-донор
        if ((t.handle ?? '') === bridge.bridgeHandle) continue
        seen.add(wtName)
        out.push({
          kind: 'session',
          label: `сессия: ${(t.title ?? 'агент').slice(0, 30)} · ${wtName}`,
          value: `живая сессия «${t.title ?? 'агент'}» работает в ворктри ${wtName} — прочитай её артефакты .orca/* и итоговые файлы в этом ворктри`
        })
      }
    } catch {
      // списка терминалов нет — только раны
    }
    return { sessions: out }
  })

  orca.panels.handle('template.instantiate', async (input) => ({
    jobId: await runInstantiate(input)
  }))

  orca.panels.handle('template.copy', async ({ from, to, templateId, fromProjectPath, toProjectPath }) => {
    everUsed = true
    const templates = await listTemplates(from, fromProjectPath ?? null)
    const template = templates.find((t) => t.id === templateId)
    if (!template) throw new BridgeError(`шаблон "${templateId}" не найден`, 'cli_error')
    const fromDir = template.sourcePath as string
    // Встроенную библиотеку только читают: копировать «в библиотеку» и удалять из неё можно,
    // лишь когда в настройке задан свой каталог.
    const ownLibrary = to === 'library' ? await writableLibrary() : null
    const toDir = ownLibrary ?? (await workflowsDir(to, toProjectPath ?? null))
    // Библиотечный шаблон должен быть самодостаточным: карточки воркеров флоу
    // (по всем шагам и подшагам) копируются в <lib>/workers, если их там ещё нет.
    let copiedCards = 0
    if (to === 'library' && fromProjectPath) {
      const slugs = new Set<string>()
      for (const step of template.steps) {
        if (step.specialist) slugs.add(step.specialist)
        for (const sub of step.sub ?? []) if (sub.specialist) slugs.add(sub.specialist)
      }
      if (slugs.size > 0) {
        const projRoot = fromProjectPath.replace(/\/+$/, '')
        const libWorkers = (ownLibrary as string).replace(/\/workflows$/, '/workers')
        try {
          // Те самые карточки, что пошли бы в ран: у шаблона с папкой — из его папки; путь
          // внутри каталога сохраняется, чтобы в библиотеке шаблон нашёл их там же.
          // Раньше читалось несуществующее поле шага `worker` (в модели — `specialist`), и
          // карточки не копировались вовсе.
          const { cards, every } = await templateCards(template, projRoot)
          const sources: WfSpecialist[] = []
          for (const step of template.steps) {
            const cardsOfStep = bindWorkerFolder(step.id, cards, every)
            for (const unit of [step, ...(step.sub ?? [])] as Array<{ specialist?: string | null }>) {
              const card = unit.specialist ? cardsOfStep.find((c) => c.slug === unit.specialist && c.origin === 'project' && !c.error) : undefined
              if (card && !sources.some((known) => known.file === card.file)) sources.push(card)
            }
          }
          if (sources.length > 0) {
            await bridge.run(`mkdir -p ${shellPath(libWorkers)}`)
            for (const card of sources) {
              const target = `${libWorkers}/${card.file}`
              await bridge.run(
                `mkdir -p ${shellPath(target.slice(0, target.lastIndexOf('/')))} && { [ -e ${shellPath(target)} ] || cp ${shellQuote(`${projRoot}/.orca/workers/${card.file}`)} ${shellPath(target)}; } && true`
              )
              copiedCards += 1
            }
          }
        } catch {
          // карточки не скопировались — шаблон останется, но поднимется только в исходном проекте
        }
      }
    }
    await bridge.run(
      `mkdir -p ${shellPath(toDir)} && cp ${shellQuote(`${fromDir}/${template.file}`)} ${shellPath(
        toDir
      )}/ && { [ -d ${shellQuote(`${fromDir}/specs`)} ] && cp -R ${shellQuote(`${fromDir}/specs`)} ${shellPath(
        toDir
      )}/; true; }`
    )
    return { ok: true as const }
  })

  /** Удаление шаблона из библиотеки (файл флоу; карточки не трогаем — общие).
   *  Проектные шаблоны удаляются руками/редактором — тут только library. */
  orca.panels.handle('template.delete', async ({ file }) => {
    everUsed = true
    const libDir = await writableLibrary()
    const name = String(file ?? '').split('/').pop() ?? ''
    if (!/^[-a-zA-Z0-9_.]+\.workflow\.yaml$/.test(name)) throw new BridgeError('это не файл шаблона библиотеки', 'cli_error')
    await bridge.run(`rm ${shellQuote(`${libDir}/${name}`)}`)
    return { ok: true as const }
  })

  orca.panels.handle('template.edit', async ({ projectPath, templateId }) => {
    everUsed = true
    const templates = await listTemplates('project', projectPath)
    const template = templates.find((t) => t.id === templateId)
    if (!template) throw new BridgeError(`шаблон "${templateId}" не найден`, 'cli_error')
    const filePath = `${template.sourcePath}/${template.file}`
    const list = await orca.host.call('workspace.list', undefined)
    // The project's main checkout is the workspace that owns the workflows directory.
    const home = list.workspaces.find((w) => w.path === projectPath)
    if (!home) {
      throw new BridgeError(
        `у проекта "${projectPath}" нет открытого воркспейса с корнем репозитория — открой файл вручную: ${filePath}`,
        'no_terminal'
      )
    }
    // editor.open takes a path relative to the workspace root.
    // Проба: открыть таб в АКТИВНОМ окне — workspaceId фокусного воркспейса + абсолютный путь.
    // Если рантайм вешает таб на окно воркспейса из параметра, редактор откроется там, где
    // человек нажал карандаш; иначе фолбэк — окно воркспейса файла (со всплытием вперёд).
    let activeId: string | null = null
    try {
      const context = await orca.host.call<{ branch: string; displayName: string } | null>('workspace.readContext', undefined)
      if (context) {
        const list = await orca.host.call<{ workspaces: Array<{ id: string; name: string; branch: string | null }> }>('workspace.list', undefined)
        activeId = (list.workspaces.find((w) => w.name === context.displayName)
          ?? (context.branch ? list.workspaces.find((w) => w.branch === context.branch) : undefined))?.id ?? null
      }
    } catch {
      activeId = null
    }
    if (activeId && activeId !== home.id) {
      const direct = await orca.host.call('editor.open', { workspaceId: activeId, path: filePath }).catch(() => null)
      if (direct) return { opened: true as const }
    }
    await orca.host.call('workspace.open', { workspaceId: home.id }).catch(() => undefined)
    await orca.host.call('editor.open', { workspaceId: home.id, path: filePath.slice(projectPath.length + 1) })
    return { opened: true as const }
  })

  /** Файлы плана для подтверждения: новейший openspec-change в ворктри рана. Человек
   *  апрувит гейт — должен видеть, ЧТО апрувит, по ссылкам на файлы, а не по памяти. */
  orca.panels.handle('plan.files', async ({ runId }) => {
    everUsed = true
    const run = (await listRuns()).find((r) => r.runId === runId)
    const wt = run?.worktreePath ?? null
    if (!wt) return { change: null, worktreePath: null, files: [] }
    const out = await bridge.run(
      `cd ${shellPath(`${wt}/openspec/changes`)} 2>/dev/null && c=$(ls -t | grep -v '^archive$' | head -1) && ` +
        `echo "__CHG__$c" && cd "$c" && find . -type f -name '*.md' | sed 's|^\\./||' | sort; true`
    )
    let change: string | null = null
    const files: string[] = []
    for (const line of out.split('\n')) {
      if (line.startsWith('__CHG__')) change = line.slice('__CHG__'.length).trim()
      else if (line.trim() !== '' && change) files.push(line.trim())
    }
    return { change, worktreePath: wt, files }
  })

  orca.panels.handle('file.open', async ({ worktreePath, rel }) => {
    everUsed = true
    const list = await orca.host.call<{ workspaces: Array<{ id: string; path: string }> }>('workspace.list', undefined)
    const ws = list.workspaces.find((w) => w.path === worktreePath)
    if (!ws) {
      throw new BridgeError(`воркспейс рана не открыт в Orca — файл: ${worktreePath}/${rel}`, 'no_terminal')
    }
    await orca.host.call('workspace.open', { workspaceId: ws.id }).catch(() => undefined)
    await orca.host.call('editor.open', { workspaceId: ws.id, path: rel })
    return { opened: true as const }
  })

  orca.panels.handle('job.get', async ({ jobId }) => {
    const stored = await orca.storage.get('jobs')
    const jobs = (typeof stored === 'object' && stored !== null ? stored : {}) as Record<string, WfJob>
    return { job: jobs[jobId] ?? null }
  })

  /** Настройки для вкладки «Настройки»: `libraryDir` — что вписано (пусто = встроенная
   *  библиотека плагина), `libraryResolved` — что реально читается. */
  async function settingsShape() {
    const agent = await orca.settings.get('defaultAgent')
    const lib = await resolveLibrary()
    return {
      libraryDir: lib.configured,
      refreshMs: clampRefresh(await orca.settings.get('refreshMs')),
      defaultAgent: typeof agent === 'string' && agent.trim() !== '' ? agent.trim() : 'claude',
      libraryResolved: lib.dir,
      libraryBundled: lib.bundled,
      /** Вписанный каталог, которого нет на диске — из-за него работает встроенная. */
      libraryMissing: lib.bundled && lib.configured !== '' ? expandHome(lib.configured) : null
    }
  }

  orca.panels.handle('settings.get', async () => settingsShape())

  orca.panels.handle('settings.save', async (input) => {
    const libraryDir = input.libraryDir.trim()
    const defaultAgent = input.defaultAgent.trim() !== '' ? input.defaultAgent.trim() : 'claude'
    const refreshMs = clampRefresh(input.refreshMs)
    await orca.settings.set('libraryDir', libraryDir)
    await orca.settings.set('refreshMs', refreshMs)
    await orca.settings.set('defaultAgent', defaultAgent)
    // Новый каталог создаём сразу: «сохранить» с путём, которого ещё нет, не должно
    // молча оставлять встроенную библиотеку. Не вышло — Настройки покажут, что каталога нет.
    if (libraryDir !== '') {
      try {
        librarySeams.ensure(expandHome(libraryDir))
      } catch {
        // каталог не создан — settings.get ответит libraryMissing
      }
    }
    return settingsShape()
  })

  orca.panels.handle('templates.updated', async ({ projectPath, yaml }) => {
    everUsed = true
    // Local parse, no bridge: the editor already holds the document, the panel swaps it in.
    const sourcePath = `${projectPath.replace(/\/+$/, '')}/.orca/workflows`
    let template: WfTemplate
    try {
      const parsed = parseTemplate('editor', parseYaml(yaml))
      template = {
        id: parsed.id,
        title: parsed.title,
        source: 'project',
        sourcePath,
        file: `${parsed.id}.workflow.yaml`,
        steps: parsed.steps,
        error: null,
        workers: parsed.workers,
        missingWorkers: []
      }
    } catch (error) {
      template = {
        id: 'editor',
        title: 'Черновик редактора',
        source: 'project',
        sourcePath,
        file: 'editor.workflow.yaml',
        steps: [],
        error: message(error),
        workers: null,
        missingWorkers: []
      }
    }
    orca.panels.post('templates.changed', { projectPath, template })
    return { template }
  })

  orca.panels.handle('run.meta.set', async ({ runId, projectPath }) => {
    everUsed = true
    await orca.storage.set(`runmeta.${runId}`, { projectPath, at: Date.now() })
    void refresh()
    return { ok: true as const }
  })

  /** The editor knows the template's worker slugs, not its project (focus lies): pick the
   *  project whose cards actually cover those slugs — focused project first, then the
   *  last-run project, then every repo with .orca/workers. */
  orca.panels.handle('workers.listSmart', async ({ slugs, workers: folder }) => {
    everUsed = true
    const wanted: string[] = Array.isArray(slugs) ? slugs.map(String).filter((x) => x !== '') : []
    const candidates: string[] = []
    let detectedPath: string | null = null
    try {
      const meta = await orca.storage.get('runmeta.' + String(await orca.storage.get('html.runId') ?? ''))
      if (meta && typeof meta === 'object') {
        const mp = (meta as { projectPath?: unknown }).projectPath
        if (typeof mp === 'string' && mp !== '') detectedPath = mp
      }
    } catch {
      detectedPath = null
    }
    if (detectedPath) candidates.push(detectedPath)
    try {
      const repos = await bridge.json<{ result?: { repos?: Array<{ path?: string }> } }>('orca repo list --json')
      for (const r of repos.result?.repos ?? []) if (r.path && !candidates.includes(r.path)) candidates.push(r.path)
    } catch {
      // репозитории недоступны — обойдёмся фокусным
    }
    let best: { path: string; workers: WfSpecialist[]; score: number; shadowed: ShadowedCard[]; every: WfSpecialist[] } | null = null
    for (const path of candidates) {
      let workers: WfSpecialist[]
      const shadowed: ShadowedCard[] = []
      const every: WfSpecialist[] = []
      try {
        workers = await loadSpecialists(path, true, shadowed, every)
      } catch {
        continue
      }
      if (workers.length === 0) continue
      // У шаблона с папкой (`workers`) редактору нужны карточки из неё: одноимённая карточка
      // папки заменяет общую и уже не «затемнена» — для этого флоу она действует.
      workers = bindWorkerFolder(folder, workers, every)
      const bound = new Set(every.filter((card) => folder && card.file === `${folder}/${card.slug}.yaml`).map((card) => card.file))
      const stillShadowed = shadowed.filter((card) => !bound.has(card.file))
      const score = wanted.length === 0 ? 0 : wanted.filter((slug) => workers.some((w) => w.slug === slug)).length
      if (!best || score > best.score) best = { path, workers, score, shadowed: stillShadowed, every }
      if (best.score === wanted.length) break
    }
    if (!best) return { workers: [], projectPath: null, shadowed: [], all: [] }
    // `all` — все карточки проекта, включая затемнённые: редактор сам ищет карточку шага в его папке.
    return { workers: best.workers, projectPath: best.path, shadowed: best.shadowed, all: best.every }
  })

  orca.panels.handle('workers.list', async ({ projectPath }) => {
    everUsed = true
    return { workers: await loadSpecialists(projectPath, true) }
  })

  orca.panels.handle('workers.save', async ({ projectPath, slug, agent, model, effort, swarm, spec, fallback, file }) => {
    if (projectPath) bridge.pin(projectPath)
    everUsed = true
    // Существующую карточку пишем в её файл (он может лежать во вложенной папке), и её имя
    // не перекрашиваем; нового воркера заводим в корне с нормализованным слагом.
    const existing = typeof file === 'string' && file.trim() !== ''
    // Слаг нового воркера: нижний регистр, всё вне букв, цифр и дефиса — в дефис, без дефисов
    // по краям. Прежняя нормализация удаляла заглавные («New Guy» → `-ew--uy`).
    const name = existing
      ? slug.trim()
      : slug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
    if (name === '') throw new BridgeError('slug воркера не может быть пустым', 'cli_error')
    const dir = `${projectPath.replace(/\/+$/, '')}/.orca/workers`
    const target = cardFileIn(dir, name, file)
    const yaml = [
      `agent: ${agent.trim() || 'claude'}`,
      model && model.trim() !== '' ? `model: ${model.trim()}` : null,
      effort && effort.trim() !== '' ? `effort: ${effort.trim()}` : null,
      swarm && swarm.enable === true
        ? ['swarm:', '  enable: true', typeof swarm.limit === 'number' && swarm.limit > 0 ? `  limit: ${Math.floor(swarm.limit)}` : null].filter((x): x is string => x !== null).join('\n')
        : null,
      // Цепочка фейловера: карточку, переписанную из панели, не оголяем (менеджер воркеров её не знает).
      Array.isArray(fallback) && fallback.length > 0 ? `fallback: [${fallback.map((x) => String(x).trim()).filter(Boolean).join(', ')}]` : null,
      spec.trim() !== '' ? `prompt: |\n${spec.replace(/\n$/, '').split('\n').map((l) => '  ' + l).join('\n')}` : null
    ].filter((x): x is string => x !== null).join('\n') + '\n'
    await bridge.run(
      `mkdir -p ${shellPath(target.slice(0, target.lastIndexOf('/')))} && echo ${shellQuote(toBase64(yaml))} | base64 -d > ${shellPath(target)}`
    )
    return { ok: true as const, file: target.slice(dir.length + 1) }
  })

  orca.panels.handle('workers.delete', async ({ projectPath, slug, file }) => {
    if (projectPath) bridge.pin(projectPath)
    everUsed = true
    const cardDir = `${projectPath.replace(/\/+$/, '')}/.orca/workers`
    const target = cardFileIn(cardDir, slug.trim(), file)
    const relCard = target.slice(cardDir.length + 1)
    // Refuse while any project template still references the worker — именно эту карточку:
    // у шаблона с папкой (явной или названной его id) действует карточка из его папки, а одноимённая общая
    // (или карточка другой папки) для него без эффекта — её удалять можно.
    const wfDir = `${projectPath.replace(/\/+$/, '')}/.orca/workflows`
    const every: WfSpecialist[] = []
    const common = await loadSpecialists(projectPath, true, [], every).catch(() => [] as WfSpecialist[])
    let listing = ''
    try {
      listing = await bridge.run(`ls -1 ${shellPath(wfDir)} 2>/dev/null || true`)
    } catch {
      listing = ''
    }
    for (const file of listing.split('\n').map((l) => l.trim()).filter(Boolean)) {
      let raw = ''
      try {
        raw = fromBase64(await bridge.run(`base64 < ${shellPath(`${wfDir}/${file}`)}`))
      } catch {
        continue
      }
      try {
        const template = parseTemplate(file.replace(/\.yaml$/, ''), parseYaml(raw))
        const templateCardsHere = bindWorkerFolder(workerFolderOf(template), common, every)
        let uses = false
        for (const step of template.steps) {
          const cards = stepCards(step, templateCardsHere, every)
          for (const unit of [step, ...(step.sub ?? [])] as Array<{ specialist?: string | null }>) {
            if (unit.specialist === slug && cards.some((card) => card.slug === slug && card.file === relCard)) uses = true
          }
        }
        if (uses) throw new BridgeError(`специалиста «${slug}» используется шаблоном ${file} — сначала убери его из шаблона`, 'cli_error')
      } catch (error) {
        if (error instanceof BridgeError) throw error
      }
    }
    const rmRoot = projectPath.replace(/\/+$/, '')
    await bridge.run(`rm -f ${shellPath(target)} ${shellPath(`${rmRoot}/.orca/specialists/${slug}.yaml`)}`)
    return { ok: true as const }
  })

  orca.panels.handle('pilot.resume', async ({ runId }) => {
    everUsed = true
    const state = await loadAuto(runId)
    if (!state) throw new BridgeError(`ран ${runId} не ведётся автопилотом`, 'cli_error')
    state.stopped = null
    await saveAuto(runId, state)
    void refresh()
    return { ok: true as const }
  })

  /** Пересобирает бриф рана (`.orca/coordinator-brief.<runId>.md`, свой у каждого рана) из ТЕКУЩИХ
   *  шаблона и карточек —
   *  чтобы живой координатор можно было осведомить об изменениях конфигурации (рой,
   *  правки промтов, новые воркеры). Сессию координатора трогает человек сам. */
  orca.panels.handle('run.brief.refresh', async ({ runId }) => {
    everUsed = true
    const auto = await loadAuto(runId)
    if (!auto) throw new BridgeError(`ран ${runId} без AutoState — бриф не собрать`, 'cli_error')
    const meta = await storageGet<{ projectPath?: unknown; templateId?: unknown; objective?: unknown }>(`runmeta.${runId}`)
    const templateId = typeof meta?.templateId === 'string' && meta.templateId !== '' ? meta.templateId : null
    if (!templateId) throw new BridgeError(`у рана ${runId} не записан templateId — бриф не собрать`, 'cli_error')
    const projectPath = auto.repoPath ?? (typeof meta?.projectPath === 'string' ? meta.projectPath : null)
    // Шаблон: сначала проект, затем библиотека
    let template: WfTemplate | null = null
    if (projectPath) {
      try { template = await loadTemplate('project', projectPath, templateId) } catch { template = null }
    }
    if (!template) {
      try { template = await loadTemplate('library', null, templateId) } catch { template = null }
    }
    if (!template) throw new BridgeError(`шаблон "${templateId}" не найден ни в проекте, ни в библиотеке`, 'cli_error')
    const { cards: specialists, every } = await templateCards(template, projectPath)
    const resolved = resolveSteps(template, specialists, {}, every)
    const objective = typeof meta?.objective === 'string' ? meta.objective : ''
    const coordinator = coordinatorCardChecked(template.id, specialists)
    // Агент и модель из формы подъёма — те же, что при подъёме: шагам того же агента без своей
    // модели форма даёт запасную модель (unitLaunch), и пересобранный бриф говорит об этом тоже.
    const launched = auto.coordinator?.source === 'form' ? auto.coordinator : null
    const formAgent = launched?.agent ?? ''
    const formModel = launched?.model ?? ''
    const brief = coordinatorBrief(
      runId,
      { ...template, steps: resolved },
      objective,
      auto.worktreeName,
      projectPath,
      typeof meta?.context === 'string' ? meta.context : null,
      coordinatorSpec(coordinator),
      formAgent,
      formModel
    )
    let wt: string | null = auto.worktreePath ?? null
    if (!wt && projectPath && auto.worktreeName) {
      wt = `${homedir()}/orca/workspaces/${projectPath.split('/').filter(Boolean).pop()}/${auto.worktreeName}`
    }
    if (!wt) throw new BridgeError('ворктри рана неизвестен — некуда писать бриф', 'cli_error')
    const briefRel = briefRelPath(runId)
    const briefPath = `${wt}/${briefRel}`
    // Ран, поднятый до раздельных брифов (в auto нет briefRel), знает старый общий путь: обновляем
    // и его, иначе координатор, потерявший контекст, перечитает устаревший бриф.
    const legacyBrief = typeof auto.briefRel === 'string' ? null : `${wt}/.orca/coordinator-brief.md`
    await bridge.run(
      `mkdir -p ${shellPath(`${wt}/.orca`)} && echo ${shellQuote(toBase64(brief))} | base64 -d > ${shellPath(briefPath)}` +
        (legacyBrief ? ` && cp ${shellPath(briefPath)} ${shellPath(legacyBrief)}` : '')
    )
    void refresh()
    return { ok: true as const, briefPath, briefRel }
  })

  orca.panels.handle('task.report', async (input) => {
    everUsed = true
    let dispatchId: string | undefined = input.dispatchId ?? undefined
    let taskId: string | null | undefined = input.taskId ?? undefined
    if (input.runId && (input.taskId || dispatchId)) {
      const snap = await snapshot(input.runId)
      if (!dispatchId && input.taskId) {
        const task = snap.tasks.find((t) => t.id === input.taskId)
        dispatchId = task?.dispatchId ?? snap.workers.find((w) => w.taskId === input.taskId)?.dispatchId ?? undefined
      }
      // dispatchId без taskId: поднимаем taskId из снимка — без него write-through не
      // сможет проверить сабджект done-сообщения и не должен писать вердикт вообще.
      if (dispatchId && taskId === undefined) {
        taskId = snap.workers.find((w) => w.dispatchId === dispatchId)?.taskId ?? null
      }
    }
    if (!dispatchId) throw new BridgeError('у шага ещё нет отчёта — воркер не запускался', 'cli_error')
    return { report: await readWorkerReport(dispatchId, taskId === undefined ? undefined : taskId) }
  })

  orca.panels.handle('task.attemptVerdicts', async ({ runId, taskId }) => {
    everUsed = true
    const snap = await snapshot(runId)
    const dispatches = snap.workers.filter((w) => w.taskId === taskId).map((w) => w.dispatchId)
    const verdicts: Record<string, 'approve' | 'request-changes' | null> = {}
    for (const dispatchId of dispatches) {
      const report = await readWorkerReport(dispatchId, taskId)
      verdicts[dispatchId] = report === '' ? null : parseVerdict(report)
    }
    return { verdicts }
  })

  orca.panels.handle('task.retry', async ({ runId, taskId }) => {
    everUsed = true
    const snap = await snapshot(runId)
    const byId = new Map(snap.tasks.map((t) => [t.id, t]))
    const task = byId.get(taskId)
    if (!task) throw new BridgeError(`задача ${taskId} не в ране ${runId}`, 'cli_error')
    // The step itself and everything downstream of it.
    const downstream = new Set<string>([taskId])
    let grew = true
    while (grew) {
      grew = false
      for (const t of snap.tasks) {
        if (downstream.has(t.id)) continue
        if (t.deps.some((d) => downstream.has(d))) {
          downstream.add(t.id)
          grew = true
        }
      }
    }
    // Забыть историю попыток и пропуски хвоста: он возвращается в работу.
    const forgetTail = async (): Promise<void> => {
      const state = await loadAuto(runId)
      if (state) {
        state.stopped = null
        for (const id of downstream) {
          delete state.triedAgents?.[id]
          // состояние может быть неполным (старые раны, раны без ревью) — не падать на нём
          if (state.verdicts) delete state.verdicts[id]
        }
        await saveAuto(runId, state)
      }
      const skippedStored = await storageGet<Record<string, unknown>>(`skipped.${runId}`).catch(() => null)
      if (skippedStored && typeof skippedStored === 'object') {
        const next: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(skippedStored ?? {})) if (!downstream.has(key)) next[key] = value
        await orca.storage.set(`skipped.${runId}`, next).catch(() => undefined)
      }
    }
    if (await coordinatorOf(runId)) {
      // Ран ведёт координатор — сброс делает он, по письму (run-use от помощника отобрал бы ран).
      const warning = await mailCoordinator(
        runId,
        `Человек перезапустил шаг: ${task.title}`,
        [
          `Человек перезапустил шаг «${task.title}» из панели — пропуски с него и хвоста сняты. Верни задачи в работу, по порядку:`,
          ...[...downstream].map((id, i) => `${i + 1}) orca orchestration task-update --id ${id} --status pending --json`),
          `Затем продолжай флоу с шага «${task.title}».`
        ].join('\n')
      )
      await forgetTail()
      void refresh()
      return { ok: true as const, reset: [...downstream], by: 'coordinator' as const, warning }
    }
    // Ран без координатора (легаси-автопилот): сбрасываем сами, от терминала моста.
    await bindRun(runId)
    for (const id of downstream) {
      await bridge.run(`orca orchestration task-update --id ${shellQuote(id)} --status pending --json`)
    }
    await forgetTail()
    void refresh()
    return { ok: true as const, reset: [...downstream], by: 'panel' as const, warning: null }
  })

  orca.panels.handle('ui.set', async ({ key, value }) => {
    everUsed = true
    if (!key.startsWith('html.')) throw new BridgeError('ui.set пишет только ключи html.*', 'cli_error')
    await orca.storage.set(key, value)
    return { ok: true as const }
  })

  orca.panels.handle('run.agents.set', async ({ runId, agents }) => {
    everUsed = true
    await orca.storage.set(`agents.${runId}`, agents)
    void refresh()
    return { ok: true as const }
  })

  orca.panels.handle('bridge.reset', async () => {
    await bridge.reset()
    return { ok: true as const }
  })

  orca.panels.handle('bridge.info', async () => {
    everUsed = true
    return { terminalId: bridge.current() }
  })

  orca.panels.handle('bridge.debug', async () => bridge.stats())

  /** The focused workspace's path — the session the panel lives in; runs bind to it. */
  orca.panels.handle('session.workspace', async () => {
    everUsed = true
    try {
      const context = await Promise.race([
        orca.host.call<{ branch: string; displayName: string } | null>('workspace.readContext', undefined),
        sleep(3_000).then(() => null)
      ])
      if (!context) return { path: null }
      // Список воркспейсов берём у хоста, не через мост: мост бывает занят живым координатором,
      // и привязка рана к сессии не должна зависеть от очереди команд терминала.
      const list = await orca.host.call<{ workspaces?: Array<{ id?: string; path?: string; name?: string; displayName?: string; branch?: string | null }> }>('workspace.list', undefined)
      const ws = (list.workspaces ?? []).find((w) => (w.displayName ?? w.name) === context.displayName)
        ?? (list.workspaces ?? []).find((w) => w.branch != null && w.branch === context.branch)
      // Идентификатор того же воркспейса в `workspace.list`: его называет событие
      // `agent.status.changed` (workspaceListId) — панель отличает своих агентов от чужих.
      return { path: ws?.path ?? null, workspaceId: ws?.id ?? null }
    } catch {
      return { path: null, workspaceId: null }
    }
  })

  // ---- агенты и модели -------------------------------------------------------------------------

  /** `efforts` — уровни погружения при запуске, когда они у агента не зависят от модели
   *  (см. AGENT_EFFORTS); null — смотреть уровни модели в каталоге. */
  type InstalledAgent = { id: string; name: string; default: boolean; efforts: string[] | null }
  /** Строка каталога моделей Орки (`agent-model-catalog.db`). Свежие записи (Orca ≥ 1.4.287)
   *  лежат сжатыми — `z1:` + zstd в base64, — старые обычным JSON. Неразборчивая строка
   *  пропускается: список моделей не должен падать из-за формата чужой базы. */
  function catalogDoc(row: string): { agent?: unknown; discovered?: { models?: unknown; at?: unknown } } | null {
    try {
      const text = row.startsWith('z1:')
        ? typeof zlib.zstdDecompressSync === 'function'
          ? zlib.zstdDecompressSync(Buffer.from(row.slice(3), 'base64')).toString('utf8')
          : ''
        : row
      const doc = JSON.parse(text) as { agent?: unknown; discovered?: { models?: unknown } }
      return doc && typeof doc === 'object' ? doc : null
    } catch {
      return null
    }
  }

  /** Модели, которые агент реально резолвит на этой машине — то, что можно писать в `model:`
   *  карточки. Источник один — каталог Орки; отсюда же панель берёт модели дроп-дауна. */
  /** Знает ли агент такую модель (каталог моделей Орки). Агента в каталоге нет — считаем, что
   *  знает: неизвестное не повод отнимать у воркера модель его карточки. */
  async function modelKnownTo(agent: string, model: string): Promise<boolean> {
    const known = (await modelCatalog().catch(() => [])).filter((m) => m.agent === agent)
    return known.length === 0 || known.some((m) => m.id === model)
  }

  async function modelCatalog(): Promise<CatalogModel[]> {
    const out = await bridge.run(
      `sqlite3 -readonly ${shellQuote(`${homedir()}/Library/Application Support/orca/agent-model-catalog.db`)} "SELECT seq, value FROM rows ORDER BY seq;"`,
      10_000
    )
    // Каталог хранит историю: по строке на каждую конфигурацию агента (отпечаток в ключе). Старые
    // строки несут модели, которых у агента уже нет (glm-5.3 при текущих glm-5.4), и их склейка
    // давала повторы. Актуальна одна строка на агента — самая свежая по времени обнаружения
    // (`discovered.at`), при равенстве — последняя по seq.
    type CatalogRow = { agent?: unknown; discovered?: { models?: unknown; at?: unknown } }
    const newest = new Map<string, { at: number; seq: number; doc: CatalogRow }>()
    for (const chunk of out.split('\n')) {
      const bar = chunk.indexOf('|')
      if (bar < 0) continue
      const doc = catalogDoc(chunk.slice(bar + 1).trim())
      if (!doc || typeof doc.agent !== 'string') continue
      const seq = Number(chunk.slice(0, bar).trim()) || 0
      const at = Number(doc.discovered?.at) || 0
      const held = newest.get(doc.agent)
      if (!held || at > held.at || (at === held.at && seq >= held.seq)) newest.set(doc.agent, { at, seq, doc })
    }
    const models: CatalogModel[] = []
    for (const { doc } of newest.values()) {
      if (!doc || typeof doc.agent !== 'string') continue
      for (const m of asArray<Record<string, unknown>>(doc.discovered?.models)) {
        if (typeof m.id !== 'string') continue
        const efforts = asArray<Record<string, unknown>>(m.efforts)
          .map((e) => (typeof e.value === 'string' ? e.value.trim() : ''))
          .filter((x) => x !== '')
        models.push({
          id: m.id,
          label: typeof m.label === 'string' && m.label.trim() !== '' ? m.label.trim() : m.id,
          agent: doc.agent,
          efforts,
          effortsKnown: m.effortsKnown !== false && efforts.length > 0,
          defaultEffort: typeof m.defaultEffort === 'string' && m.defaultEffort.trim() !== '' ? m.defaultEffort.trim() : null,
          isDefault: m.isDefault === true
        })
      }
    }
    return models
  }

  /** Проверка конфигурации запуска координатора ДО run-create: отказ Орки на launch после
   *  создания рана оставлял бы ран с задачами без водителя. Агент должен быть установлен
   *  (`orca agent installed`), погружение — в списке уровней модели (у модели их может не быть:
   *  «Agent antigravity model gemini-4-carbon does not support effort xhigh»). */
  async function assertLaunchable(launch: CoordinatorLaunch): Promise<void> {
    const [models, agents] = await Promise.all([modelCatalog(), installedAgents()])
    const installed = agents.map((a) => a.id)
    if (installed.length > 0 && !installed.includes(launch.agent)) {
      throw new BridgeError(`агент «${launch.agent}» не установлен в Орке — доступны: ${installed.join(', ')}`, 'cli_error')
    }
    if (launch.model && launch.effort) {
      const allowed = launchEfforts(launch.agent, launch.model, models)
      if (allowed.known && !allowed.levels.includes(launch.effort)) {
        const scope = AGENT_EFFORTS[launch.agent] ? `агента «${launch.agent}»` : `модели «${launch.model}» агента «${launch.agent}»`
        throw new BridgeError(`Орка не принимает погружение «${launch.effort}» для ${scope} — доступны: ${allowed.levels.join(', ')}`, 'cli_error')
      }
    }
  }

  /** Агенты, которые Орка умеет запускать (`orca agent installed`: то, что принимает
   *  `--agent`; выключенные в настройках Орки не попадают, свои команды — да).
   *  Каталог моделей вместо них не годится: у нового агента строки в нём может ещё не быть.
   *  Команды нет (старая Орка) или она отказала — пусто: панель дополняет агентами каталога. */
  async function installedAgents(): Promise<InstalledAgent[]> {
    try {
      const result = await cli<{ agents?: unknown }>('orca agent installed --json', 10_000)
      return asArray<Record<string, unknown>>(result.agents)
        .filter((a) => typeof a.id === 'string' && a.id.trim() !== '')
        .map((a) => {
          const id = (a.id as string).trim()
          return { id, name: typeof a.name === 'string' && a.name.trim() !== '' ? a.name.trim() : id, default: a.default === true, efforts: AGENT_EFFORTS[id] ?? null }
        })
    } catch {
      return []
    }
  }

  // Кэш короткий: агент ставят при открытой панели — установка видна в Орке сразу,
  // а в дроп-дауне должна появиться без перезапуска. Обе команды вместе стоят доли секунды.
  const AGENTS_TTL_MS = 30_000
  let agentsCache: { at: number; models: CatalogModel[]; agents: InstalledAgent[] } | null = null
  orca.panels.handle('models.list', async () => {
    everUsed = true
    if (agentsCache && Date.now() - agentsCache.at < AGENTS_TTL_MS) return agentsCache
    const [models, agents] = await Promise.all([modelCatalog(), installedAgents()])
    agentsCache = { at: Date.now(), models, agents }
    return agentsCache
  })

  /** Удаляет ран из движка и мета плагина. Движок не даёт команды удаления: записи лежат в
   *  sqlite рантайма (его схема несёт DELETE-триггеры) — одной транзакцией. */
  async function purgeRun(id: string): Promise<void> {
    const db = `${homedir()}/Library/Application Support/orca/orchestration.db`
    const key = id.replace(/'/g, '')
    await bridge.run(
      [
        `sqlite3 ${shellQuote(db)} <<'SQL'`,
        'BEGIN;',
        `DELETE FROM messages WHERE run_id = '${key}';`,
        `DELETE FROM deliveries WHERE run_id = '${key}';`,
        `DELETE FROM worker_dispatches WHERE dispatch_id IN (SELECT dispatch_id FROM dispatch_contexts WHERE run_id = '${key}');`,
        `DELETE FROM dispatch_contexts WHERE run_id = '${key}';`,
        `DELETE FROM tasks WHERE run_id = '${key}';`,
        `DELETE FROM decision_gates WHERE run_id = '${key}';`,
        `DELETE FROM runs WHERE id = '${key}';`,
        'COMMIT;',
        'SQL'
      ].join('\n')
    )
    for (const meta of ['runmeta', 'auto', 'agents', 'skipped']) await orca.storage.delete(`${meta}.${id}`).catch(() => undefined)
    // удалили ран, за которым следил цикл опроса — отвязываем, чтобы в кэш
    // не писалась пустая оболочка удалённого (панель перепривяжется сама)
    if ((await orca.storage.get('html.runId').catch(() => null)) === id) {
      await orca.storage.delete('html.runId').catch(() => undefined)
    }
  }

  orca.panels.handle('run.delete', async ({ runId }) => {
    everUsed = true
    const id = String(runId ?? '').trim()
    if (!id.startsWith('run_')) throw new BridgeError('это не id рана', 'cli_error')
    const db = `${homedir()}/Library/Application Support/orca/orchestration.db`
    const live = await bridge.run(
      `sqlite3 ${shellQuote(db)} "SELECT COUNT(*) FROM worker_dispatches wd JOIN dispatch_contexts dc ON wd.dispatch_id = dc.id WHERE dc.run_id = '${id.replace(/'/g, '')}' AND wd.state IN ('starting','ready');"`
    )
    if (Number(live.trim()) > 0) throw new BridgeError('у рана есть работающие воркеры — сначала останови их', 'cli_error')
    await purgeRun(id)
    void refresh()
    return { ok: true }
  })




}

function message(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export function deactivate(): void {
  stopTimer?.()
  stopTimer = null
  void activeBridge?.reset()
  activeBridge = null
}
