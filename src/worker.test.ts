// Runs src/worker.ts over a mock host whose terminal answers the CLI bridge with canned
// JSON per command, the way the real bridge captures between markers.
import { assert, mockHost, mountWorker, test, type MockHost } from 'orca/testing'
import * as main from './worker'
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { after } from 'node:test'
import { spawnHooks } from './bridge'

const TEMPLATE_YAML = `id: demo
title: Демо
steps:
  - id: plan
    worker: planner
    sub:
      - { id: research, worker: researcher, optional: true }
  - { id: review, worker: reviewer, on_reject: { goto: plan, max_rounds: 2 }, gate: { question: 'Пускать dev?', options: [approve, request-changes] } }
  - id: tests
    sub:
      - { id: test-api, worker: tester }
      - { id: test-ui, worker: tester }
  - id: commit
    worker: committer
    deps: [tests]
`

const b64 = (s: string): string => {
  const bytes = new TextEncoder().encode(s)
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary)
}

const WS_ROOT = '/Users/tester/orca/workspaces/demo'

// Встроенная библиотека — как у установленного плагина: папка с хешем содержимого внутри Орки.
const BUNDLED = '/Users/tester/Library/Application Support/orca/plugins/emptywave.workflow-view/abc123/workflows'
const PROJECT = '/Users/tester/PhpstormProjects/biz.erp'
// expandHome воркера разворачивает ~ в настоящий домашний каталог машины, где идут тесты.
const OWN = `${homedir()}/my-templates/workflows`

// Воркспейсы тестового хоста; сцена может подменить список (opts.workspaces).
const DEFAULT_WORKSPACES = [
  { id: 'w1', kind: 'worktree', name: 'biz.erp', path: '/Users/tester/PhpstormProjects/biz.erp', branch: 'master', project: 'biz.erp', projectId: 'r1', hostId: 'local' },
  { id: 'w2', kind: 'worktree', name: 'other', path: '/x/other', branch: 'feature/x', project: 'other', projectId: 'r2', hostId: 'local' },
  { id: 'w3', kind: 'worktree', name: 'momento', path: '/Users/tester/orca/workspaces/biz.erp/momento', branch: 'feat/momento', project: 'biz.erp', projectId: 'r1', hostId: 'local' }
]

// Карточки воркеров тестового хоста; сцена добавляет/заменяет свои (opts.workers) или убирает (opts.dropWorkers).
const CARDS: Record<string, string> = {
  planner: 'agent: claude\nspec: PLAN SPEC {{objective}}\n',
  researcher: 'agent: claude\nspec: RESEARCH SPEC\n',
  reviewer: 'agent: claude\nspec: REVIEW SPEC\n',
  coder: 'agent: claude\nspec: CODE SPEC\n',
  tester: 'agent: claude\nmodel: cheap-model\nfallback: [zcode, kimi]\nspec: TEST SPEC\n',
  committer: 'agent: claude\nspec: COMMIT SPEC\n'
}

/** Ответ команды мока: строка — stdout; объект с __throw — отказ (как у execFile: stdout, stderr, код выхода). */
type Canned = string | { __throw: true; stdout: string; stderr: string }

function makeHost(opts: { focus?: string; storage?: Record<string, unknown>; workerRead?: string; inbox?: string; workerList?: string; dispatchTimes?: string; tasks?: string; gates?: string; ready?: string; workspaces?: unknown[]; repoPath?: string; workers?: Record<string, string>; dropWorkers?: string[]; runId?: string | (() => string); runList?: string; coordinators?: string | (() => string); closedTasks?: string; mailClosesGate?: boolean; sendAnswer?: string; settings?: Record<string, unknown>; library?: { bundled?: boolean; own?: string[] }; projectLacks?: string[]; catalogRows?: string; installedAgents?: string; launchAnswers?: string[]; terminals?: string; launchRefusal?: string; screens?: string; projectWorkerFiles?: Record<string, string>; orphanStat?: string; agentList?: string; noTerminals?: boolean; workspaceId?: string | null; projects?: unknown[]; projectTemplates?: Record<string, string> } = {}) {
  let created = 0
  let mailSent = false // координатору уже отправили письмо из панели
  const createdWorktrees: string[] = [] // что «создала» команда worktree create в этой сцене
  const LS_DIR = '/Users/tester/orca-plugins/workflow-view/workflows'
  const canned = (command: string): Canned => {
    const dir = LS_DIR
    // Терминал-помощник для --from создаётся CLI-командой — тоже спавном.
    if (command.includes('orca agent launch')) {
      // Сцена launchRefusal: Орка отвергает запрос запуска — JSON отказа на stdout, stderr пустой,
      // код выхода 1 (так вживую: `Command failed: bash -c …` остаётся только в message).
      if (opts.launchRefusal) {
        return { __throw: true, stdout: JSON.stringify({ id: 'local', ok: false, error: { code: 'invalid_argument', message: opts.launchRefusal } }, null, 2), stderr: '' }
      }
      // Ответ запуска — по одному на попытку (сцена launchAnswers); по умолчанию прежняя форма.
      return opts.launchAnswers && opts.launchAnswers.length > 0 ? (opts.launchAnswers.shift() as string) : '{"ok":true,"result":{"terminal":{"handle":"t_coord_session"}}}'
    }
    if (command.includes('orca terminal read') && opts.screens !== undefined) {
      // Экран терминала (сцена screens) — его читает проверка «агент смог начать».
      return opts.screens
    }
    if (command.includes('orca terminal list') && opts.terminals !== undefined) {
      // Только когда сцена задаёт список: иначе команда падает дальше — терминал list есть
      // и в составной команде определения проекта (__WFC__).
      return opts.terminals
    }
    if (command.includes('FROM tasks t WHERE t.run_id')) {
      // Закрытые задачи рана: id | результат помечен «ПРОПУЩЕН» (0/1) | начало результата | был свой запуск | был запуск частей
      return opts.closedTasks ?? ''
    }
    if (command.includes('worker-read')) {
      return opts.workerRead ?? JSON.stringify({ ok: true, result: { dispatchId: 'ctx_x', transcript: { messages: [
        { role: 'assistant', blocks: [{ type: 'text', text: 'Ревью завершено.\nVERDICT: request-changes' }] }
      ] } } })
    }
    if (command.includes('orchestration inbox')) {
      return opts.inbox ?? '{"ok":true,"result":{"messages":[]}}'
    }
    if (command.includes('agent-model-catalog')) {
      // Строки каталога — по одной на линию: старые JSON, свежие сжаты (`z1:`, сцена catalogRows).
      // sqlite отдаёт строки каталога как `seq|value`: старые — JSON, свежие — сжатые (`z1:`, сцена catalogRows).
      const rows = (opts.catalogRows ?? '{"agent":"claude","discovered":{"models":[{"id":"glm-5.3","label":"Glm 5.3"},{"id":"glm-5.3[1m]","label":"Glm 5.3 (1M context)"}]}}\n{"agent":"codex","discovered":{"models":[{"id":"gpt-5","label":"GPT-5"}]}}').split('\n')
      return rows.map((row, n) => `${n}|${row}`).join('\n')
    }
    if (command.startsWith('if [ -d ') && command.includes("printf '")) {
      // Уборка брошенных ранов: одной командой спрашивает каждый путь воркспейса
      // (проверка каталогов воркфлоу начинается так же, но без printf — она ниже).
      // Сцена orphanStat — `born|<epoch>|<path>` или `gone||<path>` по строке на путь.
      return opts.orphanStat ?? ''
    }
    if (command.includes('orca agent list')) {
      // Живые сессии Орки: `[{ orcaSessionId, … }]`.
      return opts.agentList ?? ''
    }
    if (command.includes('orca agent installed')) {
      // Нет сцены — как в старой Орке: команды нет, ответ пустой.
      return opts.installedAgents ?? ''
    }
    if (command.includes('orca terminal create') && command.includes('workflow-view-runner')) {
      // Как настоящий CLI: селектор `path:` сравнивает адрес СТРОКОЙ, симлинки не разрешает —
      // иначе тест не заметил бы selector_not_found, на котором вживую падал каждый подъём рана.
      const selector = (command.match(/--worktree path:(\S+)/) || [])[1]
      const known = (opts.workspaces ?? DEFAULT_WORKSPACES).map((w) => (w as { path: string }).path)
      if (selector && !known.includes(selector)) {
        throw new Error('selector_not_found: No Orca workspace matched the worktree selector')
      }
      return '{"ok":true,"result":{"terminal":{"handle":"t_helper"}}}'
    }
    // Мутации оркестрации требуют идентичность отправителя, как настоящий CLI — причём КАЖДАЯ
    // мутация в составной команде (`a && b`): мост при отказе дописывает --from только в конец
    // строки, и вторая команда без явного отправителя вживую падает.
    // agent launch несёт бриф с командами флоу (« run-use ») — это не мутация, не гоняем через retry
    const mutationRe = / (run-create|task-create|gate-create|gate-resolve|task-update|worker-start|run-use|send) /
    // Письмо координатору несёт текст команд в теле — их мутациями помощника не считаем,
    // важен сам send. Тело может содержать « && », поэтому общее разбиение не годится.
    const withoutSender = command.includes('orca agent launch')
      ? []
      : command.includes('orchestration send')
        ? (/--json\s+--from \S+/.test(command) ? [] : ['orchestration send'])
        : command.split(' && ').filter((part) => mutationRe.test(part) && !part.includes('--from'))
    if (withoutSender.length > 0) {
      throw new Error('no_active_sender_terminal: Could not determine the calling terminal for this orchestration command. Pass --from with your own terminal handle.')
    }
    if (command.includes('orca terminal close')) {
      return ''
    }
    if (command.includes('__WF_PROJ__')) {
      // The workflow-dirs probe: only the biz.erp project has .orca/workflows|workers.
      return command.includes('/Users/tester/PhpstormProjects/biz.erp') ? '__WF_PROJ__' : ''
    }
    if (command.includes('run-list')) {
      return opts.runList ?? '{"ok":true,"result":{"runs":[{"runId":"run_1","objective":"Демо — цель"}]}}'
    }
    if (command.includes('--ready')) {
      // Дефолтный --ready содержит task_b — сцена skip задаёт свой, иначе hold-задача станет «готовой»
      return opts.ready ?? '{"ok":true,"result":{"tasks":[{"id":"task_b","taskTitle":"dev Разработка"}]}}'
    }
    if (command.includes('task-list') && !command.includes('--ready')) {
      if (opts.tasks) return opts.tasks
      // The concise CLI view: unordered, deps packed as JSON strings — both must survive.
      return JSON.stringify({
        ok: true,
        result: {
          tasks: [
            { id: 'task_b', title: 'dev Разработка', status: 'pending', deps: '["task_a"]' },
            { id: 'task_a', title: 'plan План', status: 'succeeded' }
          ]
        }
      })
    }
    if (command.includes('orchestration send')) {
      mailSent = true
      return opts.sendAnswer ?? '{"ok":true,"result":{"messageId":"msg_mail"}}'
    }
    if (command.includes('gate-list')) {
      // Сцена mailClosesGate: координатор получил письмо из панели и сам закрыл гейт — как вживую (~13 с).
      const gates = opts.gates ?? JSON.stringify({
        ok: true,
        result: {
          gates: [{ id: 'gate_1', taskId: 'task_b', status: 'pending', question: 'Пускать dev?', options: ['approve', 'request-changes'] }]
        }
      })
      return opts.mailClosesGate && mailSent ? gates.replace(/("status":\s*)"pending"/, '$1"resolved"') : gates
    }
    if (command.includes('worker-list')) {
      return opts.workerList ?? '{"ok":true,"result":{"workers":[{"dispatchId":"ctx_1","taskId":"task_a","state":"succeeded","agent":"claude"}]}}'
    }
    if (command.includes('dispatch_contexts')) {
      return opts.dispatchTimes ?? ''
    }
    if (command.includes('coordinator_orca_session_id') && command.includes('FROM runs;')) {
      // id | handle терминала | orca-сессия | generation сессии | consumer_generation
      return typeof opts.coordinators === 'function' ? opts.coordinators() : opts.coordinators ?? ''
    }
    if (command.includes('FROM runs;')) {
      // listRuns тянет created_at ранов одним запросом — новейший ран ворктри побеждает
      return 'run_1|2026-11-17 10:00:00\nrun_2|2026-11-17 11:00:00'
    }
    if (command.includes('gate-resolve') || command.includes('task-update')) {
      return '{"ok":true,"result":{}}'
    }
    if (command.includes('run-create')) {
      const id = typeof opts.runId === 'function' ? opts.runId() : opts.runId
      return JSON.stringify({ ok: true, result: { runId: id ?? 'run_2' } })
    }
    if (command.includes('task-create')) {
      created += 1
      const id = `task_${created}`
      return JSON.stringify({ ok: true, result: { taskId: id, id } })
    }
    if (command.includes('gate-create')) {
      return '{"ok":true,"result":{"gateId":"gate_new"}}'
    }
    if (command.includes('worker-start')) {
      return '{"ok":true,"result":{"dispatchId":"ctx_9","state":"ready"}}'
    }
    if (command.includes('__WFC__')) {
      // One batched command: terminal list + repo list between markers.
      return [
        '__WFC__',
        JSON.stringify({
          ok: true,
          result: {
            terminals: [
              { handle: 't1', title: 'workflow-view bridge', worktreeId: 'r1::/Users/tester/PhpstormProjects/biz.erp' },
              { handle: 't2', title: 'Terminal', worktreeId: 'f1::/Users/tester' }
            ]
          }
        }),
        '__WFR__',
        JSON.stringify({
          ok: true,
          result: {
            repos: [
              { id: 'r1', displayName: 'biz.erp', path: opts.repoPath ?? '/Users/tester/PhpstormProjects/biz.erp', kind: 'git' },
              { id: 'f1', displayName: '~', path: '/Users/tester', kind: 'folder' }
            ]
          }
        }),
        '__WFE__'
      ].join('\n')
    }
    if (command.includes('orca worktree create')) {
      // Как настоящая Орка: репозиторий в её реестре сравнивается с селектором СТРОКОЙ —
      // симлинки не разрешаются, `--repo path:<другая запись того же каталога>` → repo_not_found.
      const unquote = (v: string | undefined): string => (v ?? '').replace(/^['"]|['"]$/g, '')
      const repo = unquote((command.match(/--repo (\S+)/) || [])[1])
      const registry = opts.repoPath ?? '/Users/tester/PhpstormProjects/biz.erp'
      const known: Record<string, boolean> = { 'id:r1': true, [`path:${registry}`]: true, 'path:.': true }
      if (!known[repo]) {
        return JSON.stringify({ ok: false, error: { code: 'repo_not_found', message: 'repo_not_found', data: null } })
      }
      const name = unquote((command.match(/--name (\S+)/) || [])[1])
      createdWorktrees.push(name)
      return JSON.stringify({ ok: true, result: { id: `wt:${name}`, displayName: name, path: `${WS_ROOT}/${name}` } })
    }
    if (command.includes('orca worktree list')) {
      const base = (opts.workspaces ?? DEFAULT_WORKSPACES) as Array<{ name: string; path: string; branch?: string | null }>
      const worktrees = [
        ...base.map((w) => ({ displayName: w.name, path: w.path, branch: w.branch ?? null })),
        ...createdWorktrees.map((n) => ({ displayName: n, path: `${WS_ROOT}/${n}`, branch: null }))
      ]
      return JSON.stringify({ ok: true, result: { worktrees } })
    }
    if (command.includes('repo list')) {
      return JSON.stringify({
        ok: true,
        result: {
          repos: [
            { id: 'r1', displayName: 'biz.erp', path: opts.repoPath ?? '/Users/tester/PhpstormProjects/biz.erp', kind: 'git' },
            { id: 'f1', displayName: '~', path: '/Users/tester', kind: 'folder' }
          ]
        }
      })
    }
    if (command.includes('__WF_ALIVE__')) {
      return '__WF_ALIVE__'
    }
    if (command.includes('echo $HOME')) {
      return '/Users/tester'
    }
    if (command.includes('__WF_LS__') && command.includes('base64')) {
      // The whole-directory listing: marker + base64 + end marker per yaml file.
      // Каталог в команде `cd '<dir>'`: карточки проекта (.orca/workers) могут не иметь части
      // слагов (projectLacks) — их даёт библиотека, как на свежей машине без своих карточек.
      const cd = (command.match(/cd '([^']+)'/) || [])[1] ?? ''
      const isCards = command.includes('/specialists') || command.includes('/workers')
      const lacks = [...(opts.dropWorkers ?? []), ...(cd === `${PROJECT}/.orca/workers` ? opts.projectLacks ?? [] : [])]
      // Каталог карточек вне проекта — это библиотека (`<lib>/workers`): несуществующий отвечает пусто.
      // Воркер ищет карточки в `<библиотека без /workflows>/workers` — та же арифметика здесь.
      const libraries = [...(opts.library?.own ?? []), ...(opts.library?.bundled === false ? [] : [BUNDLED])].map((d) => d.replace(/\/workflows$/, ''))
      const isMissingLibrary = isCards && cd !== `${PROJECT}/.orca/workers` && !libraries.includes(cd.replace(/\/workers$/, ''))
      // Сцена projectWorkerFiles — файлы каталога проекта по одному (ключ — путь без .yaml, можно
      // вложенный: `plan/web-searcher`): так задаются одноимённые карточки в корне и в папке.
      const projectFiles = cd === `${PROJECT}/.orca/workers` ? opts.projectWorkerFiles : undefined
      const files: Record<string, string> = isMissingLibrary ? {} : isCards
        ? projectFiles ?? Object.fromEntries(Object.entries({ ...CARDS, ...(opts.workers ?? {}) }).filter(([slug]) => !lacks.includes(slug)))
        // Сцена projectTemplates — файлы шаблонов проекта (по умолчанию один demo, как в библиотеке).
        // Шаблоны читаются без cd — каталог воркера виден в самом пути перечисления.
        : !isCards && command.includes(`${PROJECT}/.orca/workflows`) ? (opts.projectTemplates ?? { demo: TEMPLATE_YAML }) : { demo: TEMPLATE_YAML }
      const chunks: string[] = []
      for (const [name, content] of Object.entries(files)) {
        chunks.push(`__WF_LS__${name.endsWith('.yaml') ? name : `${name}.yaml`}`)
        chunks.push(b64(content).replace(/(.{76})/g, '$1\n'))
        chunks.push('__WF_LE__')
      }
      return chunks.join('\n')
    }
    if (command.startsWith('ls -1 ') && command.includes('/.orca/workflows')) {
      // Карточку удаляют: воркер перечисляет шаблоны проекта, чтобы отказаться, если она занята.
      return Object.keys(opts.projectTemplates ?? { 'demo.workflow.yaml': 1 }).map((name) => (name.endsWith('.yaml') ? name : `${name}.yaml`)).join('\n')
    }
    if (command.startsWith('base64 < ') && command.includes('/.orca/workflows/')) {
      const name = (command.match(/\/\.orca\/workflows\/([^']+)'/) || [])[1] ?? ''
      const text = (opts.projectTemplates ?? { demo: TEMPLATE_YAML })[name]
      return text === undefined ? '' : b64(text).replace(/(.{76})/g, '$1\n')
    }
    if (command.includes('__FILE__')) {
      // Spec files still read per cat: answer with a marker per `base64 < '<dir>/<rel>'`.
      const chunks: string[] = []
      for (const match of command.matchAll(/base64 < '([^']+)'/g)) {
        const known = [dir, BUNDLED, ...(opts.library?.own ?? [])]
        const base = known.find((d) => match[1].startsWith(`${d}/`)) ?? dir
        const rel = match[1].slice(base.length + 1)
        chunks.push(`__FILE__${rel}`)
        const content = rel === 'specs/plan.md' ? 'PLAN SPEC {{objective}}' : 'DEV SPEC {{objective}}'
        chunks.push(b64(content).replace(/(.{76})/g, '$1\n'))
      }
      return chunks.join('\n')
    }
    return ''
  }
  currentCanned = canned
  return mockHost({
    storage: opts.storage ?? {},
    settings: opts.settings,
    results: {
      'workspace.readContext': {
        workspaceId: opts.workspaceId === null ? undefined : (opts.workspaceId ?? 'w1'),
        branch: 'master',
        displayName: 'biz.erp',
        // Сцена noTerminals: воркспейс в фокусе, где ещё не открыли ни один терминал.
        terminals: opts.noTerminals
          ? []
          : [opts.focus ? { id: opts.focus, title: 'Terminal' } : { id: 't1', title: 'workflow-view bridge' }]
      },
      'workspace.list': {
        workspaces: opts.workspaces ?? DEFAULT_WORKSPACES,
        truncated: false
      },
      'project.list': {
        projects: opts.projects ?? [{ id: 'r1', name: 'biz.erp', kind: 'git', hostId: 'local', path: '/Users/tester/PhpstormProjects/biz.erp' }],
        truncated: false
      },
      'editor.open': { opened: true },
      'agent.launch': { terminalId: 't-coord' },
      // Фоновый терминал-помощник для --from создаётся host-вызовом (невидимым).
      'terminal.create': { terminalId: 't_helper' },
      'statusBar.update': { ok: true }
    }
  })
}

/** Every test deactivates its worker even when an assertion fails: the interval would keep
 *  the node:test child process alive forever otherwise. The spawn seam is swapped for the
 *  canned CLI answers and cleared after the helper-terminal close settles. */
let spawnedCommands: string[] = []
let currentCanned: ((command: string) => Canned) | null = null
const spawned = (): string[] => spawnedCommands

async function withWorker(
  fn: (worker: Awaited<ReturnType<typeof mountWorker>>, host: MockHost, ensured: string[]) => Promise<void>,
  opts: { focus?: string; storage?: Record<string, unknown>; workerRead?: string; inbox?: string; workerList?: string; dispatchTimes?: string; workspaces?: unknown[]; repoPath?: string; workers?: Record<string, string>; dropWorkers?: string[]; runId?: string | (() => string); runList?: string; coordinators?: string | (() => string); closedTasks?: string; mailClosesGate?: boolean; sendAnswer?: string; settings?: Record<string, unknown>; library?: { bundled?: boolean; own?: string[] }; projectLacks?: string[]; catalogRows?: string; installedAgents?: string; launchAnswers?: string[]; terminals?: string; launchRefusal?: string; screens?: string; projectWorkerFiles?: Record<string, string>; orphanStat?: string; agentList?: string; noTerminals?: boolean; workspaceId?: string | null; projects?: unknown[]; projectTemplates?: Record<string, string> } = {}
): Promise<void> {
  const host = makeHost(opts)
  const canned = currentCanned as (command: string) => Canned
  spawnedCommands = []
  spawnHooks.exec = async (command) => {
    spawnedCommands.push(command)
    const answer = canned(command)
    if (typeof answer === 'object' && answer && '__throw' in answer) {
      const failure = new Error(`Command failed: bash -c ${command}`) as Error & { stdout?: string; stderr?: string }
      failure.stdout = answer.stdout
      failure.stderr = answer.stderr
      throw failure
    }
    return answer
  }
  main.coordLaunch.bootWaitMs = 5
  main.coordGate.waitMs = 80
  main.coordGate.pollMs = 5
  // Библиотека — на швах, без реальной файловой системы: по умолчанию «свежая машина» (своего
  // каталога нет, встроенная на месте); сцена library задаёт свои каталоги и их отсутствие.
  const realSeams = { ...main.librarySeams }
  const dirs = new Set<string>(opts.library?.own ?? [])
  if (opts.library?.bundled !== false) dirs.add(BUNDLED)
  const ensured: string[] = []
  main.librarySeams.bundledDir = () => (opts.library?.bundled === false ? null : BUNDLED)
  main.librarySeams.exists = (path) => dirs.has(path)
  main.librarySeams.ensure = (path) => {
    ensured.push(path)
    dirs.add(path)
  }
  const worker = await mountWorker(main, { host })
  try {
    await fn(worker, host, ensured)
  } finally {
    await worker.deactivate()
    await new Promise((resolve) => setTimeout(resolve, 60))
    // Не null: поздняя цепочка остановленного воркера (уборка брошенных ранов, автопилот) не должна
    // доходить до настоящей Орки и настоящего sqlite — иначе тест молча делает это на машине автора.
    spawnHooks.exec = leakedSpawn
    Object.assign(main.librarySeams, realSeams)
  }
}

/** Команды, пришедшие в мост после остановки воркера теста. Ненулевой список — провал набора. */
const leaks: string[] = []
const leakedSpawn = async (command: string): Promise<string> => {
  leaks.push(command)
  throw new Error(`команда после остановки воркера: ${command.slice(0, 120)}`)
}

after(() => {
  if (leaks.length === 0) return
  const kinds = new Map<string, number>()
  for (const command of leaks) {
    const kind = command.slice(0, 70)
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
  }
  console.error(`утечки команд после deactivate (${leaks.length}):\n${[...kinds].map(([kind, n]) => `  ${n}× ${kind}`).join('\n')}`)
  assert.fail('команды остановленного воркера дошли бы до настоящей Орки')
})

/** Строка каталога в формате свежей Орки: `z1:` + zstd в base64 (так лежат записи с Orca ≥ 1.4.287). */
const z1row = (doc: unknown): string => `z1:${zlib.zstdCompressSync(Buffer.from(JSON.stringify(doc), 'utf8')).toString('base64')}`
const INSTALLED_AGENTS = JSON.stringify({ ok: true, result: { agents: [
  { id: 'claude', name: 'Claude', default: true },
  { id: 'antigravity', name: 'Antigravity', default: false }
] } })

test('models.list: сжатые строки каталога (z1:) читаются, агенты — из Орки', () =>
  withWorker(async (worker) => {
    const answer = await worker.request('models.list')
    assert.deepEqual(answer.agents.map((a) => [a.id, a.name, a.default, a.efforts]), [
      ['claude', 'Claude', true, null],
      ['antigravity', 'Antigravity', false, ['low', 'medium', 'high']]
    ], 'агенты — то, что принимает --agent, порядком Орки; efforts — уровни запуска, не зависящие от модели')
    const anti = Object.fromEntries(answer.models.filter((m) => m.agent === 'antigravity').map((m) => [m.id, m]))
    assert.deepEqual(Object.keys(anti), ['gemini-4-neon', 'gemini-4-carbon', 'gemini-pro-orchestrator-neon'], 'модели нового агента — из сжатой строки')
    assert.deepEqual(anti['gemini-4-neon'], { id: 'gemini-4-neon', label: 'Gemini 4 Neon', agent: 'antigravity', efforts: ['low', 'high', 'xhigh'], effortsKnown: true, defaultEffort: null, isDefault: true }, 'уровни погружения — какие модель поддерживает')
    assert.deepEqual([anti['gemini-4-carbon'].efforts, anti['gemini-pro-orchestrator-neon'].effortsKnown, anti['gemini-pro-orchestrator-neon'].efforts], [['low', 'medium', 'high'], false, []], 'у модели без известных уровней effortsKnown: false')
    assert.deepEqual(answer.models.filter((m) => m.agent === 'claude').map((m) => m.id), ['opus'], 'обычные строки по-прежнему читаются')
    const before = spawned().length
    await worker.request('models.list')
    assert.equal(spawned().length, before, 'в пределах TTL ответ берётся из кэша')
  }, {
    catalogRows: [
      '{"agent":"claude","discovered":{"models":[{"id":"opus","label":"Opus"}]}}',
      z1row({ agent: 'antigravity', discovered: { models: [
        { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }, { value: 'xhigh', label: 'Extra' }], isDefault: true },
        { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }] },
        { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', efforts: [], effortsKnown: false }
      ] } }),
      'z1:bm90LXpkc3Q=', // не zstd
      'мусор — не json'
    ].join('\n'),
    installedAgents: INSTALLED_AGENTS
  }))

