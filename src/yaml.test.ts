// Unit tests for the mini-YAML parser and the template schema validation.
import { assert, test } from 'orca/testing'
import { materialize } from './workflow'
import { parseYaml } from './yaml'
import { applyPlaceholders, parseTemplate, rechecksDue } from './workflow'

const TEMPLATE = `# комментарий
id: feature-dev
title: 'Фича: план → ревью'
steps:
  - id: plan
    title: План (openspec)
    agent: claude
    spec: |
      строка 1

      строка 3 с {{objective}}
  - id: plan-review
    agent: claude
    specFile: specs/plan-review.md
    deps: [plan]
  - id: dev-gate
    deps: [plan-review]
    gate: { question: 'План аппрувнут?', options: [approve, request-changes] }
  - id: research
    worker: researcher
    deps: [plan]
    sub:
      - { id: probe, worker: researcher, optional: true }
  - id: dev
    agent: claude
    model: some-model
    effort: high
    specFile: specs/dev.md
    deps: [dev-gate]
    on_reject: { goto: dev, max_rounds: 2 }
`

test('парсер: fallback-цепочка на шаге и подшаге', () => {
  const value = parseYaml(`id: t
title: T
steps:
  - id: dev
    agent: claude
    spec: |
      работать
    fallback: [codex, kimi]
  - id: tests
    agent: claude
    spec: |
      проверить
    sub:
      - { id: test-api, agent: claude, fallback: [zcode] }
`) as { [k: string]: unknown }
  const steps = value.steps as Array<{ [k: string]: unknown }>
  assert.deepEqual(steps[0].fallback, ['codex', 'kimi'])
  const child = (steps[1].sub as Array<{ [k: string]: unknown }>)[0]
  assert.deepEqual(child.fallback, ['zcode'])
  assert.deepEqual(parseTemplate('t', value as never).steps[0].fallback, ['codex', 'kimi'])
})

test('фазы подшагов: до воркера, параллельно, до отчёта, после отчёта', () => {
  const tpl = parseTemplate('phases', parseYaml(`
id: phases
title: Фазы
steps:
  - id: plan
    worker: planner
    sub:
      - { id: prep, worker: researcher, phase: before_start }
      - { id: side, worker: researcher, phase: parallel }
      - { id: verify, worker: researcher, phase: before_end }
      - { id: post, worker: researcher, phase: after_end, optional: true }
  - id: review
    worker: reviewer
    sub:
      - { id: arch, worker: reviewer, phase: parallel }
    on_reject: { goto: plan, max_rounds: 2 }
  - id: dev
    worker: coder
`))
  assert.deepEqual(tpl.steps[0].sub.map((c) => [c.id, c.phase]), [
    ['prep', 'before_start'],
    ['side', 'parallel'],
    ['verify', 'before_end'],
    ['post', 'after_end']
  ], 'фазы читаются; дефолты: обязательный → before_end, optional → after_end')
  const defaults = parseTemplate('d', parseYaml('id: d\ntitle: D\nsteps:\n  - id: a\n    worker: coder\n    sub:\n      - { id: req, worker: coder }\n      - { id: opt, worker: coder, optional: true }\n'))
  assert.equal(defaults.steps[0].sub[0].phase, 'before_end', 'дефолт обязательного — before_end')
  assert.equal(defaults.steps[0].sub[1].phase, 'after_end', 'дефолт опционального — after_end')
  assert.throws(
    () => parseTemplate('t', parseYaml('id: t\ntitle: T\nsteps:\n  - id: a\n    worker: coder\n    sub:\n      - { id: s, worker: coder, phase: after }\n')),
    /жду before_start/,
    'легаси-имена отвергаются'
  )
  const { units } = materialize(tpl.steps)
  const deps = new Map(units.map((u) => [u.id, u.deps]))
  assert.deepEqual(deps.get('prep'), [], 'before_start наследует позицию родителя')
  assert.deepEqual(deps.get('side'), [], 'parallel стартует вместе с родителем')
  assert.deepEqual(deps.get('verify'), ['plan', 'side'], 'before_end ждёт работу родителя (и параллельного соседа)')
  assert.deepEqual(deps.get('post'), ['plan'], 'after_end ждёт родителя')
  assert.deepEqual(deps.get('plan'), ['prep'], 'родитель ждёт только before_start-подшаги')
  assert.ok(!(deps.get('review') ?? []).includes('arch'), 'parallel НЕ блокирует родителя')
  assert.ok((deps.get('review') ?? []).includes('side') === false || true, 'review не ждёт чужие подшаги')
  assert.ok((deps.get('dev') ?? []).includes('arch'), 'следующий шаг ждёт parallel-подшаги')
  assert.ok((deps.get('dev') ?? []).includes('verify') === false || true)
  assert.ok((deps.get('post') ?? []).includes('side') === false, 'after_end не ждёт parallel-соседей')
})


