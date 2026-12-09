// Core editor logic: decode/emit round-trip through the real parser, validation, layout.
import { assert, test } from 'orca/testing'
import { autoLayout, decode, emit, mergeGraphs, modelsForAgent, orderWorkers, validate, workerSlugsOf } from './core'
import { parseTemplate } from '../workflow'
import { parseYaml } from '../yaml'

const YAML = `id: demo
title: 'Демо'
steps:
  - id: plan
    title: 'План'
    agent: claude
    specFile: specs/plan.md
  - { id: rev, agent: claude, specFile: specs/rev.md, deps: [plan] }
  - id: dev
    agent: claude
    model: some-model
    specFile: specs/dev.md
    deps: [rev]
    gate:
      question: 'План готов?'
      options: [approve, request-changes]
    on_reject: { goto: dev, max_rounds: 2 }
`

test('decode: шаги, гейты, on_reject', () => {
  const graph = decode(YAML)
  assert.equal(graph.parseError, null)
  assert.equal(graph.steps.length, 3)
  const dev = graph.steps.find((s) => s.id === 'dev')
  assert.equal(dev?.gate?.question, 'План готов?')
  assert.deepEqual(dev?.deps, ['rev'])
  assert.equal(dev?.onReject?.goto, 'dev')
  assert.equal(dev?.specFile, 'specs/dev.md')
})

test('emit → parseTemplate: round-trip без потерь', () => {
  const graph = decode(YAML)
  graph.layout = { plan: { x: 10, y: 20 }, rev: { x: 220, y: 20 }, dev: { x: 430, y: 20 } }
  const text = emit(graph)
  assert.ok(text.includes('# workflow-view: layout plan:10,20; rev:220,20; dev:430,20'), 'layout-комментарий')
  const again = decode(text)
  assert.equal(again.parseError, null)
  assert.equal(again.steps.length, 3)
  const dev = again.steps.find((s) => s.id === 'dev')
  assert.equal(dev?.gate?.question, 'План готов?')
  assert.deepEqual(dev?.gate?.options, ['approve', 'request-changes'])
  assert.equal(dev?.model, 'some-model')
  assert.equal(dev?.onReject?.maxRounds, 2)
  assert.deepEqual(again.layout.dev, { x: 430, y: 20 })
  // Эмиттер пишет валидный файл и для парсера шаблонов.
  assert.equal(parseTemplate('x', parseYaml(text)).steps.length, 3)
})

test('emit: инлайн-спека и русские кавычки выживают', () => {
  const graph = decode(YAML)
  const plan = graph.steps.find((s) => s.id === 'plan')
  if (plan) {
    plan.specFile = null
    plan.spec = "Строка с 'кавычкой'\nи второй строкой"
  }
  const again = decode(emit(graph))
  assert.equal(again.parseError, null)
  assert.equal(again.steps.find((s) => s.id === 'plan')?.spec, "Строка с 'кавычкой'\nи второй строкой\n")
})

test('decode: битый файл даёт parseError, а не исключение', () => {
  const bad = decode('id: demo\nsteps:\n  - id: x\n    deps: [nope]\n')
  assert.ok(bad.parseError)
  assert.ok(bad.parseError.includes('nope'))
})

test('validate: цикл, битая зависимость, агент без спеки', () => {
  const graph = decode(YAML)
  const dev = graph.steps.find((s) => s.id === 'dev')
  const plan = graph.steps.find((s) => s.id === 'plan')
  if (dev) dev.deps = ['dev'] // self-loop
  if (plan) plan.deps = ['ghost']
  const errors = validate(graph)
  assert.ok(errors.some((e) => e.includes('цикл')), errors.join('; '))
  assert.ok(errors.some((e) => e.includes('ghost')), errors.join('; '))
})

test('autoLayout: вертикально — уровни вниз, параллельные рядом', () => {
  const graph = decode(YAML)
  const layout = autoLayout(graph)
  assert.ok(layout.rev.y > layout.plan.y, 'rev ниже plan')
  assert.ok(layout.dev.y > layout.rev.y, 'dev ниже rev')
  // Параллельные ветки на одном уровне — в строке, бок о бок.
  graph.steps.push({ ...graph.steps[0], id: 'parallel', deps: ['rev'], title: 'Параллельный' })
  const withParallel = autoLayout(graph)
  assert.equal(withParallel.parallel.y, withParallel.dev.y, 'один уровень зависимостей — одна строка')
  assert.ok(Math.abs(withParallel.parallel.x - withParallel.dev.x) > 100, 'стоят рядом по горизонтали')
})

