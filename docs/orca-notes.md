# Опыт работы с Orca (host API, CLI, dev-цикл)

Памятка для будущих сессий: всё, что стоило крови при разработке workflow-view.
Проверено на Orca ≥ 1.4.248, macOS, конец 2026.

## Dev-цикл плагина

```bash
orca plugin dev load .          # загрузить папку как dev-плагин
orca plugin dev reload          # перезагрузить воркер+панели (открытые вкладки НЕ обновляются!)
orca plugin dev request <key> <handler> --data '<json>'   # дёрнуть хендлер воркера как панель
orca plugin dev emit <key> <event>                        # кинуть событие воркеру
orca plugin logs <key>          # логи воркера (ошибки агентных запусков видны здесь)
orca plugin test                # node-тесты: src/*.test.ts через orca/testing
orca plugin check               # статическая проверка манифеста + редактора
orca plugin validate .          # схема манифеста (подсказывает поля: screenshots, icon, cover!)
```

**Скриншоты**: `orca plugin shot <key> --panel <id> [--width N]` / `--editor <файл> [--width --height]`
/ `--window` (всё окно) / `--theme light|dark`. Панель ограничена ~1190px шириной; манифесту
нужны скриншоты ≥1280×800 — апскейль lanczos'ом (PIL). Харнесс снимает вкладку из
`html.tab` storage — ставь её через `ui.set` перед снимком. `--act` работает только для
components-панелей, не HTML. Анализ картинки моделью зрения ненадёжен — сверяй пиксели
программно (PIL: цвет в колонке/полосе).

**Критично**: после `dev reload` открытые панели/редакторы держат СТАРЫЙ код. «Сломалось»
после серии релоадов = переоткрой вкладку. В проде этого нет.

## Host API (типы: /Applications/Orca.app/Contents/Resources/plugins/types/orca-host.d.ts)

- У каждого метода есть `surfaces: worker|panel|editor` — панель НЕ может `editor.open`,
  воркер может всё терминальное.
- `workspace.readContext` может **виснуть вечно** (модальные окна, нет фокуса) — всегда
  `Promise.race` с таймаутом. Возвращает `{branch, displayName, terminals}` БЕЗ id воркспейса —
  id ищи в `workspace.list`/`worktree list` по displayName/branch.
- `terminal.sendText` жёстко скоуплен **активным ворктри**: «terminal is outside the active
  worktree». Фоновый терминал исполняет команду только когда его воркспейс активен;
  созданный «в фоне» терминал с командой откладывает её до активации.
- `agent.launch` (host) печатает промт в момент создания терминала — если агент ещё
  грузится, промт падает в пустой шелл (`agent_launch_terminal_not_running_agent`).
  **Надёжный путь — CLI**: `orca agent launch --agent X --worktree path:... --prompt ... --json`
  (он ждёт агента). После запуска проверяй тайтл терминала (Claude Code/Codex/…) и ретрай.
- `editor.open {workspaceId, path}` открывает таб в окне, где открыт ЭТОТ воркспейс; окно
  не выбирается. Перед ним `workspace.open` — нужное окно всплывёт вперёд.
- Хочешь спавнить процессы из воркера — trusted-worker может `node:child_process`.
  Это фундамент нашего моста: `bash -c` без терминалов вообще.

## Оркестрация (CLI)

- Мутации (`run-create/task-create/gate-*/worker-start/run-use/send`) требуют
  идентичность отправителя: `--from <handle живого терминала>`; мёртвый хендл →
  `stable_pane_required`; без контекста → `no_active_sender_terminal`. Живой спящий
  терминал-хелпер подходит (у нас `workflow-view-runner`, создаётся host-вызовом —
  без видимой вкладки; CLI-создание вкладку показывает).
- Один ран = один координатор: `run-use` фенсит прошлого (`consumer_fenced`). В ране
  с живым координатором panel-старты воркеров отвергаются — и это правильно.