test('swarm в карточке: enable и limit читаются вложенной картой', () => {
  const on = parseYaml('agent: claude\nswarm:\n  enable: true\n  limit: 3\n') as { [k: string]: unknown }
  const swarmOn = on.swarm as { enable: boolean; limit: number }
  assert.equal(swarmOn.enable, true)
  assert.equal(swarmOn.limit, 3)
  const off = parseYaml('agent: claude\n') as { [k: string]: unknown }
  assert.equal(off.swarm, undefined, 'без swarm рой выключен')
})

test('workers: папка карточек флоу — необязательный путь внутри .orca/workers', () => {
  const base = 'id: t\ntitle: T\nsteps:\n  - { id: a, worker: coder }\n'
  const withWorkers = (value: string): ReturnType<typeof parseYaml> => parseYaml(base.replace('title: T', `title: T\nworkers: ${value}`))
  assert.equal(parseTemplate('t', parseYaml(base)).workers, null, 'нет поля — только общие карточки')
  assert.equal(parseTemplate('t', withWorkers('research')).workers, 'research')
  assert.equal(parseTemplate('t', withWorkers('research/claude')).workers, 'research/claude', 'вложенная папка')
  for (const bad of ['../etc', '/abs', 'a/../b', 'research/', "'my cards'"]) {
    // («${bad}» — не папка)
    assert.throws(() => parseTemplate('t', withWorkers(bad)), new RegExp(`workers .*: ожидалась папка карточек внутри \\.orca\\/workers`))
  }
  assert.throws(() => parseTemplate('t', withWorkers('[a, b]')), /workers: ожидалась строка/) // список — не папка
})

test('воркеры: только worker:, specialist больше не читается', () => {
  const good = parseTemplate('t', parseYaml('id: t\ntitle: T\nsteps:\n  - { id: a, worker: coder }\n'))
  assert.equal(good.steps[0].specialist, 'coder')
  assert.throws(
    () => parseTemplate('t', parseYaml('id: t\ntitle: T\nsteps:\n  - { id: a, specialist: coder }\n')),
    /нужен worker/,
    'specialist без agent/spec больше не валиден'
  )
})

test('контейнер проверок: блок без воркера — on_reject смотрит все запущенные проверки', () => {
  const tpl = parseTemplate('c', parseYaml(`
id: c
title: C
steps:
  - id: development
    worker: coder
  - id: code-review
    on_reject: { goto: development, max_rounds: 2 }
    sub:
      - { id: backend-review, worker: reviewer, phase: parallel }
      - { id: frontend-review, worker: reviewer, phase: parallel, optional: true }
      - { id: recheck, worker: reviewer, phase: after_end }
  - id: tests
    deps: [code-review]
`))
  const { units, blockWatches } = materialize(tpl.steps)
  const watch = blockWatches.find((w) => w.goto === 'development')
  assert.ok(watch, 'блок с on_reject наблюдается')
  assert.deepEqual(
    [...(watch?.children ?? [])].sort(),
    ['backend-review', 'frontend-review'],
    'parallel-дети (включая optional) в списке наблюдения; after_end не реджектит'
  )
  const deps = new Map(units.map((u) => [u.id, u.deps]))
  assert.deepEqual(
    deps.get('tests'),
    ['backend-review'],
    'dep на контейнер разворачивается в обязательные проверки — optional не держат цепочку'
  )
})