test('models.list: каталог хранит историю конфигураций — берётся только свежая строка агента', () =>
  withWorker(async (worker) => {
    const answer = await worker.request('models.list')
    assert.deepEqual(answer.models.map((m) => [m.agent, m.id]), [
      ['claude', 'opus'],
      ['claude', 'glm-5.4'],
      ['claude', 'claude-fable-5-2'],
      ['codex', 'gpt-6']
    ], 'устаревшие glm-5.3 и повторы не попадают; при равном времени — последняя строка по seq')
  }, {
    catalogRows: [
      // старая конфигурация claude (20 ноября): glm-5.3, которой у агента больше нет
      JSON.stringify({ agent: 'claude', discovered: { at: 1795172811741, models: [{ id: 'glm-5.3' }, { id: 'opus' }, { id: 'claude-fable-5-1' }] } }),
      // свежая (3 декабря) — и её же повтор с другим порядком: то же время, больший seq
      JSON.stringify({ agent: 'claude', discovered: { at: 1796300595702, models: [{ id: 'glm-5.4' }, { id: 'opus' }, { id: 'claude-fable-5-2' }] } }),
      JSON.stringify({ agent: 'claude', discovered: { at: 1796300595702, models: [{ id: 'opus' }, { id: 'glm-5.4' }, { id: 'claude-fable-5-2' }] } }),
      // строка без времени обнаружения проигрывает любой строке с ним
      JSON.stringify({ agent: 'codex', discovered: { models: [{ id: 'gpt-5' }] } }),
      JSON.stringify({ agent: 'codex', discovered: { at: 1796300595800, models: [{ id: 'gpt-6' }] } })
    ].join('\n'),
    installedAgents: '{}'
  }))

test('models.list без команды Орки: агенты пустые — панель дополнит агентами каталога', () =>
  withWorker(async (worker) => {
    const answer = await worker.request('models.list')
    assert.deepEqual(answer.agents, [], 'orca agent installed недоступна — не падаем')
    assert.ok(answer.models.some((m) => m.agent === 'claude' && m.id === 'glm-5.3'), 'модели каталога на месте')
  }))

test('вердикт без строки VERDICT берётся из сабджекта done-сообщения', () =>
  withWorker(async (worker, host) => {
    const r = await worker.request('task.report', { dispatchId: 'ctx_x', runId: 'run_2', taskId: 'task_1' })
    assert.ok(String(r.report).includes('пробела'), 'отчёт читается')
    assert.equal(host.data().storage['verdict3.ctx_x'], 'request-changes', 'бейдж попытки видит реджект, а не дефолтный approve')
  }, {
    workerRead: JSON.stringify({ ok: true, result: { transcript: { messages: [
      { role: 'assistant', blocks: [{ type: 'text', text: 'Два критичных пробела в плане.' }] }
    ] } } }),
    inbox: JSON.stringify({ ok: true, result: { messages: [
      { type: 'worker_done', subject: 'Plan-review: request-changes (2 пробела)', payload: { taskId: 'task_1' } }
    ] } })
  }))

test('вердикт не определяется без строки и сабджекта — сентинел none, чтение по dispatchId не пишет ничего', () =>
  withWorker(async (worker, host) => {
    await worker.request('task.report', { dispatchId: 'ctx_x' })
    assert.equal(host.data().storage['verdict3.ctx_x'], undefined, 'чтение без taskId не затирает хранилище дефолтом')
    await worker.request('task.report', { dispatchId: 'ctx_x', runId: 'run_2', taskId: 'task_1' })
    assert.equal(host.data().storage['verdict3.ctx_x'], 'none', 'неуверенный вердикт — сентинел, не approve')
  }, {
    workerRead: JSON.stringify({ ok: true, result: { transcript: { messages: [
      { role: 'assistant', blocks: [{ type: 'text', text: 'Отчёт без вердикта вообще.' }] }
    ] } } })
  }))

test('эхо инструкции не перебивает финальный вердикт: берётся последнее вхождение', () =>
  withWorker(async (worker, host) => {
    await worker.request('task.report', { dispatchId: 'ctx_x', runId: 'run_2', taskId: 'task_1' })
    assert.equal(host.data().storage['verdict3.ctx_x'], 'request-changes', 'последняя строка отчёта — истина')
  }, {
    workerRead: JSON.stringify({ ok: true, result: { transcript: { messages: [
      { role: 'assistant', blocks: [{ type: 'text', text: 'Формат: последняя строка одна из\nVERDICT: approve\nVERDICT: request-changes\n\nИтог ревью.\nVERDICT: request-changes' }] }
    ] } } })
  }))

test('попытки шага идут в порядке создания, а не как worker-list их отдал', () =>
  withWorker(async (worker) => {
    const state = await worker.request('state.get', { runId: 'run_2' })
    assert.deepEqual(
      state.workers.map((w) => w.dispatchId),
      ['ctx_old', 'ctx_new'],
      'первая попытка — старая, реран — второй, хоть CLI отдал свежую первой'
    )
  }, {
    // CLI отдаёт свежий диспетчер первым — как живой worker-list
    workerList: '{"ok":true,"result":{"workers":[{"dispatchId":"ctx_new","taskId":"task_a","state":"succeeded","agent":"claude"},{"dispatchId":"ctx_old","taskId":"task_a","state":"succeeded","agent":"claude"}]}}',
    dispatchTimes: 'ctx_old|2026-11-17 11:13:38\nctx_new|2026-11-17 11:45:45'
  }))

test('runs.list и state.get читают оркестрацию через мост', () =>
  withWorker(async (worker) => {
    const runs = await worker.request('runs.list')
    assert.deepEqual(runs.runs, [{ runId: 'run_1', objective: 'Демо — цель', projectPath: null, worktreePath: null, createdAt: '2026-11-17 10:00:00', updatedAt: null, hasCoordinator: false, liveWorkers: 0, coordinatorSessionId: null, coordinatorTerminal: null }])
    assert.equal(runs.error, null)

    const state = await worker.request('state.get', { runId: 'run_1' })
    assert.equal(state.error, null)
    assert.equal(state.tasks.length, 2)
    assert.equal(state.tasks[0].id, 'task_a', 'plan идёт раньше dev независимо от порядка task-list')
    assert.equal(state.tasks[0].status, 'succeeded')
    assert.equal(state.tasks[1].status, 'ready')
    assert.equal(state.gates[0].taskId, 'task_b')
    assert.equal(state.workers[0].dispatchId, 'ctx_1')
    assert.equal(state.tasks[1].agent, null)
  }))

test('runs.list называет сессию и терминал координатора рана — по ним панель узнаёт ран из события агента', () =>
  withWorker(async (worker) => {
    const runs = await worker.request('runs.list')
    const byId = Object.fromEntries(runs.runs.map((r) => [r.runId, r]))
    assert.equal(byId.run_1.coordinatorSessionId, 'sess_a')
    assert.equal(byId.run_1.coordinatorTerminal, 'term_t1', 'координатор в терминале — handle на месте')
    assert.equal(byId.run_2.coordinatorSessionId, 'sess_b')
    assert.equal(byId.run_2.coordinatorTerminal, null, 'чат-координатор обходится без терминала')
  }, {
    runList: '{"ok":true,"result":{"runs":[{"runId":"run_1","objective":"Демо — цель"},{"runId":"run_2","objective":"Второй ран"}]}}',
    // id | handle | orca-сессия | generation | consumer_generation
    coordinators: 'run_1|term_t1|sess_a|1|1\nrun_2||sess_b|2|2'
  }))

test('session.workspace называет путь и id воркспейса сессии — по id событие агента узнаёт своих', () =>
  withWorker(async (worker) => {
    const r = await worker.request('session.workspace')
    assert.equal(r.path, '/Users/tester/PhpstormProjects/biz.erp')
    assert.equal(r.workspaceId, 'w1', 'id из workspace.list — его называет agent.status.changed (workspaceListId)')
  }))

test('закрытая без запуска задача — не «готово», а пропущенная: источник — сама задача в движке', () =>
  withWorker(async (worker) => {
    const snap = await worker.request('state.get', { runId: 'run_2' })
    const byId = Object.fromEntries(snap.tasks.map((t) => [t.id, t]))
    assert.equal(byId.task_plan.skipped, false, 'выполненная воркером задача — не пропущена')
    assert.equal(byId.task_dev.skipped, false, 'completed после запуска — выполнена')
    assert.equal(byId.task_ws.skipped, true, 'закрыта координатором с пометкой — не выполнена')
    assert.equal(byId.task_ws.skippedBy, 'marked')
    assert.match(byId.task_ws.skipNote, /веб-поиск не нужен/, 'почему закрыта — из результата задачи')
    assert.ok(!byId.task_ws.skipNote.startsWith('ПРОПУЩЕН'), 'сама пометка в причину не входит')
    assert.equal(byId.task_ba.skippedBy, 'marked')
    assert.equal(byId.task_manual.skipped, true, 'закрыта без единого запуска и без пометки — тоже не выполнена')
    assert.equal(byId.task_manual.skippedBy, 'unstarted')
    assert.equal(byId.task_manual.skipNote, 'сделал сам')
    // Шаг с роем: задача шага сама не запускается, работу делают её части (--parent) — она выполнена.
    assert.equal(byId.task_swarm.skipped, false, 'задача шага с роем закрыта сводкой после частей — шаг выполнен, а не пропущен')
    assert.equal(byId.task_swarm.skippedBy, null)
    assert.equal(byId.task_swarm.skipNote, null)
    // Сводка без запущенных частей — работу никто не делал.
    assert.equal(byId.task_swarm_empty.skipped, true, 'сводка без запущенных частей — работы не было')
    assert.equal(byId.task_swarm_empty.skippedBy, 'unstarted')
    assert.equal(byId.task_plan.skippedBy, null)
    assert.equal(byId.task_plan.skipNote, null)
  }, {
    tasks: JSON.stringify({ ok: true, result: { tasks: [
      { id: 'task_plan', title: 'plan План', status: 'succeeded' },
      { id: 'task_ws', title: 'web-search Поиск', status: 'completed' },
      { id: 'task_ba', title: 'ba-review Ревью', status: 'completed' },
      { id: 'task_manual', title: 'commit Коммит', status: 'completed' },
      { id: 'task_dev', title: 'dev Разработка', status: 'completed' },
      { id: 'task_swarm', title: 'development Разработка', status: 'completed' },
      { id: 'task_swarm_empty', title: 'tests Тесты', status: 'completed' }
    ] } }),
    // id | пометка «ПРОПУЩЕН» | начало результата | был свой запуск | был запуск частей
    closedTasks: [
      'task_ws|1|ПРОПУЩЕН: optional-подшаг шага plan. Внешний веб-поиск не нужен — задача внутренняя|0|0',
      'task_ba|1|ПРОПУЩЕН: optional-подшаг шага plan. БА-дизайна нет|0|0',
      'task_manual|0|сделал сам|0|0',
      'task_plan|0|{"provenance":"worker_report","outcome":"succeeded"}|1|0',
      'task_dev|0|{"provenance":"worker_report","outcome":"succeeded"}|1|0',
      'task_swarm|0|Шаг development выполнен роем из шести частей|0|1',
      'task_swarm_empty|0|Сводка: части не понадобились|0|0'
    ].join('\n')
  }))

test('решение человека по гейту главнее пометки: пропуск через гейт остаётся «решением гейта»', () =>
  withWorker(async (worker) => {
    const snap = await worker.request('state.get', { runId: 'run_2' })
    const t = snap.tasks.find((x) => x.id === 'task_b')
    assert.equal(t.skipped, true)
    assert.equal(t.skippedBy, 'gate')
  }, {
    tasks: '{"ok":true,"result":{"tasks":[{"id":"task_b","title":"dev Разработка","status":"completed"}]}}',
    closedTasks: 'task_b|1|ПРОПУЩЕН: решение гейта «Пускать dev?» (skip)|0|0',
    storage: { 'skipped.run_2': { task_b: { at: 1, gateId: 'gate_1', goto: null } } }
  }))

test('template.list читает библиотеку и резолвит specFile', () =>
  withWorker(async (worker) => {
    const answer = await worker.request('template.list', { source: 'library', projectPath: null })
    assert.equal(answer.templates.length, 1)
    const template = answer.templates[0]
    assert.equal(template.id, 'demo')
    assert.equal(template.error, null)
    assert.equal(template.steps.length, 4)
    assert.ok(template.steps.some((s) => s.sub && s.sub.length > 0), 'блок подшагов читается')
  }))