- `worker-start` пускает только ready-задачу (`task_not_startable` + unmetDependencies) —
  DAG движка главный судья порядка. `task-update --status completed/pending/failed`
  пишется БЕЗ проверки зависимостей (ручной инструмент).
- Статусы задач: pending/ready/dispatched/completed/failed/blocked. **skipped нет** —
  выводится производно на панели.
- `worker-read --dispatch <id> --json` → `result.transcript.messages[].blocks[]`:
  текст ассистента = блоки `type:'text'` у `role:'assistant'` (tool-call блоки — мусор).
- Сообщения: `send --to dispatch:<id>/run:<id>` доставляет и **будит** агента;
  `check --json` — ящик, `reply --id`. `inbox` принимает `--terminal`, не `--from`.
- Хранилище: `~/Library/Application Support/orca/orchestration.db` (sqlite, WAL).
  Удаление ранов — напрямую SQL в транзакции; `dispatch_contexts` содержит диспетчер
  в колонке **`id`** (не dispatch_id); JOIN с `worker_dispatches.dispatch_id`.
  Живые состояния воркеров: `starting`, `ready` (у dispatch), остальное — settled.
- Каталог моделей: `agent-model-catalog.db`, таблица `rows(key,value)` — value это JSON
  `{agent, discovered:{models:[{id,label}]}}`; воркспейсы в `worktree list` различаются
  по **displayName** (поля name нет). Аргументы-алиасы (opus→glm-5.3) — смотри подписи,
  окно контекста у алиаса может быть меньше (1M — отдельный id `glm-5[1m]`-стиля).

## Установка плагина (проверено на Orca 1.4.286)

- `orca plugin install owner/repo` — это HTTPS github.com; без версии ставится новейший тег
  `vX.Y.Z`, пин на коммит. SSH-адрес (`git@…`) требует ключа на хосте Орки (`git_auth_failed`).
- Плагин с кодом ставится в два шага: без `--approve` → exit 3, `approval_required`,
  «Nothing was installed», а в выводе — готовая команда с отпечатком `ap1-…`. Отпечаток привязан
  к плагину, версии, файлам и доступам: каждый релиз — новый (`approval_stale`). Текст отказа
  безопасно посмотреть на любом не установленном плагине из community-каталога: ничего не пишется.
- Установленная копия: `~/Library/Application Support/orca/plugins/<publisher.id>/<hash>/` —
  репозиторий целиком (вместе с `workflows/` и `workers/`) и файл `current` рядом.
- `orca plugin update <key>`: тег → новейший тег; одобрение сохраняется, если доступ не вырос.
- `orca plugin system on|off` — тот же переключатель, что Settings → Plugins → «Turn on plugins».
- Статусы `orca plugin list`: running | idle | pending (ждёт одобрения) | disabled | errored | invalid.
- Исходники CLI читаемые: `app.asar.unpacked/out/cli/plugins/*.js` и `out/shared/plugins/**`
  внутри Orca.app — там точные тексты и коды (`approval_required`, `git_auth_failed`,
  `plugin_system_disabled`, `plugin_invalid`, …).

## Воркер как модуль

- Воркер — ESM: `import.meta.url` = `file://<папка плагина>/src/worker.ts` (для dev-копии —
  dev-папка, для установленной — её каталог с хешем), есть `import.meta.dirname`; `__dirname`
  не определён, `process.cwd()` = `/`. По этому адресу плагин находит собственную папку
  (встроенная библиотека).
- `import.meta` целиком не проходит через IPC ответа хендлера (там функция `resolve`) —
  возвращать только строку `url`.

## Раны и воркспейсы (проверено на Orca 1.4.287)

- `created_at` рана в `orchestration.db` — **UTC** без зоны (`2026-12-04 13:09:12`); время
  рождения каталога — `stat -f %B <dir>` (epoch, macOS). Разница и отличает ран своего ворктри
  (каталог рождается секундами позже рана) от рана пересозданного воркспейса.
