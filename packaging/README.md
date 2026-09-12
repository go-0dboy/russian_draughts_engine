# Russian Draughts Engine

Лицензия — [MIT](LICENSE), Copyright (c) 2026 go-0dboy.

Готовый runtime-релиз движка русских шашек для Node.js 20+. Он предоставляет:

- CommonJS API для непосредственного подключения к приложению;
- Hub/UCI-подобный текстовый протокол для запуска отдельным процессом;
- 32-битные bitboards, packed moves, alpha-beta/PVS, TT и quiescence;
- адаптивный search v3: ограниченные extensions для depth-only и безопасный timed budget;
- runtime NNUE v1/v2 и quantized q1/q2, включая dual side-relative accumulator;
- persistent root-work-stealing pool (публикуется протоколом только после gate);
- точную WDL/DTM-базу окончаний и поддержку локальных/HTTP шардов 4+ фигур;
- опциональные book, classical/NNUE EvalFile, tablebase и worker threads — только после release gates;
- интерактивную игру в терминале с накопительной записью завершённых партий в PDN 3.0.

В пакет намеренно не входят исходный PDN-корпус, обучающие datasets, тесты,
benchmark-отчёты и инструменты настройки.

## Установка

Из локально собранной папки:

```bash
npm install /path/to/dist/russian-draughts-engine
```

Либо упакуйте tarball для реестра или передачи другому проекту:

```bash
npm pack
```

## Быстрый старт

```js
const { Engine } = require('russian-draughts-engine');

const engine = new Engine({ hashMb: 64 });
engine.setPosition('startpos');
const result = engine.search({ depth: 10 });
console.log(result.bestMove, result.score, result.nodes, result.nps);
await engine.close();
```

Список ходов и применение хода:

```js
const moves = engine.legalMoves();
if (!engine.makeMove(moves[0])) throw new Error('illegal move');
console.log(engine.fen(), engine.status());
```

Подробнее: [INTEGRATION.md](INTEGRATION.md). Состояние функций конкретной
сборки находится в [FEATURES.md](FEATURES.md), контроль целостности — в
`manifest.json`.

## Проверка релиза

```bash
npm run verify
npm start
npm run play
```

`npm run play` предлагает выбрать цвет и контроль движка. Ходы принимаются как
`c3-d4`, `c3d4`, `cd4`, взятия — как `e5:c3` или `e5xc3`. Команды `сдаюсь` и
`ничья` корректно завершают партию, а `выход` прерывает её без записи. По умолчанию
завершённые партии дописываются в общий файл `data/pdn/console-games.pdn`; другой путь
задаётся параметром `--games`. Игра автоматически выбирает доступный каталог баз
с максимальным покрытием; явно указать его можно через `--tablebase FILE`, а
отключить — через `--no-tablebase`. Единственный легальный ход выполняется сразу
без лишнего поиска; несколько допустимых взятий по-прежнему сравниваются поиском.

Перед публичной публикацией владелец проекта должен выбрать лицензию: пакет
помечен `UNLICENSED`, потому что build script не принимает юридические решения
за автора.