test('template.instantiate создаёт Run, задачи и гейты барьера', () =>
  withWorker(async (worker, host) => {
    const { jobId } = await worker.request('template.instantiate', {
      source: 'library',
      projectPath: null,
      templateId: 'demo',
      objective: 'цель X',
      baseBranch: null,
      worktreeName: 'demo-wt',
      agent: ''
    })
    let job = null as null | { status: string; runId: string | null; error: string | null }
    for (let i = 0; i < 60; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      job = (await worker.request('job.get', { jobId })).job
      if (job && job.status !== 'running') break
    }
    assert.ok(job, 'job должен записаться')
    assert.ok(job, 'job записан')
    assert.equal(job!.status, 'done', job!.error ?? '')
    // The failover chain from the specialist lands in the run config.
    const auto = (host.data().storage['auto.run_2'] ?? {}) as {
      tasks?: Record<string, { fallback?: string[]; agent?: string; stepId?: string }>
    }
    const testerTasks = Object.values(auto.tasks ?? {}).filter((cfg) => cfg.stepId?.startsWith('test-'))
    assert.equal(testerTasks.length, 2, 'test-api и test-ui в конфиге')
    for (const cfg of testerTasks) assert.deepEqual(cfg.fallback, ['zcode', 'kimi'], `fallback ${cfg.stepId}`)
    assert.equal(job.runId, 'run_2')
    const commands = spawned()
    // plan, research(optional), review, test-api, test-ui, commit — все материализуются.
    assert.equal(commands.filter((c) => c.includes('task-create') && c.includes('--from')).length, 6, 'все юниты (после retry с --from)')
    assert.ok(commands.some((c) => c.includes('gate-create') && c.includes('--from')), 'гейт commit создан')
    const specWrite = commands.find((c) => c.includes('base64 -d'))
    assert.ok(specWrite, 'спека пишется через base64')
  }))

test('settings.save нормализует и пишет настройки; bridge.reset чистит handle', () =>
  withWorker(async (worker, host) => {
    const saved = await worker.request('settings.save', {
      libraryDir: '  ',
      refreshMs: 500,
      defaultAgent: '  codex '
    })
    assert.equal(saved.libraryDir, '', 'пустой путь = встроенная библиотека, а не домашний каталог автора')
    assert.equal(saved.libraryBundled, true)
    assert.equal(saved.libraryResolved, BUNDLED)
    assert.equal(saved.refreshMs, 2000, 'интервал зажат снизу')
    assert.equal(saved.defaultAgent, 'codex', 'агент обрезан')
    assert.deepEqual(host.data().settings, { libraryDir: '', refreshMs: 2000, defaultAgent: 'codex' })
    const read = await worker.request('settings.get')
    assert.equal(read.refreshMs, 2000)
    // Мост одноразовый: сброс просто чистит кэш воркспейсов, лишнего состояния нет.
    await worker.request('bridge.reset')
    const info = await worker.request('bridge.info')
    assert.equal(info.terminalId, null)
  }))

test('свежая машина: без своего каталога читается встроенная библиотека плагина — и писать в неё нельзя', () =>
  withWorker(async (worker) => {
    const got = await worker.request('settings.get')
    assert.equal(got.libraryBundled, true, 'свой каталог не задан')
    assert.equal(got.libraryResolved, BUNDLED, 'шаблоны — из папки плагина: она приезжает с установкой')
    assert.equal(got.libraryMissing, null, 'ничего не вписано — предупреждать не о чем')
    const listed = await worker.request('template.list', { source: 'library', projectPath: null })
    assert.equal(listed.templates[0].sourcePath, BUNDLED, 'библиотека не пуста')
    // «↳ в библиотеку» и удаление — отказ с объяснением: обновление подменяет папку плагина.
    await assert.rejects(
      () => worker.request('template.copy', { from: 'project', to: 'library', templateId: 'demo', fromProjectPath: PROJECT, toProjectPath: null }),
      /встроенная библиотека плагина — только для чтения.*Укажи свой каталог в Настройках/
    )
    await assert.rejects(() => worker.request('template.delete', { file: 'demo.workflow.yaml' }), /только для чтения/)
    assert.ok(!spawned().some((c) => /(^|[;&( ])(cp|rm|mkdir)( |$)/.test(c)), 'во встроенную библиотеку ничего не записано')
  }))

test('вписанного каталога нет на диске — работает встроенная, Настройки называют пропажу', () =>
  withWorker(async (worker) => {
    // До этого исправления (0.4.2 и старше) пустое поле сохранялось путём из домашнего каталога автора.
    const got = await worker.request('settings.get')
    assert.equal(got.libraryDir, '~/orca-plugins/workflow-view/workflows', 'вписанное на месте')
    assert.equal(got.libraryBundled, true, 'каталога нет — читается встроенная, а не пустой список')
    assert.equal(got.libraryResolved, BUNDLED)
    assert.equal(got.libraryMissing, `${homedir()}/orca-plugins/workflow-view/workflows`)
  }, { settings: { libraryDir: '~/orca-plugins/workflow-view/workflows' } }))

test('свой каталог существует — библиотека из него, читать и писать можно', () =>
  withWorker(async (worker) => {
    const got = await worker.request('settings.get')
    assert.equal(got.libraryBundled, false)
    assert.equal(got.libraryResolved, OWN)
    assert.equal(got.libraryMissing, null)
    await worker.request('template.copy', { from: 'project', to: 'library', templateId: 'demo', fromProjectPath: PROJECT, toProjectPath: null })
    assert.ok(spawned().some((c) => c.includes('cp ') && c.includes(OWN)), 'шаблон скопирован в свой каталог')
    assert.ok(!spawned().some((c) => c.includes(BUNDLED)), 'встроенную библиотеку не трогали')
    const listed = await worker.request('template.list', { source: 'library', projectPath: null })
    assert.equal(listed.templates[0].sourcePath, OWN, 'своя библиотека читается')
  }, { settings: { libraryDir: '~/my-templates/workflows' }, library: { own: [OWN] } }))

test('settings.save создаёт новый каталог: путь, которого ещё не было, сразу включает свою библиотеку', () =>
  withWorker(async (worker, host, ensured) => {
    const saved = await worker.request('settings.save', { libraryDir: '~/my-templates/workflows', refreshMs: 10000, defaultAgent: 'claude' })
    assert.deepEqual(ensured, [OWN], 'каталог создан при сохранении')
    assert.equal(saved.libraryBundled, false)
    assert.equal(saved.libraryResolved, OWN)
    assert.equal(host.data().settings.libraryDir, '~/my-templates/workflows')
    // Пустое поле возвращает встроенную.
    const back = await worker.request('settings.save', { libraryDir: '', refreshMs: 10000, defaultAgent: 'claude' })
    assert.equal(back.libraryBundled, true)
    assert.equal(back.libraryResolved, BUNDLED)
  }))

test('проект без своих карточек: воркеров даёт встроенная библиотека — ран поднимается', () =>
  withWorker(async (worker) => {
    const listed = await worker.request('template.list', { source: 'project', projectPath: PROJECT })
    const tpl = listed.templates.find((t) => t.id === 'demo')
    assert.deepEqual([...(tpl.missingWorkers ?? [])], [], 'в проекте нет ни одной карточки — хватило встроенных')
    assert.deepEqual([...(tpl.libraryWorkers ?? [])].sort(), ['committer', 'planner', 'researcher', 'reviewer', 'tester'], 'подмена видна: панель назовёт воркеров из библиотеки')
    const { jobId } = await worker.request('template.instantiate', {
      source: 'project', projectPath: PROJECT, templateId: 'demo',
      objective: 'цель Y', baseBranch: null, worktreeName: 'no-cards-wt', agent: ''
    })
    let job: any = null
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 50))
      job = (await worker.request('job.get', { jobId })).job
      if (job && job.status !== 'running') break
    }
    assert.equal(job.status, 'done', job.error ?? '')
  }, { projectLacks: ['planner', 'researcher', 'reviewer', 'tester', 'committer'] }))

test('нет ни своих карточек, ни встроенной библиотеки — честное «нет карточек» до создания рана', () =>
  withWorker(async (worker) => {
    const listed = await worker.request('template.list', { source: 'project', projectPath: PROJECT })
    const tpl = listed.templates.find((t) => t.id === 'demo')
    assert.ok((tpl.missingWorkers ?? []).includes('planner'), 'брать карточку неоткуда — шаг назван')
  }, { projectLacks: ['planner'], library: { bundled: false } }))

test('templates.updated разбирает YAML редактора без моста', () =>
  withWorker(async (worker) => {
    const answer = await worker.request('templates.updated', {
      projectPath: '/x/biz.erp',
      yaml: 'id: feature-dev\ntitle: Фича\nsteps:\n  - { id: plan, worker: planner }\n  - { id: dev, worker: coder, fallback: [zcode] }\n'
    })
    assert.equal(answer.template.id, 'feature-dev')
    assert.equal(answer.template.error, null)
    assert.equal(answer.template.steps.length, 2)
    assert.deepEqual(answer.template.steps[1].fallback, ['zcode'])
    const broken = await worker.request('templates.updated', { projectPath: '/x/biz.erp', yaml: 'steps: []\n' })
    assert.ok(broken.template.error, 'ошибка парсинга честно видна')
  }))

test('новый ран поднимает координатора-агента, автопилот не вмешивается', () =>
  withWorker(async (worker, host) => {
    const { jobId } = await worker.request('template.instantiate', {
      source: 'library', projectPath: null, templateId: 'demo',
      objective: 'цель Y', baseBranch: null, worktreeName: 'demo-wt', agent: ''
    })
    let job = null
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 50))
      job = (await worker.request('job.get', { jobId })).job
      if (job && job.status !== 'running') break
    }
    assert.ok(job, 'job записан')
    assert.equal(job!.status, 'done', job!.error ?? '')
    const launches = spawned().filter((c) => c.includes('orca agent launch'))
    assert.equal(launches.length, 1, 'сессия координатора запущена через CLI agent launch')
    // Промт запуска — короткий указатель на файл брифа: Орка несёт его в команде запуска и не
    // вставляет в терминал (вставка большого брифа попадала в агента до загрузки моделей).
    const promptOf = (command: string): string => (command.match(/--prompt '([^']*)'/) || [])[1] ?? ''
    assert.ok(promptOf(launches[0]).includes('coordinator-brief.run_2.md'), 'промт запуска указывает на файл брифа: ' + promptOf(launches[0]))
    assert.ok(new TextEncoder().encode(promptOf(launches[0])).length < 300, 'промт запуска короткий — влезает в команду')
    assert.ok(!/['\n]/.test(promptOf(launches[0])), 'без кавычек и переводов строк — годится аргументом команды')
    const brief = briefOf(briefWrites('run_2')[0] ?? '')
    assert.ok(brief.includes('run-use'), 'бриф велит привязаться к рану')
    assert.ok(brief.includes('Флоу'), 'в брифе есть флоу')
    const auto = (host.data().storage['auto.run_2'] ?? {}) as { driver?: string; coordinatorTerminal?: string }
    assert.equal(auto.driver, 'coordinator')
    assert.ok(auto.coordinatorTerminal, 'терминал координатора записан')
  }))

/** Ответ `orca agent launch` в форме Orca ≥ 1.4.287: хендл в outcome.handle. */
const LAUNCH = (handle: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ ok: true, result: { outcome: { kind: 'terminal', handle }, ...extra } })
const TERMINALS = (rows: Array<Record<string, unknown>>): string => JSON.stringify({ ok: true, result: { terminals: rows } })
const autoOf = (host: MockHost): { coordinatorTerminal?: string } => (host.data().storage['auto.run_2'] ?? {}) as { coordinatorTerminal?: string }

test('запуск координатора: хендл из outcome.handle; доставленный промт — сверки терминала нет', () =>
  raiseDemo(async ({ host }) => {
    assert.equal(autoOf(host).coordinatorTerminal, 'term_ag', 'хендл записан (форма ответа Orca ≥ 1.4.287)')
    assert.ok(!spawned().some((c) => c.includes('orca terminal list')), 'доставку подтвердил ответ запуска — терминал не разглядываем')
    assert.ok(!spawned().some((c) => c.includes('orca terminal close')), 'ничего не закрывали')
  }, { launchAnswers: [LAUNCH('term_ag', { prompt: { delivery: 'submit', outcome: 'handed-to-terminal' } })] }))

test('запуск координатора: агент, не переименовывающий вкладку (antigravity), остаётся жить', () =>
  raiseDemo(async ({ host }) => {
    assert.equal(autoOf(host).coordinatorTerminal, 'term_ag')
    assert.equal(spawned().filter((c) => c.includes('orca agent launch')).length, 1, 'без перезапуска')
    assert.ok(!spawned().some((c) => c.includes('orca terminal close')), 'живую сессию не закрыли: Орка привязала терминал к агенту (agentIdentity)')
  }, {
    launchAnswers: [LAUNCH('term_ag')],
    terminals: TERMINALS([{ handle: 'term_ag', title: 'Terminal 2', agentIdentity: 'antigravity' }])
  }))

test('запуск координатора: старая Орка без agentIdentity — заголовок с именем агента проходит', () =>
  raiseDemo(async ({ host }) => {
    assert.equal(autoOf(host).coordinatorTerminal, 't_old')
    assert.ok(!spawned().some((c) => c.includes('orca terminal close')), 'не закрывали')
  }, {
    launchAnswers: ['{"ok":true,"result":{"terminal":{"handle":"t_old"}}}'],
    terminals: TERMINALS([{ handle: 't_old', title: 'Claude Code' }])
  }))

test('запуск координатора: промт упал в голый шелл — закрыть, повторить, записать второй терминал', () =>
  raiseDemo(async ({ host }) => {
    assert.equal(autoOf(host).coordinatorTerminal, 'term_ok')
    assert.equal(spawned().filter((c) => c.includes('orca agent launch')).length, 2, 'две попытки')
    assert.equal(spawned().filter((c) => c.includes('orca terminal close --terminal term_shell')).length, 1, 'пустой шелл закрыт один раз')
  }, {
    launchAnswers: [LAUNCH('term_shell'), LAUNCH('term_ok', { prompt: { outcome: 'handed-to-terminal' } })],
    terminals: TERMINALS([{ handle: 'term_shell', title: 'Terminal 3' }])
  }))

test('запуск координатора: два голых шелла подряд — ран готов, совет называет агента карточки', () =>
  raiseDemo(async ({ job }) => {
    // Ран и задачи уже созданы — джоба завершается, а в ошибке сказано, как поднять водителя вручную.
    assert.equal(job.status, 'done')
    assert.ok(String(job.error).includes('координатор не поднялся: агент координатора не поднялся через CLI (2 попытки)'), job.error)
    assert.ok(String(job.error).includes('открой antigravity в ворктри рана'), 'совет — про агента карточки, не про claude')
    assert.ok(spawned().every((c) => !c.includes('orca agent launch') || c.includes("--agent 'antigravity'")), 'запускали того же агента')
  }, {
    workers: { 'coordinator-demo': 'agent: antigravity\nprompt: |\n  FLOW-RULE\n' },
    launchAnswers: [LAUNCH('term_shell'), LAUNCH('term_shell')],
    terminals: TERMINALS([{ handle: 'term_shell', title: '' }])
  }))

/** Поднимает демо-ран из библиотеки на заданных карточках (поверх базовых), ждёт окончания job. */
function raiseDemo(
  fn: (r: { job: any; worker: Awaited<ReturnType<typeof mountWorker>>; host: MockHost }) => Promise<void>,
  scene: { workers?: Record<string, string>; dropWorkers?: string[]; worktreeName?: string; launchAnswers?: string[]; terminals?: string; agent?: string; raiseModel?: string; raiseEffort?: string; settings?: Record<string, unknown>; catalogRows?: string; installedAgents?: string; launchRefusal?: string; screens?: string; projectWorkerFiles?: Record<string, string>; orphanStat?: string; agentList?: string; noTerminals?: boolean; workspaceId?: string | null; projects?: unknown[]; projectTemplates?: Record<string, string> } = {}
): Promise<void> {
  return withWorker(async (worker, host) => {
    // agent '' — форма не тронута: координатор по карточке (так шлёт панель с вариантом «по карточке»).
    const { jobId } = await worker.request('template.instantiate', {
      source: 'library', projectPath: null, templateId: 'demo',
      objective: 'цель Y', baseBranch: null, worktreeName: scene.worktreeName ?? 'demo-wt', agent: scene.agent ?? '',
      raiseModel: scene.raiseModel ?? '',
      raiseEffort: scene.raiseEffort ?? ''
    })
    let job = null
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 50))
      job = (await worker.request('job.get', { jobId })).job
      if (job && job.status !== 'running') break
    }
    await fn({ job, worker, host })
  }, scene)
}

/** Текст брифа из команды его записи в ворктри (`echo <base64> | base64 -d > …/coordinator-brief.<runId>.md`). */
function briefOf(command: string): string {
  const match = command.match(/echo '([A-Za-z0-9+/=]+)' \| base64 -d/)
  return match ? new TextDecoder().decode(Uint8Array.from(atob(match[1]), (c) => c.charCodeAt(0))) : ''
}

const GENERAL_COORDINATOR = 'agent: claude\nmodel: opus\neffort: xhigh\nprompt: |\n  GENERAL-CARD-RULE\n'

test('coordinatorLaunch: явный выбор в форме сильнее карточки координатора', () => {
  const card = { agent: 'claude', model: 'opus', effort: 'xhigh' }
  assert.deepEqual(main.coordinatorLaunch(card, '', '', '', 'codex'), { agent: 'claude', model: 'opus', effort: 'xhigh', source: 'card' }, 'форма не тронута — карточка целиком')
  assert.deepEqual(main.coordinatorLaunch(card, 'antigravity', 'gemini-4-neon', '', 'codex'), { agent: 'antigravity', model: 'gemini-4-neon', effort: null, source: 'form' }, 'агент и модель из формы; effort карточки к ним не приделываем')
  assert.deepEqual(main.coordinatorLaunch(card, 'antigravity', '', '', 'codex'), { agent: 'antigravity', model: null, effort: null, source: 'form' }, 'агент из формы — модель своя у агента')
  assert.deepEqual(main.coordinatorLaunch(card, 'claude', '', '', 'codex'), { agent: 'claude', model: null, effort: null, source: 'form' }, 'явный агент значит «модель агента», даже если агент совпал с карточкой')
  assert.deepEqual(main.coordinatorLaunch(card, 'claude', 'sonnet', '', 'codex'), { agent: 'claude', model: 'sonnet', effort: null, source: 'form' }, 'своя модель — без effort карточки')
  assert.deepEqual(main.coordinatorLaunch(card, 'claude', 'opus', '', 'codex'), { agent: 'claude', model: 'opus', effort: 'xhigh', source: 'form' }, 'та же пара агент + модель — effort карточки подходит')
  assert.deepEqual(main.coordinatorLaunch(undefined, '', '', '', 'codex'), { agent: 'codex', model: null, effort: null, source: 'default' }, 'ни карточки, ни выбора — агент по умолчанию из настроек')
  assert.deepEqual(main.coordinatorLaunch({ agent: 'codex', model: null, effort: 'high' }, '', '', '', 'claude'), { agent: 'codex', model: null, effort: null, source: 'card' }, 'effort без модели не едет')
  assert.deepEqual(main.coordinatorLaunch(card, 'antigravity', 'gemini-4-carbon', 'xhigh', 'codex'), { agent: 'antigravity', model: 'gemini-4-carbon', effort: 'xhigh', source: 'form' }, 'погружение из формы — вместе с моделью из формы')
  assert.deepEqual(main.coordinatorLaunch(card, 'antigravity', '', 'xhigh', 'codex'), { agent: 'antigravity', model: null, effort: null, source: 'form' }, 'без модели усилий нет: Орка не принимает --effort без --model')
  assert.deepEqual(main.coordinatorLaunch(card, 'claude', 'opus', 'low', 'codex'), { agent: 'claude', model: 'opus', effort: 'low', source: 'form' }, 'свой effort побеждает карточный даже при той же паре агент + модель')
})