- `orca terminal list --json`: у терминалов-агентов есть строка `agentIdentity`; у голого шелла
  **поля нет вовсе** (не null). Терминал-помощник `workflow-view-runner` после перезапуска Орки
  называется «Terminal N» и остаётся записан в `runs.coordinator_handle`.
- `orca agent list --json` перечисляет все открытые сессии, включая спящие (`state: done`) —
  недельной давности; активность = state working/blocked/waiting.
- `runs.list` ограничен двадцатью свежими ранами: предпросмотр «что будет удалено» по нему
  неполный.
- **Удаление воркспейса = `git worktree remove` без `--force`** (хост-рантайм; из CLI —
  `orca worktree rm`). Git отказывает на untracked/modified-файлах; Орка отвечает `runtime_error`
  «Failed to delete worktree at <path>. <строки `git status --porcelain`>» и оставляет воркспейс
  в списке и на диске. `--force` удаляет каталог целиком (локальная ветка остаётся;
  `--delete-branch` — её безопасное удаление). Проверено на пробе: ворктри с одним лишь брифом
  плагина (`​.orca/coordinator-brief.<run>.md`, untracked) без силы не удаляется; с `.orca/.gitignore`
  из строк `/coordinator-brief*.md` и `/.gitignore` — удаляется обычной командой. Тот же модуль
  отказывает при живых сессиях агентов, залоченном ворктри и несохранённых редакторах; каталог,
  переставший быть ворктри (репозиторий переехал), Орка оставляет на диске.

## Грабли dev-копии

- **Dev-копия перезагружается при каждом сохранении файла** (`Orca reloads it when its files
  change`). Любое автоматическое действие (уборка, удаления) включается вживую в момент
  сохранения — до тестов и до проверки. Для таких функций сначала disabling-шов (выключенная
  по умолчанию настройка или `return []`), проверка на живых данных, и только потом включение.

## Селекторы и мелочи

- worktree-селектор: `path:<p>`, `id:<repoId>::<path>`, `name:<displayName>` (может быть
  `selector_ambiguous` — давай path/id).
- `orca terminal list --json` — глобальный список; у записи `orphaned` (нет панели),
  `title` (агент сам называет). `terminal close` убивает pty.
- CLI-вывод: envelope `{ok, result}` + возможный мусор вокруг — парсь срезом от первого
  `{` до последнего `}`.
- `--json` у CLI-команд с mutациями печатает requestId — полезно в ошибках.
- Плагинный storage общий у воркера и панелей (это наш кэш снимка и html.* состояние).

## Агенты (проверено на Orca 1.4.287)

- `orca agent installed --json` — агенты, которые Орка умеет запускать (id для `--agent`),
  ~0.2 с. Команды `orca agents list` нет; `orca agent list` — работающие сессии.
- Каталог моделей `agent-model-catalog.db`: `rows(key, seq, value)`, ключ — `<агент>\0
  <fingerprint>`. Свежие `value` — `z1:` + base64(zstd), magic `28 b5 2f fd`; старые — JSON.
  **Это история, не текущее состояние**: строка на каждую конфигурацию агента, старые не
  удаляются (claude: 4 строки, две ноября с glm-5.3, две декабря с glm-5.4). Нужна одна —
  самая свежая по `discovered.at` (мс), при равенстве последняя по `seq`; иначе повторы и
  устаревшие модели.
  В Node это `zlib.zstdDecompressSync` / `zstdCompressSync` (функции `zstdDeflate*` нет).
  Тесты Орка гоняет машинным Node (22.15), воркер — своим (24.22): zstd есть в обоих.
- `orca agent launch --json`: хендл — `result.outcome.handle` (раньше `terminal.handle`);
  `result.prompt.outcome` = `journaled` (чат) | `handed-to-terminal` (терминал) — промт
  доставлен (так в руководстве Орки по handoff).
