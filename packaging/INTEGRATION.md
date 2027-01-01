# Подключение движка

## 1. Прямой JavaScript API

Основная точка входа — `require('russian-draughts-engine')`. Рекомендуемый
высокоуровневый класс — `Engine`.

```js
const { createEngine } = require('russian-draughts-engine');

async function chooseMove(fen) {
    const engine = createEngine({ hashMb: 32 });
    try {
        engine.setPosition(fen);
        return engine.search({ depth: 9, timeMs: 1000 });
    } finally {
        await engine.close();
    }
}
```

По умолчанию используется проверенный versioned профиль `SEARCH_CONFIG` v4.
Для исследований его можно переопределить при создании движка; параметры будут
одинаково переданы обычному поиску и worker pool:

```js
const { Engine, SEARCH_CONFIG } = require('russian-draughts-engine');

console.log(SEARCH_CONFIG.version); // 4
const engine = new Engine({
    hashMb: 64,
    searchOptions: { maxExtensions: 1, lmrMinDepth: 4, lmrMoveIndex: 4 }
});
```

При поиске на заданную глубину v4 использует ограниченные продления.
При конечном `timeMs` адаптивный режим отключает продления и меняет пороги
LMR. Вызов `search()` синхронный. `timeMs` задаёт бюджет поиска, который
может быть превышен между проверками дедлайна или при простое потока.
Итоговые `timeMs` и `nodes` включают прерванную итерацию, а ход, оценка,
PV и глубина соответствуют последней завершённой. `onInfo` сообщает
промежуточные результаты.

`setPosition()` принимает `startpos` либо переносимый формат вида
`W:Wc3,Ke5:Bb6,Kh8`. Второй аргумент — массив уже сыгранных координатных ходов.
`searchParallel()` возвращает Promise. Постоянный Engine
следует переиспользовать между ходами, чтобы сохранять TT и не пересоздавать
workers. Перед завершением процесса вызовите `await engine.close()`.

Для экспериментального многопоточного анализа сначала выполните
`await engine.prepareParallel({ threads: 4 })`, затем
`await engine.searchParallel({ threads: 4, mode: 'root', timeMs: 1000, useBook: false })`.
Подготовка не выполняет поиск: она выносит запуск workers за бюджет хода.
Альтернативный режим — `mode: 'lazy'`. API не означает допуск Threads в протокол:
статус указан в FEATURES.md. Ограничения и критерии приёмки — [PARALLEL.md](PARALLEL.md).

Проверенная база окончаний из release assets загружается автоматически. В
результате поиска `tbHits` показывает число точных проб. Её можно заменить через
`engine.loadTablebase(filename)` или отключить через `engine.clearTablebase()`.
Формат и ограничение правила 15 ходов описаны в [TABLEBASE.md](TABLEBASE.md).

Большие наборы подключаются manifest-файлом и могут работать через ограниченный
страничный cache:

```js
engine.loadTablebase('/data/tablebases/tablebases.json', {
    mode: 'paged', cacheMb: 256, maxPieces: 6
});

await engine.loadTablebaseAsync('https://example.org/tablebases.json', {
    cacheDir: './tablebase-cache', mode: 'paged', cacheMb: 256, maxPieces: 5
});
```

Удалённые shard-файлы докачиваются через HTTP Range и проверяются по размеру и
SHA-256 до активации. Поиск никогда не блокируется на HTTP-запросе.

Низкоуровневые модули доступны как `movegen`, `bitboard`, `notation`, `types` и
`evaluation`. Они предназначены для адаптеров GUI, серверов и исследовательских
инструментов; `Engine` остаётся наиболее стабильной границей интеграции.

## 2. Отдельный процесс

```bash
./node_modules/.bin/russian-draughts-engine
```

Пример обмена строками через stdin/stdout:

```text
uci
isready
position startpos moves a3-b4 b6-a5
go depth 10 movetime 1000
quit
```

Ответ содержит строки `info ...` и завершает поиск строкой `bestmove ...`.
Поддерживаются `uci|hub`, `isready`, `newgame|ucinewgame`, `setoption`,
`position`, `move`, `go`, `legal`, `d`, `status`, `quit`.

## 3. Интерактивная игра

После установки пакет предоставляет отдельную команду:

```bash
./node_modules/.bin/russian-draughts-play
```

Эквивалент из папки пакета — `npm run play`. Без параметров команда спрашивает
цвет игрока и предлагает выбрать глубину либо время на ход. Для автоматического
запуска диалога с готовыми настройками:

```bash
russian-draughts-play --color black --time-ms 1000 --games ./human-games.pdn
russian-draughts-play --color white --depth 10 --name Player
```

Только завершённые по правилам, сдачей или соглашением на ничью партии
добавляются в общий PDN-файл. Команда `выход` не записывает незавершённую партию.
В исходном проекте консоль учитывает основной gate, его локальное
переопределение и `release-gates.large.json`. В готовой поставке консоль
использует встроенный gate. Нестандартный локальный каталог или HTTP URL задаётся через
`--tablebase FILE`; `--no-tablebase` полностью отключает окончания для партии.

## 4. Release gates

`BookFile`, `EvalFile`, `TablebaseFile`, `TablebaseCache`, `TablebaseCacheMB`,
`TablebaseMaxPieces` и `Threads` объявляются протоколом только если они были
разрешены при сборке в `release-gates.json`. Не рассчитывайте на наличие этих
опций: сначала отправьте `uci`/`hub` и разберите строки `option name ...`.

Библиотечный API оставляет экспериментальные методы доступными разработчику,
но опубликованный протокол работает fail-closed. Разрешённые модель или книга
копируются внутрь `assets/`; абсолютные пути исходного проекта в релиз не
попадают.

Eval loader поддерживает принятую целочисленную PSQT, а NNUE loader совместим с
absolute форматами v1/q1 и side-relative factorized v2/q2. Новая модель не
считается совместимой с релизом только потому, что она загружается: для
публикации `EvalFile` одновременно требуются holdout,
tactical, speed и независимый SPRT gates.

## 5. Совместимость

- Node.js 20 или новее;
- CommonJS (`require`);
- без внешних npm-зависимостей;
- worker threads требуют обычный Node.js runtime и не предназначены для браузера;
- числовые bitboards представлены 32-битными значениями, ходы — парой `lo/hi`.

Файл `index.d.ts` предоставляет основные TypeScript-типы. Для ESM используйте
`createRequire` или default namespace interop CommonJS вашего bundler/runtime.