test('форма сильнее карточки: antigravity + неон в форме — координатор на antigravity, а не claude·opus', () =>
  raiseDemo(async ({ host, worker }) => {
    const launch = spawned().find((c) => c.includes('orca agent launch')) ?? ''
    assert.ok(launch.includes("--agent 'antigravity'"), 'координатор — агент из формы')
    assert.ok(launch.includes("--model 'gemini-4-neon'"), 'модель — из формы')
    assert.ok(!launch.includes('--effort'), 'effort карточки (xhigh для opus) к другому агенту не едет')
    const auto = (host.data().storage['auto.run_2'] ?? {}) as { coordinator?: unknown; tasks: Record<string, { stepId: string; agent: string; model: string | null }> }
    assert.deepEqual(auto.coordinator, { agent: 'antigravity', model: 'gemini-4-neon', effort: null, source: 'form' }, 'записано, кем ведётся ран')
    // Модель из формы — запасная только для шагов ТОГО ЖЕ агента без своей модели.
    assert.equal(Object.values(auto.tasks).find((t) => t.stepId === 'plan')?.model, 'gemini-4-neon', 'шаг на antigravity без модели взял модель формы')
    assert.equal(Object.values(auto.tasks).find((t) => t.stepId === 'review')?.model, null, 'шаг на claude чужую модель не получил')
    const snap = await worker.request('state.get', { runId: 'run_2' })
    assert.deepEqual(snap.pilot?.coordinator, { agent: 'antigravity', model: 'gemini-4-neon', effort: null, source: 'form' }, 'панель видит в ране, кем он ведётся')
  }, {
    workers: { coordinator: GENERAL_COORDINATOR, planner: 'agent: antigravity\nspec: PLAN SPEC\n' },
    agent: 'antigravity', raiseModel: 'gemini-4-neon'
  }))

test('погружение из формы уходит в запуск координатора — вместе с моделью из формы', () =>
  raiseDemo(async ({ host }) => {
    const launch = spawned().find((c) => c.includes('orca agent launch')) ?? ''
    assert.ok(launch.includes("--model 'opus' --effort 'xhigh'"), 'модель и погружение из формы')
    const auto = (host.data().storage['auto.run_2'] ?? {}) as { coordinator?: { effort?: string } }
    assert.equal(auto.coordinator?.effort, 'xhigh', 'записано, с каким погружением запущен координатор')
  }, { workers: { coordinator: GENERAL_COORDINATOR }, agent: 'claude', raiseModel: 'opus', raiseEffort: 'xhigh' }))

/** Каталог, где известны уровни погружения (как в Орке ≥ 1.4.287): у carbon нет xhigh. */
const EFFORT_CATALOG = z1row({ agent: 'antigravity', discovered: { models: [
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] }
] } })

test('погружение, которого модель не поддерживает, — отказ до создания рана, с доступными уровнями', () =>
  raiseDemo(async ({ job }) => {
    assert.equal(job.status, 'failed')
    assert.ok(String(job.error).includes('Орка не принимает погружение «xhigh» для агента «antigravity» — доступны: low, medium, high'), job.error)
    assert.equal(spawned().filter((c) => c.includes('run-create')).length, 0, 'рана без водителя не осталось')
  }, { catalogRows: EFFORT_CATALOG, installedAgents: INSTALLED_AGENTS, agent: 'antigravity', raiseModel: 'gemini-4-carbon', raiseEffort: 'xhigh' }))

test('то же по карточке: карточка с неподдерживаемым погружением останавливает подъём до run-create', () =>
  raiseDemo(async ({ job }) => {
    assert.equal(job.status, 'failed')
    assert.ok(String(job.error).includes('не принимает погружение «xhigh»'), job.error)
    assert.equal(spawned().filter((c) => c.includes('run-create')).length, 0, 'ран не создан')
  }, { catalogRows: EFFORT_CATALOG, installedAgents: INSTALLED_AGENTS, workers: { coordinator: 'agent: antigravity\nmodel: gemini-4-carbon\neffort: xhigh\n' } }))

test('каталог моделей приписывает gemini-4-neon xhigh, а Орка при запуске его отклоняет — верим Орке, отказ до run-create', () =>
  raiseDemo(async ({ job }) => {
    assert.equal(job.status, 'failed')
    assert.ok(String(job.error).includes('Орка не принимает погружение «xhigh» для агента «antigravity»'), job.error)
    assert.equal(spawned().filter((c) => c.includes('run-create')).length, 0, 'ран не создан')
  }, { catalogRows: EFFORT_CATALOG, installedAgents: INSTALLED_AGENTS, agent: 'antigravity', raiseModel: 'gemini-4-neon', raiseEffort: 'xhigh' }))

test('поддерживаемое погружение уходит в запуск: antigravity + neon + high', () =>
  raiseDemo(async ({ host }) => {
    const launch = spawned().find((c) => c.includes('orca agent launch')) ?? ''
    assert.ok(launch.includes("--model 'gemini-4-neon' --effort 'high'"), 'модель и погружение из формы')
    const auto = (host.data().storage['auto.run_2'] ?? {}) as { coordinator?: { effort?: string } }
    assert.equal(auto.coordinator?.effort, 'high')
  }, { catalogRows: EFFORT_CATALOG, installedAgents: INSTALLED_AGENTS, agent: 'antigravity', raiseModel: 'gemini-4-neon', raiseEffort: 'high' }))

test('Орка отказала в запуске — ран сворачивается, в ошибке её слова без команды с брифом', () =>
  raiseDemo(async ({ job, worker, host }) => {
    assert.equal(job.status, 'failed')
    assert.ok(String(job.error).includes('Орка не запустила координатора: Agent kimi model x does not support effort xhigh.'), job.error)
    assert.ok(!String(job.error).includes('Ты координатор рана'), 'бриф не тащим в ошибку')
    assert.ok(spawned().some((c) => c.includes("DELETE FROM runs WHERE id = 'run_2';")), 'записи рана удалены')
    assert.ok(spawned().some((c) => c.includes('coordinator-brief.run_2.md') && c.includes('rm -f')), 'файл брифа несуществующего рана удалён')
    assert.equal(host.data().storage['auto.run_2'], undefined, 'мета плагина чиста')
    const runs = await worker.request('runs.list')
    assert.equal(runs.runs.some((r) => r.runId === 'run_2'), false, 'рана нет в списке')
  }, { launchRefusal: 'Agent kimi model x does not support effort xhigh.', agent: 'claude' }))

test('бриф не записался в ворктри — ран сворачивается: без файла координатору нечего читать', () =>
  withWorker(async (worker, host) => {
    const fail = true // запись брифа падает (файловая система только для чтения)
    const pick = spawnHooks.exec as unknown as (command: string, timeout: number) => Promise<string>
    spawnHooks.exec = async (command, timeout) => {
      if (fail && command.includes('coordinator-brief.') && command.includes('base64 -d >')) throw new Error('read-only file system')
      return pick(command, timeout)
    }
    const { jobId } = await worker.request('template.instantiate', {
      source: 'library', projectPath: null, templateId: 'demo',
      objective: 'цель', baseBranch: null, worktreeName: 'demo-wt', agent: ''
    })
    let job: any = null
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 50))
      job = (await worker.request('job.get', { jobId })).job
      if (job && job.status !== 'running') break
    }
    assert.equal(job.status, 'failed')
    assert.ok(String(job.error).includes('бриф координатора не записан в ворктри рана'), job.error)
    assert.ok(!spawned().some((c) => c.includes('orca agent launch')), 'координатора не запускали')
    assert.ok(spawned().some((c) => c.includes("DELETE FROM runs WHERE id = 'run_2';")), 'ран свёрнут')
    assert.equal(host.data().storage['auto.run_2'], undefined, 'мета плагина чиста')
  }))

test('агент в терминале принял промт, но не смог начать — подъём говорит об этом, а не молчит', () =>
  raiseDemo(async ({ job }) => {
    assert.equal(job.status, 'done')
    assert.ok(String(job.error).includes('не смог начать («failed to construct executor»)') && String(job.error).includes('coordinator-brief.run_2.md'), job.error)
  }, {
    launchAnswers: [LAUNCH('term_ag', { prompt: { outcome: 'handed-to-terminal' } })],
    screens: JSON.stringify({ ok: true, result: { terminal: { tail: ['> Ты координатор рана…', '⚠ failed to construct executor: plan model not specified; you must specify a valid model'] } } })
  }))

test('помощник моста, записанный движком координатором после прямого действия, координатором не считается', () => {
  let engineCoords = ''
  return withWorker(async (worker) => {
    // Ран без координатора: панель действует напрямую — помощник делает run-use и движок записывает его.
    await worker.request('task.retry', { runId: 'run_1', taskId: 'task_a' })
    const helper = (await worker.request('bridge.info')).terminalId
    assert.ok(helper, 'помощник создан')
    engineCoords = `run_1|${helper}|||1`
    const runs = await worker.request('runs.list')
    const run = runs.runs.find((r) => r.runId === 'run_1') as { hasCoordinator: boolean; coordinatorTerminal: string | null } | undefined
    assert.ok(run, 'ран в списке')
    assert.equal(run.hasCoordinator, false, 'ран без водителя так и показан')
    assert.equal(run.coordinatorTerminal, null, 'хендл помощника не отдаётся как координатор')
    // Второе действие над тем же раном — снова прямое, а не письмо в спящий терминал-помощник.
    const again = await worker.request('task.retry', { runId: 'run_1', taskId: 'task_a' })
    assert.equal(again.by, 'panel', 'панель действует сама')
    assert.ok(!spawned().some((c) => c.includes('orchestration send')), 'письма в помощник не ушло')
  }, { coordinators: () => engineCoords })
})

test('координатор упал не по вине аргументов — ран остаётся, с советом поднять водителя вручную', () =>
  raiseDemo(async ({ job }) => {
    assert.equal(job.status, 'done')
    assert.ok(String(job.error).includes('Ран готов, водитель поднимается вручную'), job.error)
  }, { launchAnswers: [LAUNCH('term_shell'), LAUNCH('term_shell')], terminals: TERMINALS([{ handle: 'term_shell', title: '' }]) }))

test('агент, не установленный в Орке, — отказ до создания рана со списком доступных', () =>
  raiseDemo(async ({ job }) => {
    assert.equal(job.status, 'failed')
    assert.ok(String(job.error).includes('агент «kimi» не установлен в Орке — доступны: claude, antigravity'), job.error)
    assert.equal(spawned().filter((c) => c.includes('run-create')).length, 0, 'ран не создан')
  }, { installedAgents: INSTALLED_AGENTS, agent: 'kimi' }))

test('явный агент без модели — координатор на модели агента по умолчанию, не на карточной', () =>
  raiseDemo(async () => {
    const launch = spawned().find((c) => c.includes('orca agent launch')) ?? ''
    assert.ok(launch.includes("--agent 'claude'") && !launch.includes('--model') && !launch.includes('--effort'), 'агент выбран явно — модель и effort карточки не подставляются')
  }, { workers: { coordinator: GENERAL_COORDINATOR }, agent: 'claude' }))

test('нет карточки и выбора — координатор на агенте по умолчанию из настроек', () =>
  raiseDemo(async () => {
    const launch = spawned().find((c) => c.includes('orca agent launch')) ?? ''
    assert.ok(launch.includes("--agent 'codex'"), 'агент по умолчанию из настроек плагина')
  }, { dropWorkers: ['coordinator'], settings: { defaultAgent: 'codex' } }))

test('template.list отдаёт карточку координатора шаблона — панель подписывает ею «по карточке»', () =>
  withWorker(async (worker) => {
    const listed = await worker.request('template.list', { source: 'library', projectPath: null })
    const card = listed.templates.find((t) => t.id === 'demo')?.coordinator
    assert.deepEqual({ slug: card?.slug, agent: card?.agent, model: card?.model, effort: card?.effort, origin: card?.origin }, { slug: 'coordinator-demo', agent: 'codex', model: 'gpt-5', effort: 'high', origin: 'library' }, 'активная карточка — своя для флоу, с происхождением')
    assert.equal(listed.templates.find((t) => t.id === 'demo')?.coordinatorGeneral?.slug, 'coordinator', 'общая карточка — отдельным полем')
  }, { workers: { coordinator: GENERAL_COORDINATOR, 'coordinator-demo': 'agent: codex\nmodel: gpt-5\neffort: high\n' } }))

const ROOT_CARD = 'agent: antigravity\nmodel: gemini-4-neon\nspec: ROOT\n'
const NESTED_CARD = 'agent: claude\nmodel: sonnet\nspec: NESTED\n'
const DUPLICATES = {
  'web-searcher': ROOT_CARD, 'plan/web-searcher': NESTED_CARD, // w > p: раньше корневой проигрывал
  'docs-researcher': ROOT_CARD, 'plan/docs-researcher': NESTED_CARD, // d < p: корневой выигрывал случайно
  'plan/planner': 'agent: claude\nspec: PLAN\n' // вложенная без одноимённой корневой — действует
}

test('одноимённые карточки: корневая побеждает независимо от алфавита папок; вложенная затемнена; у карточки её файл', () =>
  withWorker(async (worker) => {
    const by = Object.fromEntries((await worker.request('workers.list', { projectPath: PROJECT })).workers.map((w) => [w.slug, w]))
    assert.deepEqual([by['web-searcher'].agent, by['web-searcher'].spec, by['web-searcher'].file], ['antigravity', 'ROOT', 'web-searcher.yaml'], 'корневой web-searcher.yaml побеждает plan/web-searcher.yaml')
    assert.deepEqual([by['docs-researcher'].agent, by['docs-researcher'].file], ['antigravity', 'docs-researcher.yaml'], 'и здесь корневой — уже не по алфавиту, а по правилу')
    assert.deepEqual([by['planner'].agent, by['planner'].file], ['claude', 'plan/planner.yaml'], 'вложенная карточка без одноимённой корневой действует; имя — плоское')
    const smart = await worker.request('workers.listSmart', { slugs: [] })
    assert.deepEqual(smart.shadowed, [
      { file: 'plan/docs-researcher.yaml', by: 'docs-researcher.yaml' },
      { file: 'plan/web-searcher.yaml', by: 'web-searcher.yaml' }
    ], 'проигравшие файлы названы — редактор скажет, что они не действуют')
  }, { projectWorkerFiles: DUPLICATES }))

// ---- папка воркеров флоу (`workers` в шаблоне): два флоу с одними слагами — разные карточки -------------
// Так живут «Ресёрч на gemini» (общие карточки в корне .orca/workers) и «Ресёрч на claude» (те же
// слаги, карточки в папке research): без папки оба флоу получали общие карточки.
const FLOW_CARDS = {
  'docs-researcher': 'agent: antigravity\nmodel: gemini-4-neon\neffort: high\nspec: GEMINI DOCS\n',
  'research-synthesizer': 'agent: antigravity\nmodel: gemini-4-neon\nspec: GEMINI SYNTH\n',
  'research/docs-researcher': 'agent: claude\nmodel: sonnet\nspec: CLAUDE DOCS\n'
}
const T_COMMON = 'id: research-gemini\ntitle: Ресёрч на gemini\nsteps:\n  - { id: docs, worker: docs-researcher }\n'
const T_FOLDER = 'id: research\ntitle: Ресёрч на claude\nworkers: research\nsteps:\n  - { id: docs, worker: docs-researcher }\n  - { id: synth, worker: research-synthesizer, deps: [docs] }\n'
const FOLDER_SCENE = { projectWorkerFiles: FLOW_CARDS, projectTemplates: { 'research-gemini.workflow.yaml': T_COMMON, 'research.workflow.yaml': T_FOLDER } }
/** [агент, модель] карточки или шага с этим слагом (у карточки `slug`, у шага — `specialist`). */
type CardLike = Partial<{ slug: string; specialist: string | null; agent: string | null; model: string | null }>
const card = (list: CardLike[], slug: string): Array<string | null> | undefined => {
  const found = list.find((w) => (w.slug ?? w.specialist) === slug)
  return found && [found.agent ?? null, found.model ?? null]
}

/** Поднимает ран из шаблона проекта и ждёт конца джобы. */
async function raiseProjectTemplate(worker: Awaited<ReturnType<typeof mountWorker>>, templateId: string): Promise<any> {
  const { jobId } = await worker.request('template.instantiate', {
    source: 'project', projectPath: PROJECT, templateId, objective: 'цель', baseBranch: null, worktreeName: `wt-${templateId}`, agent: ''
  })
  let job: any = null
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 50))
    job = (await worker.request('job.get', { jobId })).job
    if (job && job.status !== 'running') break
  }
  return job
}

test('папка воркеров флоу: одноимённая карточка из папки заменяет общую; своей нет — работает общая', () =>
  withWorker(async (worker) => {
    const listed = await worker.request('template.list', { source: 'project', projectPath: PROJECT })
    const by = Object.fromEntries(listed.templates.map((t) => [t.id, t]))
    assert.deepEqual([by.research.workers, by.research.workersFolder, card(by.research.steps, 'docs-researcher')], ['research', 'research', ['claude', 'sonnet']], 'флоу с папкой берёт карточку из неё')
    assert.deepEqual([by.research['steps'][0].spec, by['research-gemini'].workersFolder], ['CLAUDE DOCS', null], 'спека — из карточки папки; у флоу без своей папки — ничего не подменено')
    assert.deepEqual(card(by.research.steps, 'research-synthesizer'), ['antigravity', 'gemini-4-neon'], 'в папке своей карточки нет — общая')
    assert.deepEqual([by['research-gemini'].workers, card(by['research-gemini'].steps, 'docs-researcher')], [null, ['antigravity', 'gemini-4-neon']], 'флоу без папки — общая, как раньше')
    assert.deepEqual(by.research.missingWorkers, [])
  }, FOLDER_SCENE))

test('ран флоу с папкой поднимается на карточках из папки: задачи, бриф и ↻ бриф несут их агента и модель', () =>
  withWorker(async (worker, host) => {
    const job = await raiseProjectTemplate(worker, 'research')
    assert.equal(job.status, 'done', job.error ?? '')
    const auto = host.data().storage[`auto.${job.runId}`] as { tasks: Record<string, { stepId: string; agent: string; model: string | null; effort: string | null }> }
    const docs = Object.values(auto.tasks).find((t) => t.stepId === 'docs')
    assert.deepEqual(docs && [docs.agent, docs.model, docs.effort], ['claude', 'sonnet', null], 'задаче шага — агент и модель карточки из папки')
    const synth = Object.values(auto.tasks).find((t) => t.stepId === 'synth')
    assert.deepEqual(synth && [synth.agent, synth.model], ['antigravity', 'gemini-4-neon'], 'шаг без карточки в папке — общая')
    const brief = briefOf(briefWrites(job.runId)[0] ?? '')
    assert.ok(brief.includes("запуск воркера: --agent 'claude' --model 'sonnet'"), `бриф велит запустить воркера карточкой из папки\n${brief}`)
    assert.ok(brief.includes("запуск воркера: --agent 'antigravity' --model 'gemini-4-neon'"), 'а шаг без своей карточки — общей')
    await worker.request('run.brief.refresh', { runId: job.runId })
    assert.ok(briefOf(briefWrites(job.runId).at(-1) ?? '').includes("запуск воркера: --agent 'claude' --model 'sonnet'"), 'пересобранный бриф — с той же карточкой')
  }, FOLDER_SCENE))

test('флоу без папки поднимается на общих карточках — как до появления поля', () =>
  withWorker(async (worker, host) => {
    const job = await raiseProjectTemplate(worker, 'research-gemini')
    assert.equal(job.status, 'done', job.error ?? '')
    const auto = host.data().storage[`auto.${job.runId}`] as { tasks: Record<string, { stepId: string; agent: string; model: string | null }> }
    assert.deepEqual(card(Object.values(auto.tasks).map((t) => ({ ...t, slug: t.stepId })), 'docs'), ['antigravity', 'gemini-4-neon'])
  }, FOLDER_SCENE))