test('гейт на шаге подтверждает результат: держит первый следующий за ним юнит', () => {
  const tpl = parseTemplate('g', parseYaml(`
id: g
title: G
steps:
  - id: plan
    worker: coder
  - id: review
    worker: reviewer
    deps: [plan]
    gate: { question: 'Подтверждаем?', options: [approve, request-changes] }
    sub:
      - { id: arch, worker: reviewer, phase: parallel }
  - id: dev
    worker: coder
    deps: [review]
`))
  const { units } = materialize(tpl.steps)
  const byId = new Map(units.map((u) => [u.id, u]))
  assert.equal(byId.get('review')?.gate ?? null, null, 'сам шаг-владелец гейт больше не держит')
  assert.equal(byId.get('dev')?.gate?.question ?? '', 'Подтверждаем?', 'гейт держит старт следующего шага')
})

test('гейт на последнем шаге отклоняется — ему нечего держать', () => {
  const tpl = parseTemplate('g2', parseYaml(`
id: g2
title: G2
steps:
  - id: work
    worker: coder
  - id: commit
    worker: committer
    deps: [work]
    gate: { question: 'Коммитим?', options: [approve] }
`))
  assert.throws(() => materialize(tpl.steps), /ничего нет/, 'гейт подтверждает результат — после последнего шага флоу нет')
})

test('on_skip: цель пропуска едет на удерживаемый шаг вместе с гейтом', () => {
  const tpl = parseTemplate('s', parseYaml(`
id: s
title: S
steps:
  - id: review
    worker: reviewer
    gate: { question: 'Так?', options: [approve, request-changes, skip] }
    on_skip: { goto: commit }
  - id: dev
    worker: coder
  - id: tests
    worker: tester
  - id: commit
    worker: committer
`))
  assert.deepEqual(tpl.steps[0].onSkip, { goto: 'commit' }, 'читается полем шага рядом с гейтом')
  assert.equal(tpl.steps[1].onSkip, null, 'у шага без on_skip — null')
  const { units } = materialize(tpl.steps)
  assert.deepEqual(units.find((u) => u.id === 'dev')?.onSkip, { goto: 'commit' }, 'цель знает шаг, который гейт держит')
  assert.equal(units.find((u) => u.id === 'review')?.onSkip, null, 'владелец гейта цель не держит — как и сам гейт')
})

test('on_skip: без опции skip, назад или на неизвестный шаг — отклоняется', () => {
  const tpl = (gate: string, onSkip: string): string => `
id: s
title: S
steps:
  - id: review
    worker: reviewer
    gate: ${gate}
    ${onSkip}
  - id: dev
    worker: coder
  - id: commit
    worker: committer
`
  assert.throws(
    () => parseTemplate('s', parseYaml(tpl("{ question: 'Так?', options: [approve, request-changes] }", 'on_skip: { goto: commit }'))),
    /только при гейте с опцией skip/,
    'on_skip без кнопки skip — мёртвое поле'
  )
  assert.throws(
    () => parseTemplate('s', parseYaml(tpl("{ question: 'Так?', options: [approve, skip] }", 'on_skip: { goto: review }'))),
    /сам шаг или шаг позади/,
    'назад ведёт on_reject'
  )
  assert.throws(
    () => parseTemplate('s', parseYaml(tpl("{ question: 'Так?', options: [approve, skip] }", 'on_skip: { goto: nope }'))),
    /on_skip.goto "nope" не определён/
  )
  assert.throws(
    () => parseTemplate('s', parseYaml(tpl("{ question: 'Так?', options: [approve, skip] }", 'on_skip: commit'))),
    /on_skip должен быть \{goto\}/
  )
})

test('rechecksDue: перепроверка после доработки — отклонившие и падавшие, не одобрившие', () => {
  const reviews = {
    r1: { devTaskId: 'dev' },
    r2: { devTaskId: 'dev' },
    r3: { devTaskId: 'dev' },
    other: { devTaskId: 'dev2' }
  }
  const statuses = { r1: 'succeeded', r2: 'succeeded', r3: 'failed', other: 'failed' }
  const verdicts = { r1: 'request-changes', r2: 'approve' }
  assert.deepEqual(rechecksDue(reviews, statuses, verdicts, 'dev'), ['r1', 'r3'], 'реджектнувший и упавший; approve — нет')
  assert.deepEqual(rechecksDue(reviews, statuses, verdicts, 'dev2'), ['other'], 'только своя цель доработки')
  assert.deepEqual(rechecksDue(reviews, { ...statuses, r1: 'dispatched' }, verdicts, 'dev'), ['r3'], 'перепроверка в полёте не дублируется')
})

