// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export {}

export type WfStatus = 'pending' | 'ready' | 'dispatched' | 'blocked' | 'succeeded' | 'failed' | 'unknown'

export type WfTask = {
  id: string
  title: string
  status: WfStatus
  deps: string[]
  dispatchId: string | null
  agent: string | null
  /** Model the step is configured to run on (from the template/instantiate), when known. */
  model: string | null
  /** Failover chain for the step: agents left to try when it fails. */
  fallback: string[]
  /** The owning block step for sub-step tasks (test-api inside tests); null for main steps. */
  parentTaskId: string | null
  /** Flow position from the template (AutoState stamp); the panel sorts by it — the CLI's
   *  task-list order is not stable. */
  order: number | null
  /** Optional sub-step: skippable by the coordinator; a never-started one renders as skipped. */
  optional: boolean
  /** Swarm (from the worker card): concurrent instances of this worker allowed in a run. */
  swarm: WfSwarm
  /** A review unit (on_reject owner): its attempts owe a VERDICT — an attempt without one
   *  renders a neutral dot instead of a green check. Non-review workers' success is the
   *  signal itself. */
  expectsVerdict: boolean
  /** Задача закрыта БЕЗ выполнения (в движке она completed): пропуск через гейт с опцией skip,
   *  закрытие координатором с пометкой «ПРОПУЩЕН» или закрытие без единого запуска. Панель
   *  рисует «пропущен», в выполненные не считает. Кто закрыл — `skippedBy`. */
  skipped: boolean
  /** Источник «закрыта без выполнения»: 'gate' — запись плагина `skipped.<run>` (решение
   *  человека по гейту); 'marked' — результат задачи в движке начинается с «ПРОПУЩЕН»;
   *  'unstarted' — у completed-задачи нет ни одного диспетчера. */
  skippedBy?: 'gate' | 'marked' | 'unstarted' | null
  /** Почему задача закрыта без выполнения — начало её результата в движке. */
  skipNote?: string | null
}

export type WfGate = {
  id: string
  taskId: string
  taskTitle: string
  question: string
  options: string[]
  status: 'pending' | 'resolved'
  /** The picked option once resolved; null while pending. */
  resolution: string | null
  /** Из шаблона (движок этого поля не знает): on_skip.goto шага, чей гейт это держит. */
  onSkip: { goto: string } | null
}

export type WfWorker = {
  dispatchId: string
  taskId: string | null
  taskTitle: string | null
  state: string
  /** Review verdict parsed once when the attempt's report was first read; null until known. */
  verdict: 'approve' | 'request-changes' | null
}

export type WfRun = {
  runId: string
  objective: string
  /** The repo this Run belongs to, when known (set at instantiate time, or bound by hand). */
  projectPath: string | null
  /** The run's own worktree — the session the run is bound to; null for legacy runs. */
  worktreePath: string | null
  /** created_at из orchestration.db ('YYYY-MM-DD HH:MM:SS'), null при недоступной базе.
   *  Несколько ранов могут делить один ворктри — панель привязывается к живому. */
  createdAt: string | null
  /** updated_at рана: свежесть активности (задачи/гейты менялись) — тай-брейк привязки. */
  updatedAt: string | null
  /** У рана есть живая сессия координатора (handle или привязанный orca-сторк): удаление
   *  оставит агента без рана — в истории помечается и предупреждает. */
  hasCoordinator: boolean
  /** Сколько воркеров рана прямо работают ('starting'/'ready'): удаление такого рана отклоняется. */
  liveWorkers: number
  /** Orca-сессия координатора рана (`runs.coordinator_orca_session_id`). По ней панель узнаёт,
   *  какой ран показать, когда координатор начал работать: событие `agent.status.changed`
   *  называет сессию, а не ран. */
  coordinatorSessionId?: string | null
  /** Терминал координатора (`runs.coordinator_handle`) — для рана, который ведёт агент в терминале. */
  coordinatorTerminal?: string | null
}

export type WfSnapshot = {
  at: number
  run: WfRun | null
  tasks: WfTask[]
  gates: WfGate[]
  workers: WfWorker[]
  error: string | null
  /** Auto-pilot state for this run; null when the run was not raised by it. */
  pilot: {
    on: boolean
    stopped: string | null
    actions: number
    /** 'coordinator' — a live agent session leads the run; 'autopilot' — the plugin's code. */
    driver: 'coordinator' | 'autopilot'
    coordinatorTerminal: string | null
    /** Кем запущен координатор: `source` — 'form' (агент выбран в форме), 'card' (по карточке
     *  координатора), 'default' (ни карточки, ни выбора). У ранов, поднятых раньше, нет. */
    coordinator?: { agent: string; model: string | null; effort: string | null; source: 'form' | 'card' | 'default' } | null
  } | null
}