test('редактору карточки приходят с учётом папки флоу, и карточка папки — не «затемнена»', () =>
  withWorker(async (worker) => {
    const flat = await worker.request('workers.listSmart', { slugs: ['docs-researcher'] })
    assert.deepEqual([card(flat.workers, 'docs-researcher'), flat.workers.find((w) => w.slug === 'docs-researcher')?.file, flat.shadowed], [['antigravity', 'gemini-4-neon'], 'docs-researcher.yaml', [{ file: 'research/docs-researcher.yaml', by: 'docs-researcher.yaml' }]], 'без папки — общая, карточка папки затемнена')
    const bound = await worker.request('workers.listSmart', { slugs: ['docs-researcher'], workers: 'research' })
    assert.deepEqual([card(bound.workers, 'docs-researcher'), bound.workers.find((w) => w.slug === 'docs-researcher')?.file, bound.shadowed], [['claude', 'sonnet'], 'research/docs-researcher.yaml', []], 'с папкой — карточка из неё, и она действует')
    const other = await worker.request('workers.listSmart', { slugs: ['docs-researcher'], workers: 'no-such-folder' })
    assert.deepEqual(card(other.workers, 'docs-researcher'), ['antigravity', 'gemini-4-neon'], 'пустая папка — общие карточки')
  }, FOLDER_SCENE))

const T_BY_ID = T_FOLDER.replace('workers: research\n', '') // папка не задана — действует умолчание: папка названа id шаблона

test('по умолчанию папка карточек названа id шаблона — поле workers не нужно', () =>
  withWorker(async (worker, host) => {
    const listed = await worker.request('template.list', { source: 'project', projectPath: PROJECT })
    const found = listed.templates.find((x) => x.id === 'research')
    assert.ok(found, 'шаблон research есть в списке проекта')
    const t = found!
    assert.deepEqual([t.workers, t.workersFolder, card(t.steps, 'docs-researcher'), card(t.steps, 'research-synthesizer')], [null, 'research', ['claude', 'sonnet'], ['antigravity', 'gemini-4-neon']], 'шаблон research смотрит в research/ сам; шага без своей карточки это не касается')
    const job = await raiseProjectTemplate(worker, 'research')
    assert.equal(job.status, 'done', job.error ?? '')
    const auto = host.data().storage[`auto.${job.runId}`] as { tasks: Record<string, { stepId: string; agent: string; model: string | null }> }
    assert.deepEqual(card(Object.values(auto.tasks).map((x) => ({ ...x, slug: x.stepId })), 'docs'), ['claude', 'sonnet'], 'ран — на карточке из папки по id')
    assert.ok(briefOf(briefWrites(job.runId)[0] ?? '').includes("запуск воркера: --agent 'claude' --model 'sonnet'"), 'и бриф это велит')
  }, { projectWorkerFiles: FLOW_CARDS, projectTemplates: { 'research.workflow.yaml': T_BY_ID } }))

test('поле workers называет другую папку — оно сильнее папки по id; папки с именем id нет — общие карточки', () =>
  withWorker(async (worker) => {
    const listed = await worker.request('template.list', { source: 'project', projectPath: PROJECT })
    const by = Object.fromEntries(listed.templates.map((x) => [x.id, x]))
    assert.deepEqual([by.research.workers, by.research.workersFolder, card(by.research.steps, 'docs-researcher')], ['plan', 'plan', ['codex', null]], 'явная папка побеждает папку по id')
    assert.deepEqual([by['by-id'].workers, by['by-id'].workersFolder, card(by['by-id'].steps, 'docs-researcher')], [null, null, ['antigravity', 'gemini-4-neon']], 'папки by-id/ нет — работает общая, и превью ничего не приписывает')
  }, {
    projectWorkerFiles: { ...FLOW_CARDS, 'plan/docs-researcher': 'agent: codex\nspec: PLAN DOCS\n' },
    projectTemplates: {
      'research.workflow.yaml': T_FOLDER.replace('workers: research', 'workers: plan'),
      'by-id.workflow.yaml': 'id: by-id\ntitle: T\nsteps:\n  - { id: docs, worker: docs-researcher }\n'
    }
  }))

test('удаление карточки при папке по id: занята карточка папки, одноимённая общая — свободна', () =>
  withWorker(async (worker) => {
    await assert.rejects(
      () => worker.request('workers.delete', { projectPath: PROJECT, slug: 'docs-researcher', file: 'research/docs-researcher.yaml' }),
      /используется шаблоном research\.workflow\.yaml/
    )
    await worker.request('workers.delete', { projectPath: PROJECT, slug: 'docs-researcher', file: 'docs-researcher.yaml' })
    assert.ok(spawned().some((c) => c.includes('rm -f') && c.includes('/.orca/workers/docs-researcher.yaml')), 'общая одноимённая удаляется')
  }, { projectWorkerFiles: FLOW_CARDS, projectTemplates: { 'research.workflow.yaml': T_BY_ID } }))

test('копия шаблона с папкой по id в библиотеку забирает карточки из этой папки — в ту же папку', () =>
  withWorker(async (worker) => {
    await worker.request('template.copy', { from: 'project', to: 'library', templateId: 'research', fromProjectPath: PROJECT, toProjectPath: null })
    const copies = spawned().filter((c) => c.includes('cp ') && c.includes('/.orca/workers/'))
    const libWorkers = OWN.replace(/\/workflows$/, '') + '/workers'
    assert.ok(copies.some((c) => c.includes(`${PROJECT}/.orca/workers/research/docs-researcher.yaml`) && c.includes(`${libWorkers}/research/docs-researcher.yaml`)), `карточка из папки по id — в библиотеку с тем же путём\n${copies.join('\n')}`)
    assert.ok(!copies.some((c) => c.includes(`${PROJECT}/.orca/workers/docs-researcher.yaml`)), 'общую одноимённую не берём')
  }, { projectWorkerFiles: FLOW_CARDS, projectTemplates: { 'research.workflow.yaml': T_BY_ID }, settings: { libraryDir: '~/my-templates/workflows' }, library: { own: [OWN] } }))

// ---- папка ШАГА (по ТЗ): `.orca/workers/<id шага>/` — первая для воркеров этого шага ------------------
// Так разложен biz.erp: plan/, plan-review/, development/, code-review/, tests/, commit/ — папки
// шагов флоу разработки, research/ — папка шага ресёрча. Порядок: папка шага → папка шаблона → общие.
const STEP_CARDS = {
  'docs-researcher': 'agent: antigravity\nmodel: gemini-4-neon\nspec: COMMON\n',
  'plan/docs-researcher': 'agent: claude\nmodel: sonnet\nspec: PLAN\n',
  'research/docs-researcher': 'agent: codex\nmodel: gpt-5\nspec: RESEARCH\n'
}
const T_STEPS = [
  'id: main',
  'title: Разработка',
  'steps:',
  '  - id: plan',
  '    sub:',
  '      - { id: docs, worker: docs-researcher }',
  '  - id: research',
  '    worker: docs-researcher',
  '    deps: [plan]',
  '  - id: other',
  '    worker: docs-researcher',
  '    deps: [research]',
  ''
].join('\n')
const STEP_SCENE = { projectWorkerFiles: STEP_CARDS, projectTemplates: { 'main.workflow.yaml': T_STEPS } }

test('папка шага: воркер шага берётся из `.orca/workers/<id шага>/` — у каждого шага своя карточка, остальное — общие', () =>
  withWorker(async (worker) => {
    const listed = await worker.request('template.list', { source: 'project', projectPath: PROJECT })
    const t = listed.templates.find((x) => x.id === 'main')
    assert.ok(t, 'шаблон main есть')
    const by = Object.fromEntries(t.steps.map((st) => [st.id, st]))
    assert.deepEqual([card(by.plan.sub, 'docs-researcher'), by.plan.sub[0].spec], [['claude', 'sonnet'], 'PLAN'], 'подшаг шага plan — карточка из plan/')
    assert.deepEqual([by.research.agent, by.research.model, by.research.spec], ['codex', 'gpt-5', 'RESEARCH'], 'шаг research — из research/ (папка названа id шага)')
    assert.deepEqual([by.other.agent, by.other.model, by.other.spec], ['antigravity', 'gemini-4-neon', 'COMMON'], 'папки other/ нет — общая')
    assert.deepEqual([t.stepFolders, t.workersFolder], [['plan', 'research'], null], 'названы папки шагов, что заменили карточки; папки шаблона main нет')
    assert.deepEqual(t.missingWorkers, [])
  }, STEP_SCENE))

test('папка шага сильнее папки шаблона: шаг без своей карточки берёт карточку шаблона, затем общую', () =>
  withWorker(async (worker) => {
    const listed = await worker.request('template.list', { source: 'project', projectPath: PROJECT })
    const t = listed.templates.find((x) => x.id === 'research')
    assert.ok(t, 'шаблон research есть')
    const by = Object.fromEntries(t.steps.map((st) => [st.id, st]))
    assert.deepEqual([by.plan.sub[0].agent, by.research.agent], ['claude', 'codex'], 'шаг plan — своя папка (сильнее папки шаблона); шаг research — research/')
    assert.deepEqual([by.other.agent, by.other.spec], ['codex', 'RESEARCH'], 'папки other/ нет — карточка папки шаблона (id research)')
    assert.deepEqual([t.stepFolders, t.workersFolder], [['plan', 'research'], 'research'])
  }, { projectWorkerFiles: STEP_CARDS, projectTemplates: { 'research.workflow.yaml': T_STEPS.replace('id: main', 'id: research') } }))

test('ран: каждому шагу — его карточка (папка шага → папка шаблона → общая); задачи и бриф это несут', () =>
  withWorker(async (worker, host) => {
    const job = await raiseProjectTemplate(worker, 'main')
    assert.equal(job.status, 'done', job.error ?? '')
    const auto = host.data().storage[`auto.${job.runId}`] as { tasks: Record<string, { stepId: string; agent: string; model: string | null }> }
    const of = (id: string) => Object.values(auto.tasks).find((x) => x.stepId === id)
    assert.deepEqual([of('docs')?.agent, of('docs')?.model], ['claude', 'sonnet'], 'подшаг шага plan')
    assert.deepEqual([of('research')?.agent, of('research')?.model], ['codex', 'gpt-5'], 'шаг research')
    assert.deepEqual([of('other')?.agent, of('other')?.model], ['antigravity', 'gemini-4-neon'], 'шаг other — общая')
    const brief = briefOf(briefWrites(job.runId)[0] ?? '')
    assert.ok(brief.includes('• docs — docs-researcher [запуск: --agent \'claude\' --model \'sonnet\']'), `подшаг шага plan — карточка plan/\n${brief}`)
    assert.ok(brief.includes('2. research (воркер docs-researcher; запуск воркера: --agent \'codex\' --model \'gpt-5\''), 'шаг research — карточка research/')
    assert.ok(brief.includes('3. other (воркер docs-researcher; запуск воркера: --agent \'antigravity\' --model \'gemini-4-neon\''), 'шаг other — общая')
  }, STEP_SCENE))

test('редактору отдаются все карточки проекта, включая затемнённые: карточку шага он ищет в папке шага сам', () =>
  withWorker(async (worker) => {
    const answer = await worker.request('workers.listSmart', { slugs: ['docs-researcher'] })
    assert.deepEqual((answer.all ?? []).map((c) => c.file).sort(), ['docs-researcher.yaml', 'plan/docs-researcher.yaml', 'research/docs-researcher.yaml'], 'все три файла одного слага')
    assert.deepEqual(answer.shadowed.map((c) => c.file), ['plan/docs-researcher.yaml', 'research/docs-researcher.yaml'])
  }, STEP_SCENE))

test('удаление: занята карточка, на которой работает хоть один шаг — один слаг в трёх папках, и все три заняты', () =>
  withWorker(async (worker) => {
    for (const file of ['plan/docs-researcher.yaml', 'research/docs-researcher.yaml', 'docs-researcher.yaml']) {
      // (каждый из трёх файлов занят своим шагом)
      await assert.rejects(() => worker.request('workers.delete', { projectPath: PROJECT, slug: 'docs-researcher', file }), /используется шаблоном main\.workflow\.yaml/)
    }
    assert.ok(!spawned().some((c) => c.includes('rm -f')), 'ничего не удалено')
  }, STEP_SCENE))

test('удаление: общая карточка, на которой не работает ни один шаг, свободна', () =>
  withWorker(async (worker) => {
    await worker.request('workers.delete', { projectPath: PROJECT, slug: 'docs-researcher', file: 'docs-researcher.yaml' })
    assert.ok(spawned().some((c) => c.includes('rm -f') && c.includes('/.orca/workers/docs-researcher.yaml') && !c.includes('/workers/plan/') && !c.includes('/workers/research/')), 'удалена только общая')
  }, { projectWorkerFiles: STEP_CARDS, projectTemplates: { 'main.workflow.yaml': T_STEPS.replace("  - id: other\n    worker: docs-researcher\n    deps: [research]\n", '') } }))

test('копия шаблона в библиотеку: карточки каждого шага — те, что пойдут в ран, со своими папками', () =>
  withWorker(async (worker) => {
    await worker.request('template.copy', { from: 'project', to: 'library', templateId: 'main', fromProjectPath: PROJECT, toProjectPath: null })
    const copies = spawned().filter((c) => c.includes('cp ') && c.includes('/.orca/workers/'))
    const lib = OWN.replace(/\/workflows$/, '') + '/workers'
    for (const rel of ['plan/docs-researcher.yaml', 'research/docs-researcher.yaml', 'docs-researcher.yaml']) {
      assert.ok(copies.some((c) => c.includes(`${PROJECT}/.orca/workers/${rel}`) && c.includes(`${lib}/${rel}`)), `${rel} скопирован с тем же путём\n${copies.join('\n')}`)
    }
  }, { ...STEP_SCENE, settings: { libraryDir: '~/my-templates/workflows' }, library: { own: [OWN] } }))

test('удаление карточки: занята та, что действует для шаблона — с папкой это карточка папки, а не одноимённая общая', () =>
  withWorker(async (worker) => {
    // (карточка из папки флоу занята)
    await assert.rejects(
      () => worker.request('workers.delete', { projectPath: PROJECT, slug: 'docs-researcher', file: 'research/docs-researcher.yaml' }),
      /используется шаблоном research\.workflow\.yaml/
    )
    assert.ok(!spawned().some((c) => c.includes('rm -f')), 'ничего не удалено')
    await worker.request('workers.delete', { projectPath: PROJECT, slug: 'docs-researcher', file: 'docs-researcher.yaml' })
    assert.ok(spawned().some((c) => c.includes('rm -f') && c.includes('/.orca/workers/docs-researcher.yaml') && !c.includes('research/docs-researcher.yaml')), 'одноимённая общая для этого флоу без эффекта — удаляется')
  }, { projectWorkerFiles: FLOW_CARDS, projectTemplates: { 'research.workflow.yaml': T_FOLDER } }))

test('удаление карточки без папки у шаблона: занята общая, вложенная одноимённая — свободна', () =>
  withWorker(async (worker) => {
    // (общая карточка занята флоу без папки)
    await assert.rejects(
      () => worker.request('workers.delete', { projectPath: PROJECT, slug: 'docs-researcher', file: 'docs-researcher.yaml' }),
      /используется шаблоном research-gemini\.workflow\.yaml/
    )
    await worker.request('workers.delete', { projectPath: PROJECT, slug: 'docs-researcher', file: 'research/docs-researcher.yaml' })
    assert.ok(spawned().some((c) => c.includes('rm -f') && c.includes('/.orca/workers/research/docs-researcher.yaml')), 'затемнённая карточка папки не нужна никому — удаляется')
  }, { projectWorkerFiles: FLOW_CARDS, projectTemplates: { 'research-gemini.workflow.yaml': T_COMMON } }))

test('копия шаблона в библиотеку забирает карточки, которые пойдут в ран; карточки папки — со своей папкой', () =>
  withWorker(async (worker) => {
    await worker.request('template.copy', { from: 'project', to: 'library', templateId: 'research', fromProjectPath: PROJECT, toProjectPath: null })
    const copies = spawned().filter((c) => c.includes('cp ') && c.includes('/.orca/workers/'))
    const libWorkers = OWN.replace(/\/workflows$/, '') + '/workers'
    assert.ok(copies.some((c) => c.includes(`${PROJECT}/.orca/workers/research/docs-researcher.yaml`) && c.includes(`${libWorkers}/research/docs-researcher.yaml`)), `карточка из папки — в ту же папку библиотеки\n${copies.join('\n')}`)
    assert.ok(copies.some((c) => c.includes(`${PROJECT}/.orca/workers/research-synthesizer.yaml`) && c.includes(`${libWorkers}/research-synthesizer.yaml`)), 'общая карточка шага без своей — тоже')
    assert.ok(!copies.some((c) => c.includes(`${PROJECT}/.orca/workers/docs-researcher.yaml`)), 'общую одноимённую не берём: флоу работает карточкой из папки')
  }, { ...FOLDER_SCENE, settings: { libraryDir: '~/my-templates/workflows' }, library: { own: [OWN] } }))

test('схема: workers — папка внутри .orca/workers; иное — ошибка разбора', () =>
  withWorker(async (worker) => {
    const listed = await worker.request('template.list', { source: 'project', projectPath: PROJECT })
    assert.deepEqual(listed.templates.map((t) => [t.id, t.workers]), [['bad-folder', null]], 'неразборчивый шаблон показан с id из имени файла, без папки')
    assert.ok(String(listed.templates[0]?.error).includes('workers "../etc": ожидалась папка карточек внутри .orca/workers'), `ошибка называет поле и значение\n${listed.templates[0]?.error ?? ''}`)
  }, { projectTemplates: { 'bad-folder.workflow.yaml': T_FOLDER.replace('workers: research', 'workers: ../etc') } }))

test('workers.save правит существующую карточку в её файле, нового воркера заводит в корне', () =>
  withWorker(async (worker) => {
    const saved = await worker.request('workers.save', { projectPath: PROJECT, slug: 'planner', file: 'plan/planner.yaml', agent: 'codex', model: null, effort: null, spec: 'EDITED', fallback: [] })
    assert.equal(saved.file, 'plan/planner.yaml')
    const edit = spawned().filter((c) => c.includes('base64 -d >')).pop() ?? ''
    assert.ok(edit.includes(`.orca/workers/plan/planner.yaml'`), 'запись — в файл карточки: ' + edit.slice(-140))
    assert.ok(!edit.includes(`.orca/workers/planner.yaml'`), 'второй, одноимённой карточки в корне не появилось')
    const created = await worker.request('workers.save', { projectPath: PROJECT, slug: 'New Guy', agent: 'claude', model: null, effort: null, spec: 'x', fallback: [] })
    assert.equal(created.file, 'new-guy.yaml', 'новый воркер — в корне, слаг нормализован')
    assert.ok(spawned().filter((c) => c.includes('base64 -d >')).pop()?.includes(`.orca/workers/new-guy.yaml'`))
  }))

test('workers.save не пишет в чужой файл и не выходит за каталог воркеров', () =>
  withWorker(async (worker) => {
    const base = { projectPath: PROJECT, slug: 'planner', agent: 'claude', model: null, effort: null, spec: 'x' }
    await assert.rejects(() => worker.request('workers.save', { ...base, file: '../evil.yaml' }), /это не файл карточки/)
    await assert.rejects(() => worker.request('workers.save', { ...base, file: 'plan/other.yaml' }), /не принадлежит воркеру «planner»/)
    assert.equal(spawned().filter((c) => c.includes('base64 -d >')).length, 0, 'ничего не записано')
  }))

test('workers.delete удаляет файл самой карточки, а не одноимённый в корне', () =>
  withWorker(async (worker) => {
    await worker.request('workers.delete', { projectPath: PROJECT, slug: 'planner', file: 'plan/planner.yaml' })
    const rm = spawned().find((c) => c.includes('rm -f')) ?? ''
    assert.ok(rm.includes(`.orca/workers/plan/planner.yaml'`), 'удалён файл карточки')
    assert.ok(!rm.includes(`.orca/workers/planner.yaml'`), 'корневой файл с тем же именем не тронут')
  }))

