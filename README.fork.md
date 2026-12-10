# OpenCode Rust Fork — CLI preview

Форк OpenCode v2.5.1: существующий Rust/OpenTUI клиент со штатным TypeScript backend. Это исходная CLI/TUI версия для Linux, не полное переписывание на Rust. Upstream MIT и вложенные лицензии сохранены.

## Запуск из исходников

Нужны Bun из `package.json`, Rust toolchain из `packages/cli-rs/rust-toolchain.toml`, инструменты сборки upstream. Используются закреплённые зависимости.

```sh
bun install --frozen-lockfile
bun run fork:build
bun run fork --help
bun run fork /path/to/project
```

Для машин с ограниченной памятью сборку можно выполнить последовательно с меньшей оптимизацией TUI:

```sh
bun run --cwd packages/cli-rs cargo build --release --bin opencode-native -j 1 \
  --config 'profile.release.package.opencode-tui.opt-level=1' \
  --config 'profile.release.package.opencode-tui.codegen-units=256'
```

Локальный launcher: `script/fork/opencode-fork`; можно создать на него ссылку `~/.local/bin/opencode-fork`. Он использует исходники backend из этого checkout, поэтому каталог и установленные зависимости должны оставаться доступными. Самостоятельный бинарный дистрибутив пока не собран.

## Подключение API

```sh
bun run fork profile add
bun run fork profile list
bun run fork profile use fork-profile-my-api exact-model-id
```

Мастер спрашивает имя, отдельный режим `chat-completions` или `responses`, base URL, ссылку на секрет, точный model ID и capabilities. Поддерживаются Bearer, документированный auth header и локальный endpoint без ключа. Список `/models` не обязателен. Для расширенных настроек: `profile add --file profile.json`:

```json
{
  "id": "my-api",
  "name": "My API",
  "protocol": "chat-completions",
  "baseUrl": "https://example.com/proxy/v1",
  "auth": { "type": "bearer", "secret": { "type": "env", "name": "MY_API_KEY" } },
  "models": [{ "id": "exact-model-id", "tools": true, "images": false }]
}
```

Сохранение профиля не делает модельных запросов. Полный URL метода вместо base URL отклоняется. Укажите только реально поддерживаемые capabilities. Если context неизвестен, процент заполнения не показывается и автоматическая compaction по лимиту отключена; задайте известный лимит в JSON профиля. Без тарифа цена скрыта — это не означает бесплатность. Переключение для следующего запуска — `profile use`; между ходами текущей сессии — штатный `/models`. Во время незавершённых tools переключение не следует выполнять. Автоматическое получение моделей через API пока не добавлено; используется ручной ID и штатный список настроенных моделей.

Для сохранения существующего адаптера и headers можно импортировать **одного** провайдера:

```sh
bun run fork profile import /absolute/path/to/opencode.json provider-id
```

Импорт не меняет исходный файл. Ссылки на секреты сохраняются, относительные file refs становятся абсолютными; inline credentials переносятся в отдельные файлы форка с правами владельца. Они не шифруются: защита основана на правах файловой системы. OAuth/refresh остаются у штатной integration, подключаемой через `/connect`; автоматического копирования аккаунтов и истории нет.

## Изоляция и ограничения

Каталоги данных/config/state/cache/tmp используют namespace `opencode-rust-fork`, config — `opencode-fork.json`, project dir — `.opencode-rust-fork`, channel — `rust-fork`. Launcher выбирает private standalone backend этого checkout; исходный установленный `opencode` из PATH не используется. Явный `--server` означает подключение к указанному пользователем серверу. Upstream `upgrade`/`uninstall` отключены в форке.

Сохраняются штатные инструменты, permissions, sessions, diff и терминальный интерфейс. Не заявляется полный паритет preview Rust TUI со всеми функциями upstream. Роли моделей, автоматическая параллельная работа и новый интерфейс развилок отложены.

Xingchi проверяется на локальном HTTP/SSE стенде с фиктивными ключами, без внешней сети. Это подтверждает проверенный формат и tool cycle, **не реальную доступность удалённого API**. [Результаты и команды стенда](docs/compatibility/xingchi.md). Реальные запросы выполняются только по явной команде пользователя; стоимость неизвестна без подтверждённых тарифов.

Проверки launcher: `cd script/fork && bun test`; профильные тесты запускаются через wrapper из `packages/core`. [Дизайн](docs/superpowers/plans/2026-12-10-opencode-rust-fork-design.md) и [план](docs/superpowers/plans/2026-12-10-opencode-rust-fork.md) сохраняют исходное предложение; актуальные результаты находятся в compatibility документе и истории коммитов.

Проверено локально: release-сборка Rust, typecheck CLI/backend и launcher, профильные тесты, 306 protocol/stream тестов, 50 session/model/tool/permission тестов, тесты изоляции и source startup. Rust CLI прошёл полный offline read/patch/restart/resume; TUI запущен в PTY, выход по Ctrl+C восстановил терминал. Ручное подтверждение правки в TUI и реальная авторизация Xingchi пока не проверены. Изменения моделей по ролям и новый визуальный дизайн интерфейса не реализованы.