- `orca terminal list`: `agentIdentity` — id агента терминала (есть и при своём заголовке
  вкладки). Заголовок ненадёжен: Claude Code называет вкладку собой, antigravity оставляет
  «Terminal N». У терминального агента без сессии `orcaSessionId: null`, но письмо
  `send --to run:<id>` его будит (проверено на antigravity).
- **Погружение при запуске Орка сверяет со встроенным каталогом опций агента, а не с каталогом
  моделей**: `app.asar.unpacked/out/shared/agent-session/options/catalog-providers/
  agent-session-option-catalog-<agent>.js`. У antigravity `models: []` + `unknownModelOptions`
  с effort low/medium/high (default high) → `xhigh` отклоняется даже для gemini-4-neon, хотя
  `agent-model-catalog.db` его перечисляет. Отказ: `invalid_argument` «Agent antigravity model
  gemini-4-neon does not support effort xhigh».
- Запись модели в `agent-model-catalog.db`: `id, label, isDefault, efforts[{value,label}],
  defaultEffort?, effortsKnown?`, у claude ещё `resolvedModel` (алиас `opus` → `glm-5.4`),
  `description`, `chatEfforts`.
- Отказ CLI с `--json` печатается на **stdout** (конверт `{ok:false,error:{code,message}}`),
  stderr пуст; в `error.message` execFile — вся команда (`bash -c …`, с брифом).
- **Промт запуска.** Орка несёт его в команде (`--prompt-interactive '<текст>'` у antigravity)
  только если вся команда ≤ 512 байт без управляющих символов (в zsh — строками до 512 и всего
  до 8 КБ; `_X`/`mX`/`hX` в `main/chunks/node-daemon-startup-*.js`); больший промт вставляет в
  TUI после `draftPasteReadySignal` (`shared/agent-launch/catalog/tui-agent-config.js`).
  Вставка брифа в 9–10 КБ у antigravity дважды за день попала в агента до загрузки моделей:
  «failed to construct executor: plan model not specified». Настроить гонку вручную не вышло
  (6 попыток прошли), поэтому координатор запускается с промтом-указателем на файл брифа.
- Надпись antigravity «You are currently not signed in» — **временная**: следом «Signing in...»,
  аккаунт, и агент работает. Это не отказ входа.
- Вставка в терминал до готовности TUI (send на +1 с после launch) теряет текст: он попадает в
  scrollback до старта приложения и агент его не получает.
- `orca terminal read --terminal <h> --screen --json` → `result.terminal.tail` (экран);
  `orca agent read` нужен только с id сессии.
- `orca worktree create` из каталога, которому соответствует несколько воркспейсов, требует
  `--no-parent` (`LINEAGE_PARENT_AMBIGUOUS`).

## Тестирование (orca/testing)

- `mockHost({storage, results})`: results — значение или функция; `host.callsOf`, refusals.
- Наш спавн-сим: экспортированный `spawnHooks.exec` подменяется canned-ответами по
  подстрокам команды; мутации в canned требуют `--from` (как настоящий CLI) — но
  не применяй эвристику к командам, несущим брифы (там встречается « run-use »).
- Скоростные швы: `coordLaunch.bootWaitMs` (ожидание бута агента).
- События: `worker.emit('workspace.changed', …)` сбрасывает кэши.
- `mountWorker().request()` ждёт, пока у мока не останется незавершённых host-вызовов (`idle()`):
  фоновая цепочка воркера с host-вызовами (storage, settings) удерживает запрос; мост
  (`spawnHooks`) host-вызовом не считается.
- **Долгий набор тестов — сначала `pmset -g log`.** Один и тот же набор шёл 22 с, 65 с, 93 с и
  967 с: мак засыпал при закрытой крышке (ночной цикл «5 с темно-проснулся / 27 с спит», затем
  техническое пробуждение через `deltaSecs=942`), процесс теста заморожен, и «медленный» тест —
  просто тот, на котором машина уснула (942,48 с против `deltaSecs=942`). На бодрствующей машине
  время стабильно: подозрительно долгий прогон — сначала журнал питания, потом код.