test('workers.save пишет цепочку fallback — переписанная из панели карточка её не теряет', () =>
  withWorker(async (worker) => {
    await worker.request('workers.save', { projectPath: '/Users/tester/PhpstormProjects/biz.erp', slug: 'coordinator-research', agent: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh', spec: 'ROLE', fallback: ['codex', 'kimi'] })
    const write = spawned().find((c) => c.includes('.orca/workers/coordinator-research.yaml')) ?? ''
    const yaml = new TextDecoder().decode(Uint8Array.from(atob((write.match(/echo '([A-Za-z0-9+/=]+)'/) || [])[1] ?? ''), (c) => c.charCodeAt(0)))
    assert.ok(yaml.includes('agent: antigravity\nmodel: gemini-4-neon\neffort: xhigh\nfallback: [codex, kimi]\nprompt: |\n  ROLE\n'), yaml)
  }, { workers: { coordinator: GENERAL_COORDINATOR, 'coordinator-demo': 'agent: codex\nmodel: gpt-5\neffort: high\n' } }))

/** Команды записи брифа рана. Фильтр — по форме команды, а не по одному имени файла: путь к брифу
 *  назван и в самом брифе, поэтому команда запуска координатора тоже содержит это имя. */
const briefWrites = (runId: string): string[] =>
  spawned().filter((c) => c.includes('base64 -d >') && c.includes(`coordinator-brief.${runId}.md`))

test('координатор по шаблону: карточка coordinator-<id> заменяет общую — агент, модель и текст уходят в запуск', () =>
  raiseDemo(async ({ job, worker }) => {
    assert.equal(job.status, 'done', job.error ?? '')
    const launch = spawned().find((c) => c.includes('orca agent launch')) ?? ''
    assert.ok(launch.includes("--agent 'codex'"), 'агент — из карточки флоу')
    assert.ok(launch.includes("--model 'gpt-5' --effort 'high'"), 'модель и effort — из карточки флоу')
    const brief = briefOf(briefWrites('run_2')[0] ?? '')
    assert.ok(brief.includes('FLOW-SPECIFIC-RULE-77'), 'текст карточки флоу — в брифе')
    assert.ok(brief.includes('РОЛЬ И СПЕЦИФИКА ЭТОГО ФЛОУ'), 'бриф объявляет блок обязательным')
    assert.ok(!brief.includes('GENERAL-CARD-RULE'), 'текст общей карточки в бриф не попадает')
    assert.ok(!launch.includes("--model 'opus'"), 'общая карточка не доклеивается по частям')
    const written = briefWrites('run_2')
    assert.ok(written.some((c) => briefOf(c).includes('FLOW-SPECIFIC-RULE-77')), 'файл брифа несёт специфику флоу')
    // Пересборка брифа («осведомить координатора») читает ту же карточку и пишет файл ЭТОГО рана.
    const refreshedAnswer = await worker.request('run.brief.refresh', { runId: 'run_2' })
    assert.equal(refreshedAnswer.briefRel, '.orca/coordinator-brief.run_2.md', 'панель получает путь, чтобы назвать его координатору')
    assert.ok(!briefWrites('run_2').at(-1)?.includes(' && cp '), 'новому рану достаточно своего файла — чужие не трогает')
    const refreshed = briefOf(briefWrites('run_2').at(-1) ?? '')
    assert.ok(refreshed.includes('FLOW-SPECIFIC-RULE-77'), 'пересборка брифа вкладывает карточку флоу')
    assert.ok(!refreshed.includes('GENERAL-CARD-RULE'), 'пересборка не тянет общую карточку')
  }, {
    workers: {
      coordinator: GENERAL_COORDINATOR,
      'coordinator-demo': 'agent: codex\nmodel: gpt-5\neffort: high\nprompt: |\n  FLOW-SPECIFIC-RULE-77\n'
    }
  }))

test('координатор по шаблону: карточка чужого флоу не мешает, без своей берётся общая', () =>
  raiseDemo(async ({ job }) => {
    assert.equal(job.status, 'done', job.error ?? '')
    const launch = spawned().find((c) => c.includes('orca agent launch')) ?? ''
    assert.ok(launch.includes("--agent 'codex'") && launch.includes("--model 'opus' --effort 'xhigh'"), 'агент, модель и effort — из общей карточки')
    assert.ok(!launch.includes('FLOW-SPECIFIC-RULE-77'), 'карточка другого флоу в бриф не попадает')
    assert.ok(!briefOf(briefWrites('run_2')[0] ?? '').includes('GENERAL-CARD-RULE'), 'текст общей карточки не вкладывается: её правила уже в брифе')
    assert.ok(!launch.includes('РОЛЬ И СПЕЦИФИКА ЭТОГО ФЛОУ'), 'пустого блока роли нет')
  }, {
    workers: {
      coordinator: GENERAL_COORDINATOR.replace('agent: claude', 'agent: codex'),
      'coordinator-research': 'agent: codex\nprompt: |\n  FLOW-SPECIFIC-RULE-77\n'
    }
  }))

test('координатор по шаблону: карточка coordinator-<id> без текста — только агент и модель, это не ошибка', () =>
  raiseDemo(async ({ job }) => {
    assert.equal(job.status, 'done', job.error ?? '')
    const launch = spawned().find((c) => c.includes('orca agent launch')) ?? ''
    assert.ok(launch.includes("--agent 'codex'") && !launch.includes('--model'), 'карточка флоу задана без модели — агент на своей')
    assert.ok(!launch.includes('РОЛЬ И СПЕЦИФИКА ЭТОГО ФЛОУ'), 'блока роли нет')
  }, {
    workers: { coordinator: GENERAL_COORDINATOR, 'coordinator-demo': 'agent: codex\n' }
  }))

test('битая карточка coordinator-<id>: ран не создаётся, ошибка называет карточку', () =>
  raiseDemo(async ({ job }) => {
    assert.equal(job.status, 'failed')
    assert.ok(String(job.error).includes('карточка координатора «coordinator-demo» не читается'), job.error)
    assert.equal(spawned().filter((c) => c.includes('run-create')).length, 0, 'конфигурация проверена до run-create — пустого рана не остаётся')
    assert.equal(spawned().filter((c) => c.includes('orca agent launch')).length, 0, 'координатор не запускается')
  }, {
    workers: { 'coordinator-demo': 'agent: claude\nprompt: "незакрытая кавычка\n' }
  }))

test('нет карточки воркера: конфигурация проверена до run-create — пустого рана не остаётся', () =>
  raiseDemo(async ({ job }) => {
    assert.equal(job.status, 'failed')
    assert.ok(String(job.error).includes('нет карточек воркеров: planner'), job.error)
    assert.equal(spawned().filter((c) => c.includes('run-create')).length, 0, 'ран не создан')
  }, { dropWorkers: ['planner'] }))

test('task.retry сбрасывает шаг и его хвост, автопилот просыпается', () =>
  withWorker(async (worker, host) => {
    const answer = await worker.request('task.retry', { runId: 'run_1', taskId: 'task_a' })
    assert.equal(answer.ok, true)
    assert.deepEqual([...answer.reset].sort(), ['task_a', 'task_b'], 'шаг и зависимый хвост')
    const commands = spawned()
    const updates = commands.filter((c) => c.includes('task-update') && c.includes('--from'))
    assert.equal(updates.length, 2, 'по одному сбросу на задачу')
    assert.ok(updates.every((c) => c.includes('--status pending')), 'статус pending')
    const runUseAt = commands.findIndex((c) => c.includes('run-use'))
    const firstUpdateAt = commands.findIndex((c) => c.includes('task-update'))
    assert.ok(runUseAt >= 0 && runUseAt < firstUpdateAt, 'хелпер привязывается к рану до мутаций (иначе run_required)')
  }))

test('run.meta.set привязывает ран к проекту, runs.list её отдаёт', () =>
  withWorker(async (worker) => {
    await worker.request('run.meta.set', { runId: 'run_1', projectPath: '/x/biz.erp' })
    const runs = await worker.request('runs.list')
    assert.equal(runs.runs[0].projectPath, '/x/biz.erp')
  }))

test('мост гоняет CLI спавном: чтения без терминалов, мутации сами достают --from', () =>
  withWorker(async (worker) => {
    const runs = await worker.request('runs.list')
    assert.equal(runs.runs.length, 1)
    assert.ok(spawned().every((c) => !c.includes('orca terminal create')), 'чтения не создают терминалов')

    await worker.request('gate.resolve', { gateId: 'gate_1', resolution: 'approve' })
    const resolves = spawned().filter((c) => c.includes('gate-resolve'))
    assert.ok(resolves.length >= 2, 'была повторная попытка после no_active_sender_terminal')
    assert.ok(resolves[resolves.length - 1].includes('--from t_helper'), 'мутация повторена с --from терминала-помощника')
  }))


test('projects.list отдаёт git-репозитории с путями', () =>
  withWorker(async (worker) => {
    const answer = await worker.request('projects.list')
    assert.deepEqual(answer.projects, [
      { repoId: 'r1', name: 'biz.erp', path: '/Users/tester/PhpstormProjects/biz.erp' }
    ])
    const current = await worker.request('project.current')
    assert.deepEqual(current.project, { repoId: 'r1', name: 'biz.erp', path: '/Users/tester/PhpstormProjects/biz.erp' })
    assert.equal(current.isWorkflow, true, 'есть .orca/workflows — проект воркфлоу')
  }))

test('project.current вне проекта держит скоуп на проекте последнего рана', () =>
  withWorker(async (worker) => {
    const current = await worker.request('project.current')
    assert.equal(current.project.path, '/Users/tester/PhpstormProjects/biz.erp', 'фокус в ~, скоуп на biz.erp')
    assert.equal(current.project.name, 'biz.erp')
    assert.equal(current.isWorkflow, true)
  }, {
    focus: 't2',
    storage: { 'runmeta.run_1': { projectPath: '/Users/tester/PhpstormProjects/biz.erp' } }
  }))

test('project.current: в воркспейсе ещё нет терминалов — проект находится по id воркспейса, а не «не определён»', () =>
  withWorker(async (worker) => {
    // У коллеги «↳ в проект» падал с «project-источник требует projectPath»: проект искали по
    // первому терминалу воркспейса, а терминалов ещё не было (открыл проект и сразу панель).
    const current = await worker.request('project.current')
    assert.deepEqual(current.project, { repoId: 'r1', name: 'biz.erp', path: '/Users/tester/PhpstormProjects/biz.erp' })
    assert.equal(current.isWorkflow, true)
  }, { noTerminals: true }))

test('project.current: воркспейс без терминалов и без проекта в Орке — «не найден» не кэшируется: терминал появился, проект найден сразу', () =>
  withWorker(async (worker, host) => {
    const first = await worker.request('project.current')
    assert.equal(first.project, null, 'проекта в списке Орки нет — честный null')
    host.respond('workspace.readContext', { workspaceId: 'w1', branch: 'master', displayName: 'biz.erp', terminals: [{ id: 't1', title: 'Terminal' }] })
    const second = await worker.request('project.current')
    assert.equal(second.project?.path, '/Users/tester/PhpstormProjects/biz.erp', 'терминал открыли — без минуты ожидания')
  }, { noTerminals: true, projects: [] }))

test('копия из библиотеки в проект без выбранного проекта — честный отказ, ничего не записано', () =>
  withWorker(async (worker) => {
    await assert.rejects(
      () => worker.request('template.copy', { from: 'library', to: 'project', templateId: 'demo', fromProjectPath: null, toProjectPath: null }),
      /проект не выбран — открой панель в воркспейсе проекта или выбери проект в списке/
    )
    assert.ok(!spawned().some((c) => /(^|[;&( ])(cp|mkdir)( |$)/.test(c)), 'без проекта ничего не создано и не скопировано')
  }))

test('копия из библиотеки в выбранный вручную проект — шаблон ложится в .orca/workflows проекта', () =>
  withWorker(async (worker) => {
    const answer = await worker.request('template.copy', { from: 'library', to: 'project', templateId: 'demo', fromProjectPath: null, toProjectPath: PROJECT })
    assert.equal(answer.ok, true)
    const copied = spawned().find((c) => c.includes('cp ') && c.includes(`${PROJECT}/.orca/workflows`))
    assert.ok(copied, 'команда копирования в проект')
    assert.ok(copied.includes(`${BUNDLED}/demo.yaml`), `источник — шаблон библиотеки\n${copied}`)
  }))

test('template.edit открывает файл шаблона в Orca', () =>
  withWorker(async (worker, host) => {
    await worker.request('template.edit', { projectPath: '/Users/tester/PhpstormProjects/biz.erp', templateId: 'demo' })
    const opens = host.callsOf('editor.open') as Array<{ workspaceId: string; path: string }>
    assert.equal(opens.length, 1)
    assert.equal(opens[0].workspaceId, 'w1')
    assert.equal(opens[0].path, '.orca/workflows/demo.yaml')
  }))

test('gate.resolve и task.start доходят до CLI с флагами', () =>
  withWorker(async (worker, host) => {
    await worker.request('gate.resolve', { gateId: 'gate_1', resolution: 'approve' })
    await worker.request('task.start', {
      taskId: 'task_b',
      agent: 'claude',
      model: 'some-model',
      effort: 'high',
      worktree: 'name:ycl-104-momento'
    })
    const commands = spawned()
    const resolve = commands.find((c) => c.includes('gate-resolve'))
    assert.ok(resolve?.includes("'approve'"), 'резолюция передана')
    const start = commands.find((c) => c.includes('worker-start'))
    assert.ok(start?.includes('--model') && start.includes("'some-model'"), 'модель передана')
    assert.ok(start?.includes('--effort') && start.includes("'high'"), 'effort передан')
    assert.ok(start?.includes("'name:ycl-104-momento'"), 'ворктри передан')
  }))

// ---- skip в гейте -----------------------------------------------------------------------------
// Сцена: plan ✓ → [гейт держит dev] dev (+подшаг dev-sub) → tests → commit.
const SKIP_SCENE = (heldStatus: string): string => JSON.stringify({ ok: true, result: { tasks: [
  { id: 'task_d', title: 'commit Коммит', status: 'pending', deps: '["task_c"]' },
  { id: 'task_c', title: 'tests Тесты', status: 'pending', deps: '["task_b"]' },
  { id: 'task_b2', title: 'dev-sub Подшаг', status: 'blocked', deps: '["task_b"]' },
  { id: 'task_b', title: 'dev Разработка', status: heldStatus, deps: '["task_a"]' },
  { id: 'task_a', title: 'plan План', status: 'completed', deps: '[]' }
] } })
const SKIP_GATES = JSON.stringify({ ok: true, result: { gates: [
  { id: 'gate_1', task_id: 'task_b', status: 'pending', question: 'Пускать dev?', options: '["approve","request-changes","skip"]' }
] } })
const SKIP_AUTO = (goto: string | null): Record<string, unknown> => ({
  'auto.run_1': {
    worktreeName: 'wt', repoPath: null, driver: 'coordinator',
    tasks: {
      task_a: { stepId: 'plan', order: 0 }, task_b: { stepId: 'dev', order: 1 }, task_b2: { stepId: 'dev', order: 2 },
      task_c: { stepId: 'tests', order: 3 }, task_d: { stepId: 'commit', order: 4 }
    },
    children: { task_b2: 'task_b' },
    gates: { task_b: { goto } }
  }
})
const skipOpts = (goto: string | null, heldStatus = 'blocked') => ({
  tasks: SKIP_SCENE(heldStatus), gates: SKIP_GATES, storage: SKIP_AUTO(goto), ready: '{"ok":true,"result":{"tasks":[]}}'
})
const updatedIds = (command: string): string[] => [...command.matchAll(/--id '(task_\w+)'/g)].map((m) => m[1])

test('skip с on_skip: закрывает всё до цели, держимую — одной командой с решением гейта', () =>
  withWorker(async (worker, host) => {
    const r = await worker.request('gate.resolve', { gateId: 'gate_1', resolution: 'skip', runId: 'run_1' })
    assert.equal(r.resumeAt, 'commit', 'флоу продолжится с on_skip.goto')
    assert.deepEqual(r.skipped, ['task_c', 'task_b2', 'task_b'], 'хвост дальний → ближний, держимая последней')
    const cmds = spawned()
    const solo = cmds.filter((c) => c.includes('task-update') && !c.includes('gate-resolve'))
    assert.deepEqual(solo.flatMap(updatedIds).sort(), ['task_b2', 'task_c'], 'до решения гейта закрыты только задачи между')
    for (const c of solo) assert.ok(c.includes('--status completed') && c.includes('ПРОПУЩЕН'), 'закрыты с пометкой ПРОПУЩЕН')
    const combo = cmds.find((c) => c.includes('gate-resolve'))
    assert.ok(combo, 'держимая закрыта в одной команде с gate-resolve')
    const parts = combo.split(' && ')
    assert.equal(parts.length, 2, 'ровно две команды')
    assert.ok(parts[0].includes("'gate_1'") && /--resolution skip( |$)/.test(parts[0]), 'первая — решение гейта skip')
    assert.ok(parts[1].includes("--id 'task_b'") && parts[1].includes('--status completed'), 'вторая — закрыть держимую')
    for (const part of parts) assert.ok(part.includes('--from'), 'отправитель у КАЖДОЙ команды связки')
    const lastSolo = Math.max(...cmds.map((c, i) => (c.includes('task-update') && !c.includes('gate-resolve') ? i : -1)))
    assert.ok(lastSolo < cmds.indexOf(combo), 'сначала хвост, потом решение гейта — иначе resolve вернул бы задачи в ready')
    const touched = cmds.filter((c) => c.includes('task-update')).flatMap(updatedIds)
    assert.ok(!touched.includes('task_a') && !touched.includes('task_d'), 'выполненный и целевой шаги не тронуты')
    assert.deepEqual(Object.keys(host.data().storage['skipped.run_1'] as object).sort(), ['task_b', 'task_b2', 'task_c'], 'пропуск запомнен')
    assert.ok(cmds.some((c) => c.includes('orchestration send') && c.includes('skip')), 'координатор извещён через ящик')
  }, skipOpts('commit')))

test('skip без on_skip: закрывает только держимый шаг с его подшагами', () =>
  withWorker(async (worker, host) => {
    const r = await worker.request('gate.resolve', { gateId: 'gate_1', resolution: 'skip', runId: 'run_1' })
    assert.equal(r.resumeAt, null)
    assert.deepEqual(r.skipped, ['task_b2', 'task_b'])
    const touched = spawned().filter((c) => c.includes('task-update')).flatMap(updatedIds)
    assert.deepEqual(touched.sort(), ['task_b', 'task_b2'], 'последующие шаги не тронуты')
    assert.deepEqual(Object.keys(host.data().storage['skipped.run_1'] as object).sort(), ['task_b', 'task_b2'])
  }, skipOpts(null)))

test('skip: шаг уже выполняется — отказ до любых мутаций', () =>
  withWorker(async (worker, host) => {
    await assert.rejects(
      () => worker.request('gate.resolve', { gateId: 'gate_1', resolution: 'skip', runId: 'run_1' }),
      /уже выполняется/,
      'работающий шаг не пропускается'
    )
    const mutations = spawned().filter((c) => / (gate-resolve|task-update) /.test(c))
    assert.equal(mutations.length, 0, 'ни гейт не решён, ни одна задача не закрыта')
    assert.equal(host.data().storage['skipped.run_1'], undefined, 'записи о пропуске нет')
  }, skipOpts('commit', 'dispatched')))

test('skip: «Перезапустить шаг» снимает пропуск со всего хвоста', () =>
  withWorker(async (worker, host) => {
    await worker.request('gate.resolve', { gateId: 'gate_1', resolution: 'skip', runId: 'run_1' })
    assert.ok(host.data().storage['skipped.run_1'], 'пропуск записан')
    await worker.request('task.retry', { runId: 'run_1', taskId: 'task_b' })
    const left = host.data().storage['skipped.run_1'] as Record<string, unknown> | undefined
    assert.ok(!left || Object.keys(left).length === 0, 'шаг и его хвост снова в работе: записи о пропуске нет')
  }, skipOpts('commit')))

// ---- решения из панели выполняет координатор ---------------------------------------------------
// Сцена: у рана есть привязанный координатор (сессия чата). Панель больше не делает run-use:
// он отбирал бы ран у координатора (consumer_fenced) — письмо уходило помощнику, а координатор
// получал run_required на каждую мутацию. Решение уходит координатору письмом: Орка доставляет
// его сообщением в чат и будит координатора, тот закрывает гейт сам (проверено вживую).
const COORD = 'run_1||sess_coord|2|2' // id | handle | orca-сессия | generation | consumer_generation
const mailOf = (): string => spawned().find((c) => c.includes('orchestration send')) ?? ''
const commandsOf = (mail: string): string[] =>
  mail.split('\n').map((l) => l.trim()).filter((l) => /^\d+\) orca orchestration/.test(l))
/** Команды, которые помощник выполнил сам, — не считая текста команд внутри письма. */
const helperMutations = (): string[] =>
  spawned().filter((c) => !c.includes('orchestration send') && / (gate-resolve|task-update|worker-start) /.test(c))

test('гейт, координатор на месте: approve уходит письмом с готовой командой — без run-use и без gate-resolve от помощника', () =>
  withWorker(async (worker) => {
    const r = await worker.request('gate.resolve', { gateId: 'gate_1', resolution: 'approve', runId: 'run_1', question: 'Пускать dev?' })
    assert.equal(r.by, 'coordinator')
    assert.equal(r.resolved, true, 'дождались, пока координатор закроет гейт')
    assert.equal(r.warning, null)
    const cmds = spawned()
    assert.ok(!cmds.some((c) => c.includes('run-use')), 'ран остаётся у координатора: помощник его не забирал')
    assert.equal(helperMutations().length, 0, 'гейт закрывает координатор, а не помощник')
    const mail = mailOf()
    assert.ok(mail.includes("--to 'run:run_1'"), 'адрес — ран: Орка доставляет письмо его координатору')
    assert.ok(mail.includes('Гейт решён человеком: approve'), 'тема называет решение')
    assert.ok(mail.includes('gate-resolve --id gate_1 --resolution approve'), 'готовая команда — в письме')
    assert.ok(mail.includes('«Пускать dev?»') && mail.includes('«dev Разработка»'), 'вопрос и удерживаемый шаг — в письме')
    assert.ok(mail.includes('--from'), 'отправитель — терминал-помощник')
  }, { coordinators: COORD, mailClosesGate: true }))

test('skip, координатор на месте: письмо с командами по порядку; пропуск записан, когда гейт закрыт', () =>
  withWorker(async (worker, host) => {
    const r = await worker.request('gate.resolve', { gateId: 'gate_1', resolution: 'skip', runId: 'run_1' })
    assert.equal(r.by, 'coordinator')
    assert.equal(r.resolved, true)
    assert.equal(r.resumeAt, 'commit')
    assert.deepEqual(r.skipped, ['task_c', 'task_b2', 'task_b'], 'хвост дальний → ближний, держимая последней')
    assert.ok(!spawned().some((c) => c.includes('run-use')), 'ран не забирался')
    assert.equal(helperMutations().length, 0, 'ни одну задачу помощник не закрыл')
    const commands = commandsOf(mailOf())
    assert.deepEqual(commands.map((c) => (c.match(/--id ((?:task|gate)_\w+)/) || [])[1]), ['task_c', 'task_b2', 'gate_1'], 'сначала хвост, затем решение гейта')
    assert.ok(commands[2].includes(' && ') && commands[2].includes('--id task_b '), 'держимая закрыта в одной команде с решением гейта')
    assert.ok(commands.every((c) => c.includes('ПРОПУЩЕН')), 'закрыть с пометкой ПРОПУЩЕН')
    const mail = mailOf()
    assert.ok(mail.includes('НЕ запускай') && mail.includes('«commit»'), 'письмо запрещает запускать пропущенное и называет шаг продолжения')
    assert.deepEqual(Object.keys(host.data().storage['skipped.run_1'] as object).sort(), ['task_b', 'task_b2', 'task_c'], 'пропуск записан — гейт закрыт')
  }, { ...skipOpts('commit'), coordinators: COORD, mailClosesGate: true }))

test('координатор не закрыл гейт за отведённое время: ответ честный, пропуск не записан', () =>
  withWorker(async (worker, host) => {
    const r = await worker.request('gate.resolve', { gateId: 'gate_1', resolution: 'skip', runId: 'run_1' })
    assert.equal(r.by, 'coordinator')
    assert.equal(r.resolved, false, 'письмо ушло, гейт ещё открыт — панель так и скажет')
    assert.deepEqual(r.skipped, [], 'задачи ещё не закрыты — пропуска нет')
    assert.equal(host.data().storage['skipped.run_1'], undefined)
  }, { ...skipOpts('commit'), coordinators: COORD }))

test('Орка не смогла доставить письмо координатору: предупреждение доходит до панели', () =>
  withWorker(async (worker) => {
    const r = await worker.request('gate.resolve', { gateId: 'gate_1', resolution: 'approve', runId: 'run_1' })
    assert.equal(r.by, 'coordinator')
    assert.match(String(r.warning), /Queued/)
  }, {
    coordinators: COORD, mailClosesGate: true,
    sendAnswer: '{"ok":true,"result":{"messageId":"msg_q","warnings":["Queued. Orca can\'t notify the agent right now"]}}'
  }))

test('«Перезапустить шаг», координатор на месте: письмо с командами сброса, без run-use', () =>
  withWorker(async (worker) => {
    const r = await worker.request('task.retry', { runId: 'run_1', taskId: 'task_b' })
    assert.equal(r.by, 'coordinator')
    assert.deepEqual([...r.reset].sort(), ['task_b', 'task_b2', 'task_c', 'task_d'])
    assert.equal(r.reset[0], 'task_b', 'сброс начинается с самого шага')
    assert.ok(!spawned().some((c) => c.includes('run-use')), 'ран не забирался')
    assert.equal(helperMutations().length, 0, 'сброс делает координатор')
    const commands = commandsOf(mailOf())
    assert.deepEqual(commands.map((c) => (c.match(/--id (task_\w+)/) || [])[1]), r.reset, 'команды сброса — шаг и весь хвост, в том же порядке')
    assert.ok(mailOf().includes('Человек перезапустил шаг: dev Разработка'), 'тема называет шаг')
  }, { ...skipOpts('commit'), coordinators: COORD }))

test('бриф: на гейте — спросить и закончить ход; письмо из панели выполнить; после run_required — снова run-use', () =>
  raiseDemo(async ({ job }) => {
    assert.equal(job.status, 'done', job.error ?? '')
    const brief = briefOf(briefWrites('run_2')[0] ?? '')
    assert.ok(brief.includes('ЗАВЕРШИ ХОД'), 'координатор не держит ход на гейте')
    assert.ok(!brief.includes('sleep 20'), 'десятиминутного опроса больше нет')
    assert.ok(brief.includes('Гейт решён человеком') && brief.includes('Человек перезапустил шаг'), 'письма из панели — известный протокол')
    assert.ok(brief.includes('run_required') && brief.includes('consumer_fenced') && brief.includes('run-use --id run_2'), 'восстановление, если ран отвязался')
  }))

// ---- с кем запускать воркера: карточка шага — агент, модель, effort -----------------------------
// Координатор рана YCLYT-217 запустил ресёрч на claude («у него подключены Jira и Confluence»),
// хотя карточки задавали antigravity · gemini-4-neon: в брифе агент назывался «алиасом», шаблон
// команды нёс один --agent, и что модель с effort вообще куда-то передаются, было несказано.

test('бриф называет запуск каждого воркера флагами его карточки — агент, модель, effort — и велит их не заменять', () =>
  raiseDemo(async ({ job }) => {
    assert.equal(job.status, 'done', job.error ?? '')
    const brief = briefOf(briefWrites('run_2')[0] ?? '')
    assert.ok(brief.includes("1. plan (воркер planner; запуск воркера: --agent 'antigravity' --model 'gemini-4-neon' --effort 'high' (как задано, не заменяй))"), `шаг: агент, модель и effort карточки — готовым фрагментом команды\n${brief}`)
    assert.ok(brief.includes("• research — researcher [запуск: --agent 'antigravity'] ("), 'подшаг с карточкой без модели: один агент, без --model')
    assert.ok(brief.includes("• test-api — tester [запуск: --agent 'claude' --model 'cheap-model' --effort 'max']"), 'подшаг: модель и effort из карточки')
    assert.ok(!brief.includes('--agent claude'), 'флаги в кавычках: id модели бывает со скобками, zsh без кавычек читает их как шаблон')
    assert.ok(brief.includes('worker-start --task <id> --worktree name:demo-wt <запуск воркера> --json'), 'шаблон команды с местом под флаги шага')
    assert.ok(brief.includes('2a. Агент, модель и effort воркера в строке шага — выбор человека, а не подсказка.'), 'правило 2a: не заменять')
    assert.ok(brief.includes('2b. fallback (a → b) в строке шага — цепочка на случай ПРОВАЛА воркера'), 'правило 2b: смысл fallback')
    assert.ok(brief.includes('worker-start заново с теми же флагами запуска из строки шага'), 'правило 3: цикл доработки — с теми же флагами')
    assert.ok(brief.includes('затем worker-start с теми же флагами запуска из строки шага'), 'правило 3b: перезапуск — с теми же флагами')
  }, { workers: {
    planner: 'agent: antigravity\nmodel: gemini-4-neon\neffort: high\nspec: PLAN SPEC\n',
    researcher: 'agent: antigravity\nspec: RESEARCH SPEC\n',
    tester: 'agent: claude\nmodel: cheap-model\neffort: max\nfallback: [zcode, kimi]\nspec: TEST SPEC\n'
  } }))

/** Форма подъёма — antigravity + gemini-4-neon; карточки: review без модели (тот же агент), tester — со своей. */
const FORM_FALLBACK_SCENE = {
  catalogRows: EFFORT_CATALOG, installedAgents: INSTALLED_AGENTS, agent: 'antigravity', raiseModel: 'gemini-4-neon',
  workers: {
    reviewer: 'agent: antigravity\nspec: REVIEW SPEC\n',
    tester: 'agent: antigravity\nmodel: gemini-4-carbon\neffort: high\nspec: TEST SPEC\n'
  }
}

test('модель из формы — запасная для шагов того же агента без своей модели: бриф и задачи рана считают одинаково', () =>
  raiseDemo(async ({ host }) => {
    const brief = briefOf(briefWrites('run_2')[0] ?? '')
    assert.ok(brief.includes("2. review (воркер reviewer; запуск воркера: --agent 'antigravity' --model 'gemini-4-neon' (как задано, не заменяй);"), 'карточка без модели, агент из формы — модель формы')
    assert.ok(brief.includes("1. plan (воркер planner; запуск воркера: --agent 'claude' (как задано, не заменяй))"), 'другой агент — чужую модель не подставляем')
    assert.ok(brief.includes("• test-api — tester [запуск: --agent 'antigravity' --model 'gemini-4-carbon' --effort 'high']"), 'своя модель карточки сильнее формы')
    const auto = host.data().storage['auto.run_2'] as { tasks: Record<string, { stepId: string; agent: string; model: string | null; effort: string | null }> }
    const launchOf = (stepId: string) => {
      const cfg = Object.values(auto.tasks).find((t) => t.stepId === stepId || t.stepId.endsWith(`/${stepId}`))
      return cfg && { agent: cfg.agent, model: cfg.model, effort: cfg.effort }
    }
    assert.deepEqual(launchOf('plan'), { agent: 'claude', model: null, effort: null })
    assert.deepEqual(launchOf('review'), { agent: 'antigravity', model: 'gemini-4-neon', effort: null }, 'модель формы, без effort (effort едет только с моделью карточки)')
    assert.deepEqual(launchOf('test-api'), { agent: 'antigravity', model: 'gemini-4-carbon', effort: 'high' })
  }, FORM_FALLBACK_SCENE))

test('↻ бриф пересобирается с теми же флагами запуска — и с моделью формы для шагов того же агента', () =>
  raiseDemo(async ({ worker }) => {
    const raised = briefOf(briefWrites('run_2')[0] ?? '')
    await worker.request('run.brief.refresh', { runId: 'run_2' })
    const refreshed = briefOf(briefWrites('run_2').at(-1) ?? '')
    const launches = (brief: string): string[] => brief.split('\n').filter((line) => line.includes('[запуск: ') || line.includes('запуск воркера: '))
    assert.ok(launches(raised).length >= 4, `в брифе подъёма есть флаги запуска\n${raised}`)
    assert.deepEqual(launches(refreshed), launches(raised), 'пересобранный бриф запускает воркеров так же, как поднятый')
  }, FORM_FALLBACK_SCENE))

// ---- кодовый автопилот (ран без агента-координатора): перезапуски ставят того же воркера -----------

/** Состояние рана под кодовым автопилотом — сцена докрашивает своё. */
const pilotState = (over: Record<string, unknown>): Record<string, unknown> => ({
  worktreeName: 'demo-wt', repoPath: null, baseBranch: null, firstStarted: true,
  tasks: {}, triedAgents: {}, children: {}, driver: null, coordinatorTerminal: null,
  reviews: {}, optionals: {}, verdicts: {}, rounds: {}, actions: 0, stopped: null, ...over
})
const taskRows = (rows: Array<[id: string, status: string]>): string =>
  JSON.stringify({ ok: true, result: { tasks: rows.map(([id, status]) => ({ id, title: `${id} ${status}`, status })) } })
const NOTHING_READY = '{"ok":true,"result":{"tasks":[]}}'
const NO_GATES = '{"ok":true,"result":{"gates":[]}}'
const DEV_CARD = { stepId: 'dev', agent: 'antigravity', model: 'gemini-4-neon', effort: 'high', fallback: [] }
const DEV_FLAGS = "--agent 'antigravity' --model 'gemini-4-neon' --effort 'high' --json"
const succeeded = (taskId: string): string =>
  JSON.stringify({ ok: true, result: { workers: [{ dispatchId: `ctx_${taskId}`, taskId, state: 'succeeded', agent: 'claude' }] } })
const pilotScene = (state: Record<string, unknown>, scene: Record<string, unknown> = {}): Record<string, unknown> => ({
  storage: { 'auto.run_1': pilotState(state) }, ready: NOTHING_READY, gates: NO_GATES, ...scene
})
/** Команды worker-start тика без повторов моста (мутации без отправителя мост повторяет с --from). */
const starts = (): string[] => spawned().filter((c) => c.includes('worker-start') && !c.includes('--from'))
/** Один тик автопилота — до конца: снимок рана и обход драйвера, без таймера обновления. */
const tick = async (worker: Awaited<ReturnType<typeof mountWorker>>): Promise<void> => {
  await main.pilotSeams.tick!('run_1', await worker.request('state.get', { runId: 'run_1' }))
}

test('автопилот: ревью отклонило — разработка перезапускается с агентом, моделью и effort её карточки', () =>
  withWorker(async (worker) => {
    await tick(worker)
    assert.deepEqual(starts(), [`orca orchestration worker-start --task 'task_d' --worktree 'name:demo-wt' ${DEV_FLAGS}`])
  }, pilotScene(
    { tasks: { task_d: DEV_CARD }, reviews: { task_r: { devTaskId: 'task_d', devStepId: 'dev', maxRounds: 2, source: 'verdict' } } },
    // Разработка завершена, ревью её отклонило — новый раунд доработки (живую разработку драйвер не перезапускает).
    { tasks: taskRows([['task_r', 'succeeded'], ['task_d', 'succeeded']]), workerList: succeeded('task_r') }
  )))

test('автопилот: перепроверка после правок — проверяющий запускается с его карточкой, а не на умолчании агента', () =>
  withWorker(async (worker) => {
    await tick(worker)
    assert.deepEqual(starts(), ["orca orchestration worker-start --task 'task_r' --worktree 'name:demo-wt' --agent 'codex' --model 'gpt-5' --effort 'high' --json"])
  }, pilotScene(
    {
      tasks: { task_d: DEV_CARD, task_r: { stepId: 'review', agent: 'codex', model: 'gpt-5', effort: 'high', fallback: [] } },
      reviews: { task_r: { devTaskId: 'task_d', devStepId: 'dev', maxRounds: 2, source: 'verdict' } },
      verdicts: { task_r: 'request-changes' }, rounds: { __retry_review_task_d: 1 }
    },
    { tasks: taskRows([['task_r', 'succeeded'], ['task_d', 'succeeded']]) }
  )))

test('автопилот: подшаг упал — целевой шаг перезапускается с карточкой, а не с одним агентом', () =>
  withWorker(async (worker) => {
    await tick(worker)
    assert.deepEqual(starts(), [`orca orchestration worker-start --task 'task_d' --worktree 'name:demo-wt' ${DEV_FLAGS}`])
  }, pilotScene(
    { tasks: { task_d: DEV_CARD }, reviews: { task_c: { devTaskId: 'task_d', devStepId: 'dev', maxRounds: 2, source: 'failure' } } },
    { tasks: taskRows([['task_c', 'failed'], ['task_d', 'succeeded']]) }
  )))

test('автопилот: optional-подшаг по запросу RUN из отчёта — с карточкой шага', () =>
  withWorker(async (worker) => {
    await tick(worker)
    assert.deepEqual(starts(), [`orca orchestration worker-start --task 'task_o' --worktree 'name:demo-wt' ${DEV_FLAGS}`])
  }, pilotScene(
    {
      tasks: { task_o: { stepId: 'plan/research', agent: 'antigravity', model: 'gemini-4-neon', effort: 'high', fallback: [] } },
      optionals: { task_o: { parentTaskId: 'task_p', stepId: 'research' } }
    },
    {
      tasks: taskRows([['task_p', 'succeeded'], ['task_o', 'pending']]),
      workerList: succeeded('task_p'),
      workerRead: JSON.stringify({ ok: true, result: { dispatchId: 'ctx_p', transcript: { messages: [
        { role: 'assistant', blocks: [{ type: 'text', text: 'План готов.\nRUN: research' }] }
      ] } } })
    }
  )))

const FAILOVER_CATALOG = [
  { agent: 'claude', discovered: { models: [{ id: 'opus', label: 'Opus' }] } },
  { agent: 'kimi', discovered: { models: [{ id: 'k2', label: 'K2' }] } },
  { agent: 'codex', discovered: { models: [{ id: 'opus', label: 'Opus' }] } }
].map((row) => JSON.stringify(row)).join('\n')

test('фейловер: модель и effort шага едут на следующий агент, только если тот знает эту модель', () =>
  withWorker(async (worker) => {
    await tick(worker)
    assert.deepEqual(starts(), ["orca orchestration worker-start --task 'task_a' --worktree 'name:demo-wt' --agent 'kimi' --json"], 'kimi не знает opus — умолчание агента')
    await tick(worker)
    assert.equal(starts().length, 2, 'по одному запуску на тик')
    assert.ok(starts()[1]?.endsWith("--agent 'codex' --model 'opus' --effort 'high' --json"), `codex знает opus — модель и effort едут\n${starts()[1]}`)
    await tick(worker)
    assert.equal(starts().length, 2, 'цепочка исчерпана — провал остаётся человеку')
  }, pilotScene(
    { tasks: { task_a: { stepId: 'plan', agent: 'claude', model: 'opus', effort: 'high', fallback: ['kimi', 'codex'] } } },
    { tasks: taskRows([['task_a', 'failed']]), catalogRows: FAILOVER_CATALOG }
  )))

test('фейловер: агента нет в каталоге моделей — модель карточки не отнимаем', () =>
  withWorker(async (worker) => {
    await tick(worker)
    assert.deepEqual(starts(), ["orca orchestration worker-start --task 'task_a' --worktree 'name:demo-wt' --agent 'zcode' --model 'opus' --effort 'high' --json"])
  }, pilotScene(
    { tasks: { task_a: { stepId: 'plan', agent: 'claude', model: 'opus', effort: 'high', fallback: ['zcode'] } } },
    { tasks: taskRows([['task_a', 'failed']]), catalogRows: FAILOVER_CATALOG }
  )))

// ---- брошенные раны: воркспейс удалён -----------------------------------------------------------
const WT_GONE = '/Users/tester/orca/workspaces/demo/gone-wt'
const WT_REBORN = '/Users/tester/orca/workspaces/demo/reborn-wt'
const WT_OWN = '/Users/tester/orca/workspaces/demo/own-wt'
const sweep = () => main.orphanSeams.sweep as (now?: number) => Promise<string[]>
const utc = (text: string): number => Math.floor(Date.parse(`${text.replace(' ', 'T')}Z`) / 1000)
const T0 = 1_000_000
const later = (): number => T0 + main.orphanSeams.confirmMs + 1
const purgedFromEngine = (id: string): boolean => spawned().some((c) => c.includes(`DELETE FROM runs WHERE id = '${id}';`))

test('ран удалённого воркспейса убирается сам — после двух проверок с интервалом', () =>
  withWorker(async (worker, host) => {
    assert.deepEqual(await sweep()(T0), [], 'первая проверка только запоминает кандидата')
    assert.ok(!spawned().some((c) => c.includes('DELETE FROM runs')), 'сразу ничего не удалено')
    assert.deepEqual(await sweep()(later()), ['run_1'], 'вторая проверка, через минуту, удаляет')
    assert.ok(purgedFromEngine('run_1'), 'записи рана в движке удалены')
    assert.equal(host.data().storage['auto.run_1'], undefined, 'мета плагина чиста')
  }, {
    storage: { 'auto.run_1': { worktreePath: WT_GONE, worktreeName: 'gone-wt', repoPath: '/x/biz.erp' } },
    orphanStat: `gone||${WT_GONE}`
  }))

test('воркспейс удалили и подняли заново: раны прежней жизни уходят, ран создавший этот ворктри — остаётся', () =>
  withWorker(async () => {
    assert.deepEqual(await sweep()(T0), [])
    assert.deepEqual(await sweep()(later()), ['run_1'], 'run_1 создан за час до рождения каталога — он из прежнего воркспейса')
    assert.ok(purgedFromEngine('run_1') && !purgedFromEngine('run_2'), 'run_2 создан за 7 секунд до каталога — это его ворктри')
  }, {
    runList: '{"ok":true,"result":{"runs":[{"runId":"run_1","objective":"A"},{"runId":"run_2","objective":"B"}]}}',
    // created движка: run_1 — 10:00, run_2 — 11:00 (UTC)
    storage: {
      'auto.run_1': { worktreePath: WT_REBORN, worktreeName: 'reborn-wt', repoPath: '/x/biz.erp' },
      'auto.run_2': { worktreePath: WT_OWN, worktreeName: 'own-wt', repoPath: '/x/biz.erp' }
    },
    orphanStat: [`born|${utc('2026-11-17 10:00:00') + 3600}|${WT_REBORN}`, `born|${utc('2026-11-17 11:00:00') + 7}|${WT_OWN}`].join('\n')
  }))

test('активный ран не трогается, каким бы брошенным он ни выглядел', () =>
  withWorker(async () => {
    assert.deepEqual(await sweep()(T0), [])
    assert.deepEqual(await sweep()(later()), [], 'у рана живой терминал координатора — не удаляем')
    assert.ok(!spawned().some((c) => c.includes('DELETE FROM runs')))
  }, {
    storage: { 'auto.run_1': { worktreePath: WT_GONE, worktreeName: 'gone-wt', repoPath: '/x/biz.erp' } },
    orphanStat: `gone||${WT_GONE}`,
    // id | handle терминала | orca-сессия | generation | consumer_generation
    coordinators: 'run_1|term_live|||1',
    terminals: JSON.stringify({ ok: true, result: { terminals: [{ handle: 'term_live', title: 'Terminal 2', agentIdentity: 'claude' }] } })
  }))

const chatSession = (state: string): string =>
  JSON.stringify({ ok: true, result: { agents: [{ kind: 'chat', agent: 'claude', state, orcaSessionId: 'sess_coord', worktreeId: 'wt:gone' }] } })
const SESSION_RUN = {
  storage: { 'auto.run_1': { worktreePath: WT_GONE, worktreeName: 'gone-wt', repoPath: '/x/biz.erp' } },
  orphanStat: `gone||${WT_GONE}`,
  // id | handle | orca-сессия | generation | consumer_generation: координатор — чат
  coordinators: 'run_1||sess_coord|1|1'
}

for (const state of ['working', 'waiting', 'blocked']) {
  test(`координатор сейчас ${state} — ран не трогаем`, () =>
    withWorker(async () => {
      assert.deepEqual(await sweep()(T0), [])
      assert.deepEqual(await sweep()(later()), [], 'координатор занят — ран не удалён')
      assert.ok(!spawned().some((c) => c.includes('DELETE FROM runs')))
    }, { ...SESSION_RUN, agentList: chatSession(state) }))
}

test('спящий чат координатора (done) мёртвый ран не спасает', () =>
  withWorker(async () => {
    assert.deepEqual(await sweep()(T0), [])
    assert.deepEqual(await sweep()(later()), ['run_1'], 'Орка держит чаты неделями — это не активность')
  }, { ...SESSION_RUN, agentList: chatSession('done') }))

test('терминал-помощник моста не спасает мёртвый ран и не считается его координатором', () =>
  withWorker(async (worker) => {
    const runs = await worker.request('runs.list')
    assert.equal(runs.runs.find((r) => r.runId === 'run_1')?.hasCoordinator, false, 'помощник — не сессия координатора')
    assert.deepEqual(await sweep()(T0), [])
    assert.deepEqual(await sweep()(later()), ['run_1'])
  }, {
    storage: { 'auto.run_1': { worktreePath: WT_GONE, worktreeName: 'gone-wt', repoPath: '/x/biz.erp' } },
    orphanStat: `gone||${WT_GONE}`,
    coordinators: 'run_1|term_helper9|||1',
    terminals: JSON.stringify({ ok: true, result: { terminals: [{ handle: 'term_helper9', title: 'workflow-view-runner' }] } })
  }))

test('голый шелл, записанный движком координатором (бывший помощник после перезапуска Орки), — не сессия', () =>
  withWorker(async (worker) => {
    const runs = await worker.request('runs.list')
    assert.equal(runs.runs.find((r) => r.runId === 'run_1')?.hasCoordinator, false, 'терминал без агента — не координатор')
    assert.deepEqual(await sweep()(T0), [])
    assert.deepEqual(await sweep()(later()), ['run_1'])
  }, {
    storage: { 'auto.run_1': { worktreePath: WT_GONE, worktreeName: 'gone-wt', repoPath: '/x/biz.erp' } },
    orphanStat: `gone||${WT_GONE}`,
    coordinators: 'run_1|term_shell8|||1',
    terminals: JSON.stringify({ ok: true, result: { terminals: [{ handle: 'term_shell8', title: 'Terminal 8' }] } }) // у голого шелла поля agentIdentity нет вовсе
  }))

test('каталога нет, но Орка ещё знает воркспейс — ран остаётся', () =>
  withWorker(async () => {
    assert.deepEqual(await sweep()(T0), [])
    assert.deepEqual(await sweep()(later()), [], 'список Орки важнее файловой системы: том мог просто не смонтироваться')
  }, {
    storage: { 'auto.run_1': { worktreePath: WT_GONE, worktreeName: 'gone-wt', repoPath: '/x/biz.erp' } },
    orphanStat: `gone||${WT_GONE}`,
    workspaces: [{ id: 'wt:gone', kind: 'worktree', name: 'gone-wt', path: WT_GONE, branch: 'feat/x', project: 'repo:1', hostId: 'local' }]
  }))

test('уборку можно выключить настройкой purgeOrphans — тогда брошенные раны остаются', () =>
  withWorker(async () => {
    assert.deepEqual(await sweep()(T0), [])
    assert.deepEqual(await sweep()(later()), [], 'выключено — ничего не удаляется')
    assert.ok(!spawned().some((c) => c.includes('DELETE FROM runs')))
  }, {
    storage: { 'auto.run_1': { worktreePath: WT_GONE, worktreeName: 'gone-wt', repoPath: '/x/biz.erp' } },
    orphanStat: `gone||${WT_GONE}`,
    settings: { purgeOrphans: false }
  }))

test('путь, вычисленный по имени (ран без записанного пути), уборка не рассматривает', () =>
  withWorker(async () => {
    assert.deepEqual(await sweep()(T0), [])
    assert.deepEqual(await sweep()(later()), [])
    assert.ok(!spawned().some((c) => c.includes('DELETE FROM runs')))
  }, {
    storage: { 'auto.run_1': { repoPath: '/x/biz.erp', worktreeName: 'ghost-wt' } },
    orphanStat: `gone||/Users/tester/orca/workspaces/biz.erp/ghost-wt`
  }))

// ---- адрес проекта через симлинк (переезд на другой логин) --------------------------------------
test('адрес проекта через симлинк: помощник создаётся в воркспейсе проекта, а не selector_not_found', () => {
  // Как на новом Маке: старый домашний каталог — симлинк, реестр Орки отдаёт адрес через него,
  // а воркспейс зарегистрирован по настоящему адресу. macOS: сам tmpdir лежит за симлинком —
  // берём настоящий адрес, чтобы сравнивать не две разные записи одного каталога.
  const real = realpathSync.native(mkdtempSync(join(tmpdir(), 'wfv-real-')))
  const link = join(tmpdir(), `wfv-link-${process.pid}-${Date.now()}`)
  symlinkSync(real, link, 'dir')
  return withWorker(async (worker, host) => {
    try {
      const { project } = await worker.request('project.current') as { project: { path: string } | null }
      assert.equal(project?.path, real, 'адрес проекта из реестра приведён к настоящему')
      await worker.request('gate.resolve', { gateId: 'gate_1', resolution: 'approve' })
      const created = host.callsOf('terminal.create') as Array<{ workspaceId?: string }> | undefined
      assert.equal(created?.length, 1, 'терминал-помощник создан host-вызовом')
      assert.equal(created?.[0]?.workspaceId, 'w1', 'в воркспейсе проекта')
      assert.ok(!spawned().some((c) => c.includes('orca terminal create')), 'резервная команда CLI не понадобилась — именно она падала с selector_not_found')
    } finally {
      rmSync(link, { force: true })
      rmSync(real, { recursive: true, force: true })
    }
  }, { repoPath: link, workspaces: [{ id: 'w1', kind: 'worktree', name: 'biz.erp', path: real, branch: 'master', project: 'repo:1', hostId: 'local' }] })
})

// ---- создание ворктри при подъёме рана --------------------------------------------------------
// Сцена переезда: реестр Орки знает проект через симлинк, панель передаёт настоящий адрес.
async function raiseInTemp(
  fn: (r: { real: string; link: string; worker: Awaited<ReturnType<typeof mountWorker>>; host: MockHost; job: () => Promise<any> }) => Promise<void>,
  scene: (dirs: { real: string; link: string }) => Record<string, unknown> = () => ({})
): Promise<void> {
  const real = realpathSync.native(mkdtempSync(join(tmpdir(), 'wfv-proj-')))
  const link = join(tmpdir(), `wfv-plink-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`)
  symlinkSync(real, link, 'dir')
  try {
    return await withWorker(async (worker, host) => {
      const job = async (): Promise<any> => {
        const { jobId } = await worker.request('template.instantiate', {
          source: 'library', projectPath: real, templateId: 'demo',
          objective: 'цель Z', baseBranch: null, worktreeName: 'demo-wt', agent: ''
        })
        let j = null
        for (let i = 0; i < 60; i++) {
          await new Promise((r) => setTimeout(r, 50))
          j = (await worker.request('job.get', { jobId })).job
          if (j && j.status !== 'running') break
        }
        return j
      }
      await fn({ real, link, worker, host, job })
    }, scene({ real, link }))
  } finally {
    rmSync(link, { force: true })
    rmSync(real, { recursive: true, force: true })
  }
}

test('подъём рана: репозиторий выбирается по id, когда реестр знает проект через симлинк', () =>
  raiseInTemp(async ({ job }) => {
    const j = await job()
    assert.equal(j.status, 'done', j.error ?? '')
    const create = spawned().find((c) => c.includes('orca worktree create'))
    assert.ok(create, 'ворктри создаётся')
    assert.ok(create.includes("--repo 'id:r1'"), 'селектор репозитория — id, а не адрес: ' + create.slice(0, 120))
    assert.ok(!create.includes('|| true'), 'отказ создания больше не глушится')
    assert.equal(spawned().filter((c) => c.includes('orca agent launch')).length, 1, 'координатор запущен в созданном ворктри')
  }, (dirs) => ({ repoPath: dirs.link })))

test('подъём рана: реестр не знает адрес проекта — подъём останавливается с причиной, а не молчит', () =>
  raiseInTemp(async ({ job }) => {
    const j = await job()
    assert.equal(j.status, 'failed')
    assert.ok(/не создан: repo_not_found/.test(j.error), 'в отчёте — ответ Орки, а не обрывок команды: ' + j.error)
    assert.equal(spawned().filter((c) => c.includes('orca agent launch')).length, 0, 'координатора не запускают в несуществующий ворктри')
  }, () => ({ repoPath: '/elsewhere/another-checkout' })))

test('подъём рана: имя свободного воркспейса без ранов используется повторно — без создания', () =>
  raiseInTemp(async ({ job }) => {
    const j = await job()
    assert.equal(j.status, 'done', j.error ?? '')
    assert.equal(spawned().filter((c) => c.includes('orca worktree create')).length, 0, 'существующий ворктри не пересоздаётся')
    const launch = spawned().find((c) => c.includes('orca agent launch'))
    assert.ok(launch?.includes(`path:${WS_ROOT}/demo-wt`), 'координатор стартует в существующем ворктри')
  }, () => ({
    workspaces: [{ id: 'w9', kind: 'worktree', name: 'demo-wt', path: `${WS_ROOT}/demo-wt`, branch: 'feat/x', project: 'repo:1', hostId: 'local' }]
  })))

test('подъём рана: воркспейс, в котором уже поднимались раны, используется — новая сессия координатора в нём, без суффикса', () =>
  raiseInTemp(async ({ job, host }) => {
    const j = await job()
    assert.equal(j.status, 'done', j.error ?? '')
    assert.equal(spawned().filter((c) => c.includes('orca worktree create')).length, 0, 'новый ворктри рядом не создаётся')
    const launch = spawned().find((c) => c.includes('orca agent launch'))
    assert.ok(launch?.includes(`path:${WS_ROOT}/demo-wt`), 'координатор стартует в существующем воркспейсе')
    const auto = host.data().storage['auto.run_2'] as { worktreeName?: string }
    assert.equal(auto.worktreeName, 'demo-wt', 'ран помнит имя воркспейса — по нему стартуют воркеры')
  }, (dirs) => ({
    repoPath: dirs.link, // реестр знает проект — создание ворктри прошло бы, но его нет
    // в этом воркспейсе уже поднимался ран
    storage: { 'runmeta.run_1': { projectPath: '/Users/tester/PhpstormProjects/biz.erp', worktreePath: `${WS_ROOT}/demo-wt` } },
    workspaces: [{ id: 'w9', kind: 'worktree', name: 'demo-wt', path: `${WS_ROOT}/demo-wt`, branch: 'feat/x', project: 'repo:1', hostId: 'local' }]
  })))

test('подъём рана: два рана в одном воркспейсе — бриф у каждого свой, чужой не перезаписывается', () => {
  // Очередь id ранов: мок отвечает на каждый run-create следующим id — сцена читает её снаружи колбэка.
  const ids = ['run_2', 'run_3']
  const queue = [...ids]
  return withWorker(async (worker, host) => {
    for (const runId of ids) {
      const { jobId } = await worker.request('template.instantiate', {
        source: 'library', projectPath: null, templateId: 'demo',
        objective: `цель ${runId}`, baseBranch: null, worktreeName: 'demo-wt', agent: ''
      })
      let job = null
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 50))
        job = (await worker.request('job.get', { jobId })).job
        if (job && job.status !== 'running') break
      }
      assert.equal(job.status, 'done', `${runId}: ` + (job.error ?? ''))
    }
    const files = spawned().filter((c) => c.includes('base64 -d >')).map((c) => (c.match(/coordinator-brief\.(run_\d+)\.md/) || [])[1]).filter(Boolean)
    assert.deepEqual([...new Set(files)].sort(), ['run_2', 'run_3'], 'у каждого рана — свой файл брифа: ' + files.join(','))
    for (const runId of ids) {
      const own = briefWrites(runId)
      assert.ok(own.length > 0 && own.every((c) => briefOf(c).includes(`Ты координатор рана ${runId}.`)), `бриф ${runId} называет свой ран`)
      const auto = host.data().storage[`auto.${runId}`] as { worktreeName?: string }
      assert.equal(auto.worktreeName, 'demo-wt', 'оба рана живут в одном воркспейсе')
    }
    assert.equal(spawned().filter((c) => c.includes('orca worktree create')).length, 0, 'второй ворктри не создаётся')
  }, {
    runId: () => queue.shift() ?? 'run_extra',
    workspaces: [{ id: 'w9', kind: 'worktree', name: 'demo-wt', path: `${WS_ROOT}/demo-wt`, branch: 'feat/x', project: 'repo:1', hostId: 'local' }]
  })
})