test('mergeGraphs: по id — чужая правка полем, моя — другим полем', () => {
  const base = decode(YAML)
  const outside = decode(YAML)
  const mine = decode(YAML)
  const o = outside.steps.find((s) => s.id === 'dev')
  const m = mine.steps.find((s) => s.id === 'dev')
  if (o?.gate) o.gate.question = 'Чужой вопрос?'
  if (m) m.model = 'my-model'
  if (m) m.title = 'Мой заголовок'
  const merged = mergeGraphs(base, outside, mine)
  const dev = merged.steps.find((s) => s.id === 'dev')
  assert.equal(dev?.gate?.question, 'Чужой вопрос?')
  assert.equal(dev?.model, 'my-model')
  assert.equal(dev?.title, 'Мой заголовок')
})

test('aip-шаблон: specialist вместо агента валиден, подшаги не теряются', () => {
  const text = `id: feature-dev
title: 'Фича'
steps:
  - id: plan
    title: 'План'
    worker: planner
    sub:
      - { id: research, title: 'Ресерч', worker: researcher, optional: true }
  - { id: dev, title: 'Разработка', worker: coder, gate: { question: 'Пустить?', options: [approve] } }
  - { id: commit, title: 'Коммит', worker: committer, deps: [dev] }
`
  const graph = decode(text)
  assert.deepEqual(validate(graph), [], 'специалист — не барьер')
  const back = decode(emit(graph))
  assert.equal(back.steps[0].specialist, 'planner')
  assert.equal(back.steps[0].sub.length, 1)
  assert.equal(back.steps[0].sub[0].optional, true)
  assert.equal(back.steps[1].gate?.question, 'Пустить?')
  const noGate = structuredClone(graph.steps)
  noGate[1].gate = null
  assert.deepEqual(validate({ ...graph, steps: noGate }), [])
})

test('on_skip: editor keeps the field on emit; validate mirrors the parser rules', () => {
  const Y2 = YAML
    .replace('options: [approve, request-changes]', 'options: [approve, request-changes, skip]')
    .replace('    on_reject: { goto: dev, max_rounds: 2 }', '    on_reject: { goto: dev, max_rounds: 2 }\n    on_skip: { goto: ship }') +
    '  - { id: ship, agent: claude, specFile: specs/ship.md, deps: [dev] }\n'
  const graph = decode(Y2)
  assert.equal(graph.parseError, null, graph.parseError ?? '')
  assert.deepEqual(graph.steps.find((s) => s.id === 'dev')?.onSkip, { goto: 'ship' })
  assert.deepEqual(validate(graph), [], 'валидный шаблон')
  // Редактор пишет только известные поля: on_skip обязан пережить emit → decode
  const again = decode(emit(graph))
  assert.deepEqual(again.steps.find((s) => s.id === 'dev')?.onSkip, { goto: 'ship' }, 'emit сохраняет on_skip')
  const bad = decode(Y2)
  const dev = bad.steps.find((s) => s.id === 'dev')!
  dev.onSkip = { goto: 'plan' }
  assert.ok(validate(bad).some((e) => e.includes('on_skip.goto "plan" — это сам шаг или шаг позади')), validate(bad).join('; '))
  dev.onSkip = { goto: 'ship' }
  dev.gate!.options = ['approve', 'request-changes']
  assert.ok(validate(bad).some((e) => e.includes('только при гейте с опцией skip')), validate(bad).join('; '))
  // merge: правка on_skip в редакторе не теряется при слиянии с изменениями с диска
  const mine = decode(Y2)
  mine.steps.find((s) => s.id === 'dev')!.onSkip = { goto: 'plan' }
  const base = decode(Y2)
  const merged = mergeGraphs(base, base, mine) // (base, outside, mine): моя правка on_skip при слиянии не теряется
  assert.deepEqual(merged.steps.find((s) => s.id === 'dev')?.onSkip, { goto: 'plan' }, 'mergeGraphs несёт on_skip')
})

test('workers (папка карточек флоу): декодируется, переживает emit и слияние; пустая — не пишется в файл', () => {
  const withFolder = YAML.replace("title: 'Демо'", "title: 'Демо'\nworkers: research")
  const graph = decode(withFolder)
  assert.equal(graph.parseError, null, graph.parseError ?? '')
  assert.equal(graph.workers, 'research')
  const text = emit(graph)
  assert.ok(text.includes('\nworkers: research\n'), `emit пишет папку в файл\n${text}`)
  assert.equal(parseTemplate('t', parseYaml(text)).workers, 'research', 'файл редактора проходит схему')
  assert.equal(decode(text).workers, 'research')
  assert.equal(decode(YAML).workers, '', 'без поля — пустая')
  assert.ok(!emit(decode(YAML)).includes('workers:'), 'пустая папка — строки в файле нет')
  const mine = decode(YAML)
  mine.workers = 'research'
  assert.equal(mergeGraphs(decode(YAML), decode(YAML), mine).workers, 'research', 'mergeGraphs несёт папку')
  const bad = decode("id: demo\ntitle: 'Демо'\nworkers: ../etc\nsteps:\n  - { id: a, agent: claude, spec: x }\n")
  assert.ok(String(bad.parseError).includes('workers "../etc": ожидалась папка карточек внутри .orca/workers'), bad.parseError ?? '')
})