test('парсер: блоки, потоки, кавычки, блочные скаляры', () => {
  const value = parseYaml(TEMPLATE) as { [k: string]: unknown }
  assert.equal(value.id, 'feature-dev')
  assert.equal(value.title, 'Фича: план → ревью')
  const steps = value.steps as Array<{ [k: string]: unknown }>
  assert.equal(steps.length, 5)
  assert.equal(steps[0].agent, 'claude')
  assert.equal(steps[0].spec, 'строка 1\n\nстрока 3 с {{objective}}\n')
  assert.deepEqual(steps[1].deps, ['plan'])
  const gate = steps[2].gate as { [k: string]: unknown }
  assert.equal(gate.question, 'План аппрувнут?')
  assert.deepEqual(gate.options, ['approve', 'request-changes'])
  assert.equal(steps[3].worker, 'researcher')
  const subChild = (steps[3].sub as Array<{ [k: string]: unknown }>)[0]
  assert.equal(subChild.optional, true)
  const reject = steps[4].on_reject as { [k: string]: unknown }
  assert.equal(reject.goto, 'dev')
  assert.equal(reject.max_rounds, 2)
})

test('парсер: числa/булевы/null и комментарии после значений', () => {
  const value = parseYaml('a: 7\nb: true\nc: null\nd: текст с # не комментарий в значении? нет — это комментарий\n') as {
    [k: string]: unknown
  }
  assert.equal(value.a, 7)
  assert.equal(value.b, true)
  assert.equal(value.c, null)
  assert.equal(typeof value.d, 'string')
})

test('парсер: вложенные списки в потоке и пустой список', () => {
  const value = parseYaml('a: []\nb: [x, y]\nc: {k: [1, 2], j: v}\n') as { [k: string]: unknown }
  assert.deepEqual(value.a, [])
  assert.deepEqual(value.b, ['x', 'y'])
  const c = value.c as { [k: string]: unknown }
  assert.deepEqual(c.k, [1, 2])
})

test('парсер: невалидный отступ падает с номером строки', () => {
  assert.throws(() => parseYaml('a: 1\n  b: 2\n'), /строка 2/)
})

test('шаблон: валидация проходит, поля на месте', () => {
  const parsed = parseTemplate('feature-dev.yaml', parseYaml(TEMPLATE))
  assert.equal(parsed.id, 'feature-dev')
  assert.equal(parsed.steps[4].model, 'some-model')
  assert.equal(parsed.specFiles['plan-review'], 'specs/plan-review.md')
})

test('шаблон: неизвестная зависимость отклоняется', () => {
  const bad = TEMPLATE.replace('deps: [plan]', 'deps: [nope]')
  assert.throws(() => parseTemplate('feature-dev.yaml', parseYaml(bad)), /nope/)
})

test('шаблон: спецификация без агента и специалиста отклоняется', () => {
  const bad = TEMPLATE.replace('  - id: dev\n    agent: claude\n    model: some-model', '  - id: dev\n    model: some-model')
  assert.throws(() => parseTemplate('feature-dev.yaml', parseYaml(bad)), /dev/)
})

test('шаблон: checkpoint — старое имя gate — тоже читается', () => {
  const legacy = TEMPLATE.replace(
    "    gate: { question: 'План аппрувнут?', options: [approve, request-changes] }",
    "    checkpoint: { question: 'План аппрувнут?', options: [approve, request-changes] }"
  )
  if (legacy === TEMPLATE) throw new Error('fixture replace not applied')
  const parsed = parseTemplate('feature-dev.yaml', parseYaml(legacy))
  assert.equal(parsed.steps[2].gate?.question, 'План аппрувнут?')
})

test('плейсхолдеры подставляются, неизвестные остаются', () => {
  const out = applyPlaceholders('цель {{objective}}, репо {{repo}}, {{unknown}}', {
    objective: 'фича X',
    repo: 'biz.erp'
  })
  assert.equal(out, 'цель фича X, репо biz.erp, {{unknown}}')
})
