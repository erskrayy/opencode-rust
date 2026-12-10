# Xingchi: проверенный offline baseline

Проверено 2026-12-10: установленный `~/.opencode/bin/opencode` сообщает
`opencode v2.5.0`. Старые локальные зависимости `@opencode-ai/plugin: 1.19.6`
не определяют версию установленного приложения.

## Воспроизведение

```bash
python3 script/fork/compatibility.py
# Другой собранный бинарник, без изменения рабочего OpenCode:
python3 script/fork/compatibility.py --binary /absolute/path/to/opencode
# Source backend форка (checkout и Bun монтируются read-only):
python3 script/fork/compatibility.py --checkout .
# Rust CLI форка с тем же source backend:
python3 script/fork/compatibility.py --checkout . --binary /absolute/path/to/opencode-native
# Полный offline сценарий: read, подтверждённая test-only запись, restart, resume:
python3 script/fork/compatibility.py --checkout . --vertical
```

Требуются Python 3 и Linux bubblewrap (`bwrap`). Скрипт создаёт отдельное network
namespace: доступны только loopback и локальный HTTP stub; внешний API недоступен.
`/home` и `/etc` скрыты отдельными mounts, binary и сам harness подключены отдельными read-only
bind mounts. HOME, XDG config/data/state/cache, TMPDIR, проект и config создаются
во временном каталоге. Процесс получает новый whitelist environment, включая
отключённые auto-update, models fetch и project config discovery; `--standalone`
не подключается к пользовательскому фоновому серверу. После завершения временные
файлы удаляются. Timeout ограничивает процесс и его отдельную process group.

В режиме `--checkout` используется отдельный `opencode-fork.json`,
`OPENCODE_FORK_CONFIG_DIR`, `OPENCODE_FORK_CONFIG` и явно закреплённый
`OPENCODE_FORK_TS_BIN`. Обычный установленный OpenCode в этом режиме не вызывается.

Harness никогда не читает и не импортирует рабочий config, auth, history или
secret files. Конфигурация написана с нуля: provider `xingchi`, старое имя
`@ai-sdk/openai`, model `gpt-6.1-sol`, loopback base URL с `/v1`, явные фиктивные
ключ и actor header. Наличие actor header проверяется как настраиваемая возможность;
это не утверждение, что он нужен основному рабочему профилю `xingchi`.

## Результат установленной v2.5.0

Успешный запуск, exit 0, без ошибок и timeout. Зафиксировано три POST на
`/v1/responses`, `model: gpt-6.1-sol`, `stream: true`,
`Authorization: Bearer offline-fake-key`,
`x-openai-actor-authorization: offline-fake-actor`.

Основной запрос содержит `include`, `input`, `max_output_tokens`, `model`,
`prompt_cache_key`, `store`, `stream`, `text`, `tools`. Дополнительный внутренний
запрос без tools содержит `reasoning`; harness не полагается на точное число
служебных запросов. Пройден сценарий: SSE text → SSE function call `read` с
`{"path":"<temporary project>/fixture.txt"}` → реально выполненное чтение
фикстуры → tool output с `OFFLINE_FIXTURE_CONTENT` в следующем запросе → SSE
`OFFLINE_COMPLETE`. CLI выдал tool event со статусом `completed`.

## Сравнение source backend v2.5.1

`python3 script/fork/compatibility.py --checkout .` также прошёл: `vlocal`, exit 0,
три POST `/v1/responses`, тот же model, Bearer/actor headers, `stream: true`,
`store: false`, набор ключей тела и успешный цикл text → read → tool output → text.
Список инструментов различается: установленный v2.5.0 передал 11, source backend
5 (`cancel`, `question`, `skill`, `subagent`, `execute`): это поверхность Code Mode.
Harness выбирает объявленный `read`, когда он есть, иначе объявленный `execute`
с `return await tools.read({path: fixture})`; последняя версия прогона source
успешно проверяет именно этот путь. Это подтверждает проверенный протокол и read/tool цикл, но не равенство всех
инструментов или тела запроса byte-for-byte. До успешного прогона исправлен
source-mode self-spawn: дочерний Bun process теперь сохраняет preload OpenTUI;
без него standalone server завершался из-за `react/jsx-dev-runtime`.

## Вертикальный сценарий source backend

`--checkout . --vertical` прошёл, exit 0: потоковый текст → `execute` с
`tools.read` и `tools.patch({patchText})` → проверено реальное изменение файла
на `OFFLINE_EDITED_CONTENT` → финальный текст → завершение процесса CLI/private
server → новый запуск `--session <id>` → новый ответ `OFFLINE_RESUMED`.
Harness проверяет SQLite-файл во временном data dir, одинаковый session ID
после перезапуска и наличие старого `OFFLINE_COMPLETE` в новом HTTP input.
Пять POST (включая внутренние запросы), все только на loopback stub.

`--auto` действует только внутри этого теста с фиктивным провайдером и временным
проектом: это подтверждает выполнение разрешённой записи, но не тест ручного
диалога разрешений в TUI. Используется объявленный model-facing `execute`,
внутри — существующие `tools.read` и `tools.patch`; схема patch сверена с
`packages/core/src/tool/plugin/patch.ts` (`patchText`). Прямая `tools.edit`
для этой GPT-модели не зарегистрирована, поэтому harness её не использует.

SSE frames разбиваются на два write; это проверяет работу с фрагментированным
потоком на практике, но не гарантирует TCP packet boundaries и не заменяет
отдельные decoder tests для всех границ UTF-8/JSON.

## Rust CLI release

Проверено тем же полным сценарием:

```bash
python3 script/fork/compatibility.py --checkout . --vertical \
  --binary packages/cli-rs/target/release/opencode-native
```

Результат `opencode-native vlocal`, exit 0, без timeout и error logs. Пять POST
на `/v1/responses`, все фиктивные headers/model/stream assertions прошли.
`fixture_modified`, `database_saved`, `resumed_text`, `same_session` и
`history_restored` равны true; resumed process exit 0. Проверены настоящий
запуск release Rust CLI, делегирование закреплённому backend, выполненные
read/patch и продолжение сессии после завершения и повторного запуска CLI.
Интерактивная отрисовка TUI этим noninteractive `run` harness не проверяется.

## Механизм и границы

Статические строки установленного v2.5.0 подтверждают mapping
`@ai-sdk/openai` → `@opencode/ai/providers/openai`. В выбранном v2.5.1 путь
виден в `packages/core/src/aisdk-native.ts` (`rewrite`, `native`, `options`),
`packages/core/src/provider.ts` (`loadPackage`) и
`packages/ai/src/providers/openai.ts` (Responses раньше Chat).

Это миграция native adapter между v2.5.0 и v2.5.1, а не перенос работающего
приложения с AI SDK v1 runtime. Сохранять alias, settings, headers и auth refs;
не менять Xingchi на Chat Completions автоматически. Для parity упакованного
релиза запустить тот же harness на собранном v2.5.1. Успех на loopback подтверждает
формирование запроса и agent/tool цикл, но не совместимость удалённого Xingchi,
не его правила доступа и не реальную авторизацию. Реальных API-запросов не было.