export type WfJob = {
  id: string
  kind: 'instantiate'
  label: string
  status: 'running' | 'done' | 'failed'
  step: string
  runId: string | null
  error: string | null
}

export type WfSettings = {
  /** Вписанный каталог библиотеки; пусто — встроенная библиотека плагина. */
  libraryDir: string
  refreshMs: number
  defaultAgent: string
  /** Каталог, который воркер читает прямо сейчас. */
  libraryResolved: string
  /** Встроенная библиотека: только для чтения. */
  libraryBundled: boolean
  /** Вписанный каталог, которого нет на диске — из-за него работает встроенная. */
  libraryMissing: string | null
}

/** Рой: разрешены ли параллельные инстансы воркера и сколько их максимум.
 *  Отсутствие swarm в карточке = рой выключен (один живой инстанс). */
export type WfSwarm = { enabled: boolean; limit: number | null }

export type WfStep = {
  id: string
  title: string | null
  /** aip-style: reference to a specialist file (`.orca/specialists/<slug>.yaml`). */
  /** When the sub runs relative to its parent: before_start (до старта воркера),
   *  parallel (параллельно с ним), before_end (после его работы, до потребления отчёта —
   *  верификация внутри шага), after_end (после отчёта). Defaults: required -> before_start,
   *  optional -> after_end; 'after' остаётся легаси-именем after_end. */
  phase: 'before_start' | 'parallel' | 'before_end' | 'after_end'
  specialist: string | null
  agent: string | null
  model: string | null
  effort: string | null
  /** Failover chain: agents to retry this step on, in order, when it fails. */
  fallback: string[]
  spec: string | null
  /** Path relative to the workflows dir; the editor keeps it, the worker resolves it. */
  specFile: string | null
  deps: string[]
  /** "This step does not start until a human answers." On a barrier step it gates the first
   *  materialized step after it (the explicit multi-target form). */
  gate: { question: string; options: string[] } | null
  onReject: { goto: string; maxRounds: number } | null
  /** С гейтом, где есть опция `skip`: шаг, с которого флоу продолжится после пропуска. Всё между
   *  удерживаемым шагом и ним пропускается. null — пропускается только удерживаемый шаг. */
  onSkip: { goto: string } | null
  /** Block children (`sub:`): parallel by default; optional ones start only on RUN: request. */
  sub: WfSubStepLike[]
  /** Swarm (from the worker card): concurrent instances of this worker allowed in a run. */
  swarm: WfSwarm
}

export type WfSubStepLike = {
  id: string
  title: string | null
  specialist: string | null
  agent: string | null
  model: string | null
  effort: string | null
  fallback: string[]
  spec: string | null
  specFile: string | null
  deps: string[]
  optional: boolean
}

export type WfSpecialist = {
  slug: string
  agent: string
  model: string | null
  effort: string | null
  fallback: string[]
  spec: string | null
  error: string | null
  /** Swarm: concurrent instances of this worker allowed in one run. */
  swarm: WfSwarm
  /** Откуда карточка: '.orca/workers' проекта или библиотека. */
  origin?: 'project' | 'library'
  /** Путь файла карточки относительно `.orca/workers` (`plan/web-searcher.yaml`): править и
   *  удалять карточку нужно в её файле. */
  file?: string | null
}

export type WfTemplate = {
  id: string
  title: string
  source: 'library' | 'project'
  sourcePath: string | null
  file: string
  steps: WfStep[]
  error: string | null
  /** Папка карточек воркеров этого флоу, заданная в шаблоне (поле `workers`). Без поля флоу
   *  смотрит в папку с именем своего id (`workerFolderOf`). */
  workers?: string | null
  /** Папка, из которой шаблон реально взял карточки (явная или названная его id); null —
   *  папки нет или она ничего не заменила. Одноимённая карточка из неё заменяет общую; своей
   *  нет — работает общая. */
  workersFolder?: string | null
  /** Id шагов, чья папка (`.orca/workers/<id шага>/`) заменила хоть одну карточку своих воркеров. */
  stepFolders?: string[]
  /** Step workers with no card in .orca/workers — the template needs them before a run. */
  missingWorkers: string[]
  /** Проектный шаблон: воркеры без карточки в проекте — работают карточкой из библиотеки.
   *  Пусто для шаблонов самой библиотеки. */
  libraryWorkers?: string[]
  /** Карточка координатора этого шаблона (`coordinator-<id>`, нет — общий `coordinator`):
   *  панель подписывает ею вариант «по карточке» и правит её из формы. null — карточки нет. */
  coordinator?: WfCoordinatorCard | null
  /** Общая карточка `coordinator` — чтобы переключиться на неё в форме, не потеряв её промпт. */
  coordinatorGeneral?: WfCoordinatorCard | null
}