test('↻ бриф рана, поднятого до раздельных брифов, обновляет и старый общий файл — координатор знает старый путь', () =>
  withWorker(async (worker) => {
    const answer = await worker.request('run.brief.refresh', { runId: 'run_1' })
    assert.equal(answer.briefRel, '.orca/coordinator-brief.run_1.md')
    const write = spawned().filter((c) => c.includes('base64 -d >')).at(-1) ?? ''
    const dir = `${WS_ROOT}/demo-wt/.orca`
    assert.ok(write.includes(`> '${dir}/coordinator-brief.run_1.md'`), 'свой файл записан: ' + write.slice(-160))
    assert.ok(write.includes(`&& cp '${dir}/coordinator-brief.run_1.md' '${dir}/coordinator-brief.md'`), 'старый общий файл обновлён тем же текстом: ' + write.slice(-160))
    assert.ok(briefOf(write).includes('Ты координатор рана run_1.'), 'бриф — этого рана')
  }, {
    storage: {
      'runmeta.run_1': { projectPath: null, templateId: 'demo', objective: 'цель' },
      // Состояние рана, поднятого до раздельных брифов: без briefRel.
      'auto.run_1': { worktreeName: 'demo-wt', worktreePath: `${WS_ROOT}/demo-wt`, repoPath: null, driver: 'coordinator' }
    }
  }))