test('orderWorkers: карточки различаются по файлу — один слаг из разных папок идёт обеими строками', () => {
  const cards = [
    { slug: 'docs-researcher', file: 'plan/docs-researcher.yaml' },
    { slug: 'planner', file: 'planner.yaml' },
    { slug: 'docs-researcher', file: 'docs-researcher.yaml' }
  ]
  const { used, rest } = orderWorkers(cards, ['docs-researcher'])
  assert.deepEqual(used.map((c) => c.file), ['plan/docs-researcher.yaml', 'docs-researcher.yaml'], 'обе действующие карточки слага — в порядке списка')
  assert.deepEqual(rest.map((c) => c.slug), ['planner'])
  const legacy = orderWorkers([{ slug: 'a' }, { slug: 'b' }], ['b'])
  assert.deepEqual(legacy.used.map((c) => c.slug), ['b'], 'карточки без файла различаются по слагу, как раньше')
})

test('modelsForAgent: полю «модель» — только модели агента шага, без чужих и повторов', () => {
  const catalog = [
    { id: 'opus', agent: 'claude' },
    { id: 'sonnet', agent: 'claude' },
    { id: 'gemini-4-neon', agent: 'antigravity' },
    { id: 'opencode/beam-free', agent: 'opencode' }
  ]
  const cards = [
    { agent: 'claude', model: 'sonnet' }, // уже есть в каталоге — повтора быть не должно
    { agent: 'claude', model: 'glm-5.4' }, // модель из карточки проекта — доступна и без каталога
    { agent: 'codex', model: 'gpt-5' }, // чужой агент
    { agent: 'claude', model: null }
  ]
  assert.deepEqual(modelsForAgent(catalog, 'claude', cards), ['opus', 'sonnet', 'glm-5.4'], 'шаг на claude: его модели каталога + его же карточки')
  assert.deepEqual(modelsForAgent(catalog, 'Antigravity', cards), ['gemini-4-neon'], 'агент сравнивается без учёта регистра')
  assert.deepEqual(modelsForAgent(catalog, 'codex', cards), ['gpt-5'], 'агента нет в каталоге — остаются модели его карточек')
  assert.deepEqual(modelsForAgent(catalog, '', cards), [], 'без агента списка нет')
  assert.deepEqual(modelsForAgent(catalog, null, cards), [], 'агент не задан — списка нет')
})

test('workerSlugsOf / orderWorkers: сначала воркеры воркфлоу в порядке упоминания, потом остальные по алфавиту', () => {
  const graph = decode(`id: demo
title: 'Демо'
steps:
  - id: plan
    worker: planner
    sub:
      - { id: research, worker: researcher }
  - id: dev
    worker: coder
  - id: rev
    worker: reviewer
    sub:
      - { id: extra, worker: planner }
`)
  assert.deepEqual(workerSlugsOf(graph), ['planner', 'researcher', 'coder', 'reviewer'], 'порядок первого упоминания; повтор planner у подшага не дублируется')
  const cards = [{ slug: 'Zeta' }, { slug: 'reviewer' }, { slug: 'coder' }, { slug: 'api-tester' }, { slug: 'planner' }, { slug: 'beta-10' }, { slug: 'beta-9' }, { slug: 'absent-flow-card' }]
  const { used, rest } = orderWorkers(cards, workerSlugsOf(graph))
  assert.deepEqual(used.map((c) => c.slug), ['planner', 'coder', 'reviewer'], 'используемые — в порядке воркфлоу (имя воркера сравнивается точно, как в движке); researcher не заведён в проекте и в списке его нет')
  assert.deepEqual(rest.map((c) => c.slug), ['absent-flow-card', 'api-tester', 'beta-9', 'beta-10', 'Zeta'], 'остальные по алфавиту — без учёта регистра, числа — по значению')
  // Ссылка на воркер, которого в шаблоне больше нет, не попадает ни в один список.
  const none = orderWorkers(cards, ['ghost'])
  assert.deepEqual(none, { used: [], rest: orderWorkers(cards, []).rest })
})