/** Карточка координатора: кто ведёт ран и содержимое карточки. */
export type WfCoordinatorCard = {
  slug: string
  agent: string
  model: string | null
  effort: string | null
  /** Откуда карточка: '.orca/workers' проекта или библиотека (библиотечную править нельзя —
   *  в проекте заводится своя). */
  origin?: 'project' | 'library'
  /** Текст карточки (`prompt:`). */
  spec?: string | null
  swarm?: WfSwarm
  fallback?: string[]
}

declare module 'orca' {
  interface PluginRequests {
    /** Runs known to Orca (newest first). */
    'runs.list': { output: { runs: WfRun[]; error: string | null } }
    /** Workspaces for worker placement (task start). */
    'workspaces.list': {
      output: { workspaces: { id: string; kind: string; name: string; path: string; branch: string | null }[] }
    }
    /** Projects (repositories) known to Orca; templates bind to these, not to workspaces. */
    'projects.list': {
      output: { projects: { repoId: string; name: string; path: string }[] }
    }
    /** The project the panel is scoped to: the focused workspace's project when it is a
     *  workflow project (templates, workers or runs), else the project of the most recent
     *  run; null when nothing resolves. `isWorkflow` says whether the scoped project has
     *  templates, workers or runs — the panel persists only such projects. */
    'project.current': {
      output: { project: { repoId: string; name: string; path: string } | null; isWorkflow: boolean }
    }
    /** Fresh orchestration snapshot for a Run (runId null = latest runs summary only). */
    'state.get': { input: { runId: string | null }; output: WfSnapshot }
    /** Resolve a pending decision gate. */
    'gate.resolve': {
      input: { gateId: string; resolution: string; runId?: string | null; question?: string | null }
      /** `by`: кто закрывает гейт — 'coordinator' (письмо из панели будит его и приносит готовую
       *  команду; ран остаётся у него) или 'panel' (рана без координатора). `resolved` — гейт
       *  закрыт к моменту ответа; `warning` — Орка не смогла доставить письмо сейчас. */
      output: {
        ok: true
        by: 'coordinator' | 'panel'
        resolved: boolean | null
        warning: string | null
        skipped: string[]
        resumeAt: string | null
      }
    }
    /** Start a ready task's worker; model/effort/worktree optional overrides. */
    'task.start': {
      input: { taskId: string; agent: string; model: string | null; effort: string | null; worktree: string }
      output: { dispatchId: string; state: string }
    }
    /** Workflow templates from the library or a project's .orca/workflows/. */
    'template.list': { input: { source: 'library' | 'project'; projectPath: string | null }; output: { templates: WfTemplate[] } }
    /** Materialize a template into a Run + task DAG + gates; answers a job id at once. */
    'template.instantiate': {
      input: {
        source: 'library' | 'project'
        projectPath: string | null
        templateId: string
        objective: string
        baseBranch: string | null
        worktreeName: string
        /** Агент, выбранный в форме: им запускается координатор. Пусто или нет — по карточке
         *  координатора, без карточки — агент по умолчанию из настроек. */
        agent?: string | null
        /** Модель из формы: координатору — при выбранном агенте; шагам того же агента без своей
         *  модели — как запасная. */
        raiseModel?: string | null
        /** Погружение координатора из формы — Орка принимает effort только вместе с моделью. */
        raiseEffort?: string | null
      }
      output: { jobId: string }
    }
    /** Copy a template file between library and a project's .orca/workflows/. */
    'template.copy': {
      input: { from: 'library' | 'project'; to: 'library' | 'project'; templateId: string; fromProjectPath: string | null; toProjectPath: string | null }
      output: { ok: true }
    }
    /** Open a project template in Orca — the graph editor for .workflow.yaml. */
    'template.edit': {
      input: { projectPath: string; templateId: string }
      output: { opened: true }
    }
    /** Jobs (long operations) keyed by id. */
    'job.get': { input: { jobId: string }; output: { job: WfJob | null } }
    /** Plugin settings the Settings tab shows and saves. `libraryDir` — вписанный каталог
     *  библиотеки: пусто = встроенная библиотека плагина (`workflows/` и `workers/` в его
     *  папке). `libraryResolved` — что реально читается; `libraryBundled` — читать можно,
     *  писать (копировать «в библиотеку», удалять) нельзя: обновление подменяет папку плагина. */
    'settings.get': { output: WfSettings }
    'settings.save': { input: { libraryDir: string; refreshMs: number; defaultAgent: string }; output: WfSettings }
    /** Specialists of a project (.orca/specialists) — the editor's dropdowns and manager. */
    'workers.list': { input: { projectPath: string }; output: { workers: WfSpecialist[] } }
    /** Create or update one specialist file; slug names the file. `fallback` — цепочка
     *  фейловера, чтобы переписанная из панели карточка её не теряла; `swarm` — рой. */
    'workers.save': {
      input: {
        projectPath: string
        slug: string
        agent: string
        model: string | null
        effort: string | null
        spec: string
        fallback?: string[]
        swarm?: { enable?: boolean; limit?: number | null }
        /** Файл существующей карточки относительно `.orca/workers` — правка идёт в него; без
         *  поля новый воркер заводится в корне как `<slug>.yaml`. */
        file?: string
      }
      output: { ok: true; file: string }
    }
    /** Cards of the project that lost to a same-named card of the same directory (the
     *  shallowest file wins): they sit on disk without any effect. */
    'workers.listSmart': {
      input: { slugs: string[]; workers?: string }
      output: { workers: WfSpecialist[]; projectPath: string | null; shadowed: Array<{ file: string; by: string }>; all?: WfSpecialist[] }
    }
    /** Delete a specialist file; refuses while any project template still references it. */
    'workers.delete': {
      input: { projectPath: string; slug: string; file?: string }
      output: { ok: true }
    }
    /** Модели из каталога Орки (по агентам) и агенты, которые Орка умеет запускать —
     *  `orca agent installed`: их и принимают карточки и форма подъёма рана. */
    'models.list': {
      output: {
        /** Модель каталога: `label` — имя, каким его видит Орка (алиас `opus` → «glm-5.4»);
         *  `efforts` — уровни погружения, которые модель поддерживает, `effortsKnown` — каталог
         *  их знает; `defaultEffort` — умолчание агента для этой модели. */
        models: Array<{
          id: string
          label: string
          agent: string
          efforts: string[]
          effortsKnown: boolean
          defaultEffort: string | null
          isDefault: boolean
        }>
        /** Агент из `orca agent installed`; `efforts` — уровни погружения при запуске, когда они
         *  не зависят от модели (у antigravity — low/medium/high: Орка отклоняет xhigh, даже если
         *  каталог моделей его перечисляет); null — уровни смотреть у модели. */
        agents: Array<{ id: string; name: string; default: boolean; efforts: string[] | null }>
      }
    }
    /** A worker's report for one step (bounded transcript tail). */
    'task.report': { input: { dispatchId?: string; runId?: string; taskId?: string }; output: { report: string } }
    /** Wake the auto-pilot of a stopped run (clears the stop reason). */
    'pilot.resume': { input: { runId: string }; output: { ok: true } }
    /** Retry a Run from a step: resets it and everything downstream; autopilot continues. */
    /** Retry a Run from a step: resets it and everything downstream; the coordinator does it
     *  by mail from the panel when the run has one, otherwise the panel resets itself. */
    'task.retry': {
      input: { runId: string; taskId: string }
      output: { ok: true; reset: string[]; by: 'coordinator' | 'panel'; warning: string | null }
    }
    /** The graph editor pushes its current document: parsed locally, no bridge involved. */
    'templates.updated': { input: { projectPath: string; yaml: string }; output: { template: WfTemplate } }
    /** Bind a Run to a project (for runs raised before instantiate recorded it). */
    'run.meta.set': { input: { runId: string; projectPath: string }; output: { ok: true } }
    /** Write one panel-UI storage key (html.*), for scripts and shots. */
    'ui.set': { input: { key: string; value: string | number | boolean | null }; output: { ok: true } }
    /** Remember which agent ran each task of a legacy Run (raised before step configs
     *  existed), so the panel can show the agents' icons. */
    'run.agents.set': { input: { runId: string; agents: Record<string, string> }; output: { ok: true } }
    /** Drops the stored bridge terminal; the next command recreates it. */
    'bridge.reset': { output: { ok: true } }
    /** Bridge state for the Settings tab. */
    'bridge.info': { output: { terminalId: string | null } }
  }
  interface PluginPanelEvents {
    /** Posted after a snapshot refresh changed something the panel shows. */
    'state.changed': { at: number; pendingGates: number; readyTasks: number }
    /** Posted on instantiate job progress. */
    'job.progress': { job: WfJob }
    /** Posted when the graph editor changed a project template: the panel swaps it in
     *  without touching the bridge. */
    'templates.changed': { projectPath: string; template: WfTemplate }
  }
}