test('подъём рана: вписана папка воркспейса, а не его имя — ран запоминает имя (по нему Орка находит воркспейс)', () =>
  raiseDemo(async ({ job, host }) => {
    assert.equal(job.status, 'done', job.error ?? '')
    assert.equal(spawned().filter((c) => c.includes('orca worktree create')).length, 0, 'воркспейс найден по папке — не создаётся')
    const launch = spawned().find((c) => c.includes('orca agent launch')) ?? ''
    assert.ok(launch.includes(`path:${WS_ROOT}/momento-re`), 'координатор стартует в этом воркспейсе')
    assert.ok(!launch.includes('name:momento-re'), 'селектор name: по папке Орка не понимает — в брифе его нет')
    assert.ok(briefOf(briefWrites('run_2')[0] ?? '').includes('name:YCLPRODUCT-68'), 'воркерам — имя воркспейса')
    const auto = host.data().storage['auto.run_2'] as { worktreeName?: string; worktreePath?: string | null }
    assert.equal(auto.worktreeName, 'YCLPRODUCT-68', 'состояние рана хранит displayName')
    assert.equal(auto.worktreePath, `${WS_ROOT}/momento-re`, 'путь воркспейса известен сразу — панель привяжет ран и до запуска координатора')
  }, {
    worktreeName: 'momento-re',
    workspaces: [{ id: 'w9', kind: 'worktree', name: 'YCLPRODUCT-68', path: `${WS_ROOT}/momento-re`, branch: 'YCLPRODUCT-68', project: 'repo:1', hostId: 'local' }]
  }))
