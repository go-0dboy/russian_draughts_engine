# Russian Draughts Engine

Лицензия — [MIT](LICENSE), Copyright (c) 2026 go-0dboy.

Готовый runtime-релиз движка русских шашек для Node.js 20+. Он предоставляет:

- CommonJS API для непосредственного подключения к приложению;
- Hub/UCI-подобный текстовый протокол для запуска отдельным процессом;
- 32-битные bitboards, packed moves, alpha-beta/PVS, TT и quiescence;
- поиск v4 с отдельными настройками LMR для анализа по глубине и по времени;
- runtime NNUE v1/v2 и quantized q1/q2, включая dual side-relative accumulator;
- persistent pool для Root и Lazy SMP через JavaScript API;
- компактную WDL/DTM-базу с покрытием из `FEATURES.md` и поддержку локальных и HTTP-каталогов большей ёмкости;
- книгу, загрузку классической оценки и NNUE и протокольные опции по release gates;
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

async function main() {
    const engine = new Engine({ hashMb: 64 });
    try {
        engine.setPosition('startpos');
        const result = engine.search({ depth: 10 });
        console.log(result.bestMove, result.score, result.nodes, result.nps);
    } finally {
        await engine.close();
    }
}

main().catch(console.error);
```

Для списка и применения хода используйте следующий фрагмент внутри
приведённого выше блока `try`.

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
