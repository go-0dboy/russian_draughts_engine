# Russian draughts engine

Текущая версия — **v0.4.4**. [Релизы GitHub](https://github.com/go-0dboy/russian_draughts_engine/releases) · [Состояние проекта](docs/PROJECT_STATUS.md) · [Изменения](CHANGELOG.md) · [Сборка архива](docs/PUBLISHING.md)

[Структура проекта](docs/PROJECT_STRUCTURE.md) · [План развития](docs/STRENGTH_ROADMAP.md) · [Журнал решений](docs/STRENGTH_DECISIONS.md) · [Итоги матчей](docs/SERVER_RUNS.md)

[Подготовка публикации, сборка и сохранение тестов потоков](docs/PUBLISHING.md).

Движок русских шашек на JavaScript/Node.js. Горячий путь не использует `BigInt`: доска состоит из четырёх 32-битных битбордов, а ход — из пары `lo/hi`.

## После клонирования

Достаточно Node.js 20 или новее. Проверенные компактные базы до четырёх
фигур, Strategic Domain и расширенная книга входят в Git. Для быстрого
старта выполните `npm test` или `npm run play`.
Исторический корпус PDN и крупные базы устанавливаются отдельно.
[Сборка из свежего клона](docs/PUBLISHING.md#проверка-и-архив) · [Подключение баз](docs/TABLEBASE.md#подключение-и-релиз)

## Архитектура

Структура повторяет разделение ответственности Stockfish, но без буквального
копирования C++-слоёв, которые в V8 только добавили бы вызовы и объекты:

- `types.js` — типы, цвета, клетки и константы.
- `bitboard.js` — 32-битные маски и геометрия доски.
- `movegen.js` — генерация, make/undo и perft.
- `position.js` — игровая `Position`, облегчённая `SearchPosition`, 64-битный Zobrist и StateInfo-стек.
- `evaluate.js` — статическая оценка.
- `tt.js` — таблица транспозиций на типизированных массивах.
- `search.js` — iterative deepening, PVS/alpha-beta, capture quiescence и TT.
- `search-params.js` — 61 versioned параметр поиска, типы, границы и шаги tuner.
- `config/search-config.json` — боевой профиль селективного поиска.
- `engine.js` — публичный фасад (аналог UCI engine controller).
- `notation.js` — координатная и числовая PDN-FEN нотация.
- `pdn.js` — потоковый PDN reader и воспроизведение главной линии.
- `book.js` — построение и probing статистической дебютной книги.
- `nnue.js` — рантайм NNUE с инкрементальным `NnuePosition` для экспериментальных моделей.
- `tablebase.js` — загрузка legacy-базы и расчёт оценки из WDL/DTM.
- `tablebase-set.js` — шардированные базы, memory/paged lookup и
  проверяемая загрузка локальных или удалённых каталогов.
- `parallel.js` — persistent workers, root split/Lazy SMP и shared TT.
- `play-cli.js` — интерактивная консольная партия против движка и запись PDN 3.0.
- `main.js` — тесты, perft, benchmark и CLI поиска.

Артефакты отделены от runtime-кода: `config/` содержит активные параметры,
`data/pdn/` — корпуса партий, `data/nnue/` — обучающие наборы, `models/` —
кандидаты моделей, `books/` — дебютные книги, `reports/` — результаты матчей и
бенчмарков, `docs/` — документацию. Старые NNUE targets находятся только в
`data/nnue/legacy-rules-v1` и заблокированы проверкой версии правил.

Полный справочник по CLI, обучению, матчам и интерпретации метрик находится в
[`docs/TOOLS.md`](docs/TOOLS.md).

Проверка качества многопоточности: [`parallel:match`](docs/PARALLEL_MATCH.md) —
парные матчи с сохранением прогресса. Threads пока экспериментальный.

## Формат хода

`lo` хранит `from`, `to`, флаг взятия и превращения. `hi` — 32-битная маска всех побитых фигур. Это убирает пул, счётчик и распаковку цепочки из горячего пути.

Если поиск вернул легальный ход, его можно применить в той же позиции
через `engine.makeMove(result.bestMove)`. У строки `h2xf8(2:e7,g3)` в
скобках перечислены взятые фигуры в порядке полей. Для записи маршрута
в PDN до применения хода вызовите
`notation.formatPdnMove(engine.position, result.moveLo, result.moveHi)`.
В этом примере получится `h2:d6:f8`. Если начальное и конечное поля
допускают разные наборы взятых фигур, используйте полный маршрут или
исходную строку движка.

## Команды

```bash
npm run audit:code
npm run play
npm run engine:config
npm run search:tune:safe
npm run search:tune:validate
npm run lidraughts:hub:smoke
npm run lidraughts:bridge:setup
npm run lidraughts:bot
node main.js test
node main.js bench 10 3
node main.js perft 10
node main.js perft 8 divide
node main.js search 12 5000
node main.js searchbench 12 3
npm run pdn:validate
npm run book:build
npm run book:build:extended
npm run nnue:train
npm run nnue:audit
npm run tactical
npm run texel:tune
npm run texel:validate
npm run targets:pdn
npm run targets:selfplay
npm run nnue:dataset
npm run nnue:dataset:smoke
npm run nnue:sweep
npm run nnue:quantize
npm run tablebase:prepare:rust
npm run tablebase:build
npm run tablebase:verify
npm run tablebase:estimate
npm run tablebase:build:large
npm run tablebase:build:5
npm run tablebase:build:6
npm run tablebase:verify:large
npm run nnue:validate-targets
npm run tactical:nnue
npm run strength:sprt:nnue
npm run strength:sprt:book
npm run strength:sprt:book:extended
npm run psqt:train
npm run psqt:validate
npm run strength:sprt:psqt
npm run strength:professional-audit
npm run parallel:gate
npm run release:gates
npm run parallel
npm run search:parallel -- --threads 4 --mode root --time-ms 1000
npm run strength:depth
npm run strength:profile
npm run strength:profile:time
npm start
```

Автоматическая SPSA-настройка поиска, независимый fixed-time SPRT и защищённое
продвижение кандидата описаны в
[`docs/SEARCH_TUNING.md`](docs/SEARCH_TUNING.md). Tuner никогда не меняет боевой
`search-config.json` самостоятельно.

## Игра через консоль

Консоль автоматически проверяет [локальный регламент ничьих](docs/DRAW_RULES.md).
В API он доступен через `engine.status('local')`. Вызов `engine.status()`
сохраняет прежние правила для совместимости с матчами.

```bash
npm run play
```

При запуске игрок выбирает белые или чёрные, затем глубину поиска либо время
движка на один ход. Поддерживаются `c3-d4`, `c3d4`, сокращение `cd4`, а также
взятия `e5:c3` и `e5xc3`. Команды во время партии: `сдаюсь`, `ничья`, `выход`.
Сдача и принятая ничья завершают партию; `выход` прерывает её без сохранения.
Если у движка ровно один легальный ход (в том числе обязательное взятие), он
выполняется немедленно без запуска поиска. При нескольких вариантах взятия
поиск выбирает лучший из них.

Все завершённые партии дописываются в `data/pdn/console-games.pdn` в формате PDN 3.0 с
`GameType "25,W,8,8,A0,0"`. Для многоударного взятия сохраняется полный маршрут,
поэтому файл можно непосредственно проверять и использовать в training pipeline.
После каждого полухода записывается машинно-читаемый комментарий: источник хода,
`evalWhite` (всегда с точки зрения белых), `scoreStm` (с точки зрения ходившей
стороны), глубина, время, nodes/qnodes/NPS, число легальных ходов, TT/tablebase
hits, cutoffs, hashfull и PV. Время и счётчики обычного поиска включают
работу прерванной итерации. Ход, оценка, PV и глубина относятся к последней
завершённой итерации. Для введённого человеком хода сохраняется
помеченная статическая оценка после хода (`depth 0`, `nodes 0`), поскольку
параметры внешнего движка консоли неизвестны.
Консоль использует основной gate с локальным переопределением
`release-gates.local.json` и дополнительно проверяет `release-gates.large.json`.
Из доступных каталогов она выбирает каталог с наибольшим `maxPieces`.
Файл `release-gates.local.json` также применяется к новым процессам API,
протокола и бота. [Подключение рассчитанного каталога](docs/TABLEBASE.md#подключение-и-релиз)
Параметры можно передать без диалога:

```bash
npm run play -- --color black --time-ms 1000 --name Player --games data/human-games.pdn
npm run play -- --color white --depth 10 --no-book
npm run play -- --tablebase /data/tablebases/tablebases.json --tablebase-cache-mb 256
npm run pdn:analyze:console
```

Последняя команда заново анализирует все полуходы последней партии на depth 10,
сравнивает сыгранный ход с найденным лучшим и пишет
`reports/console-game-analysis.json`. Для более глубокого разбора:

```bash
node tools/analyze-pdn-game.js data/pdn/console-games.pdn last 14 reports/console-depth14.json
```

Benchmark делает JIT-разогрев и выводит медиану из указанного числа прогонов.
Результаты последнего рефакторинга и список намеренно сохранённого API находятся
в [`docs/CODE_AUDIT.md`](docs/CODE_AUDIT.md).

## Базы окончаний

В Git входит готовая компактная база 1–4 фигур объёмом 1,88 МиБ.
Проверено 14 722 180 позиций и 97 047 626 переходов. Поиск загружает
базу автоматически и возвращает число попаданий через `tbHits`.
Для больших наборов доступны ограниченный кэш и загрузка из HTTP.
На Mac рабочий движок подключает каталог 1–6 фигур через
`tablebases/active/tablebases.json`. Шестой шард в этом каталоге
называется `endgames-6.jstb3`. Команда `npm run engine:config` показывает
фактический путь к активной базе и значение `tablebase.maxPieces`.

Многопоточный Rust-сборщик выбирает режим RAM или disk по доступным
ресурсам, рассчитывает WDL/DTM и выпускает проверенный компактный каталог.
Для расчёта и полной проверки сохраняются отдельные контрольные точки.
Команды, миграция готовых файлов и проверка GPU описаны в
[документации баз](docs/TABLEBASE.md).

## Чистая итоговая сборка

```bash
npm run build:release
```

Команда каждый раз с нуля пересоздаёт только
`dist/russian-draughts-engine`, копирует runtime по whitelist, переносит только
разрешённые gates ресурсы и запускает smoke-тест API, протокола и SHA-256
manifest. Корпус PDN, datasets, кандидаты, тесты, benchmark-отчёты и training
tools в релиз не попадают. При одинаковых исходниках повторная сборка получает
тот же `buildId`.

Стандартная сборка использует публичный комплект из Git, а расширенная —
проверенный каталог из `tablebases/active/`. Обе команды пересоздают одну
и ту же папку `dist/russian-draughts-engine/`.

```bash
npm run release:gates:large
npm run build:release:large
```

Gate сверяет SHA-256 каталога и шардов по готовому отчёту верификации.
Чтобы сохранить оба варианта, по очереди запустите `npm run release:archive`
и `npm run release:archive:large`. [Правила структуры](docs/PROJECT_STRUCTURE.md)

Готовую папку можно подключить напрямую или упаковать:

```bash
npm install /path/to/dist/russian-draughts-engine
cd dist/russian-draughts-engine
npm run verify
npm pack
```

Внутри находятся CommonJS API, `index.d.ts`, исполняемый
`russian-draughts-engine`, документация интеграции и `FEATURES.md` со статусом
возможностей конкретной сборки. Лицензия — [MIT](LICENSE),
Copyright (c) 2026 go-0dboy. Текст лицензии включён в runtime-релиз.

## Игровая сила по глубинам

`tools/depth-match.js` проводит круговой турнир. Для каждой PDN-позиции каждая
пара глубин играет две партии со сменой цветов. Отчёт содержит W/D/L, score,
оценочный Elo, 95% интервал, узлы и NPS:

```bash
# depths, openings, opening ply, maximum game ply, corpus, report
node tools/depth-match.js 4,6,8 6 8 160 data/pdn/russian2012.pdn reports/depth-strength.json
```

Текущий малый regression match из 36 партий: depth 4 — 16.7% (`-182 Elo`),
depth 6 — 50% (`0 Elo`), depth 8 — 83.3% (`+182 Elo`). Шесть дебютов — слишком
мало для заявления об абсолютной силе; для сравнения версий используйте не менее
50–100 дебютов и одинаковые seed/Node/CPU.

## Совпадение с человеческими ходами

`human-agreement.js` берёт одну позицию из каждой выбранной отложенной партии,
не показывает движку продолжение и сравнивает точный 64-битный ход. Обязательные
ходы отделяются от позиций выбора; также считаются capture/quiet, стадии партии,
случайный baseline и 95% Wilson interval:

```bash
# depths, positions, minimum ply, corpus, report
node tools/human-agreement.js 4,6,8 1000 8 data/pdn/russian2012.pdn reports/human-agreement.json
```

Текущий результат на 1000 позициях: общее agreement `52.3% / 56.3% / 56.6%`,
а в 767 позициях реального выбора — `37.8% / 43.0% / 43.4%` для depth 4/6/8.
Случайный baseline в позициях выбора — `15.7%`. Совпадение не равно объективной
силе: человек может ошибаться, а несколько разных ходов могут быть равноценны.
Для регрессии качества основными являются `choice` и разбиение по стадиям.

## Корпус PDN

`pdn.js` читает 61-МБ файл потоком, поэтому объём корпуса не становится объёмом
heap. Учитываются теги, CRLF, комментарии `{...}` и `;`, NAG, вложенные варианты,
номера ходов, координатные цепочки взятий, результаты `2-0/0-2/1-1` и стартовые
позиции с числовыми клетками `1..32`.

```bash
# весь файл; ненулевой exit code означает хотя бы одну невоспроизводимую партию
node tools/pdn-validate.js data/pdn/russian2012.pdn

# первые 5000 партий для быстрого smoke test
node tools/pdn-validate.js data/pdn/russian2012.pdn 5000

# JSON-книга: вход, выход, глубина, минимальная частота, split
node tools/build-book.js data/pdn/russian2012.pdn books/book-candidate.json 20 3 train
```

Книга детерминирована при `randomness=0`, хранит для каждого 64-битного Zobrist
ключа число побед/ничьих/поражений каждого хода. Она не включена автоматически:
сначала сравните матчи с книгой и без неё на одинаковом контроле времени.
Для strength gate книга строится только на train-fold, а позиции матча берутся
только из независимого validation-fold.

## NNUE

Trainer не требует Python/TensorFlow и воспроизводим при фиксированном seed:

```bash
# вход, модель, число партий
node tools/train-nnue.js data/pdn/russian2012.pdn models/nnue/nnue-wdl.json 10000
```

Сеть использует 129 бинарных признаков (4 типа фигур × 32 клетки + очередь хода), clipped ReLU
и один выход. Результат партии — слабая метка: это удобный bootstrap, но не
доказательство усиления. Поэтому модель намеренно не подменяет `evaluate.js`.
Перед включением нужны: раздельные train/validation по партиям, сравнение MSE с
обычной оценкой, фиксированный tactical suite и статистически значимый матч.
Runtime загружается через `NnueEvaluator.load('models/nnue/model.json')`.

Старый экспериментальный WDL-кандидат сохранён в `models/nnue/rejected/`.
Pipeline v2
строит balanced targets на depth 9, добавляет реальный terminal WDL self-play и
держит validation fold отдельно на уровне целых партий:

```bash
npm run nnue:validate
npm run eval:bench
npm run nnue:dataset          # 40 000 PDN + до 20 000 self-play targets, depth 9
npm run nnue:sweep            # PDN deep-search: absolute/side-relative, hidden 32/64/96
npm run nnue:sweep:mixed      # экспериментальный PDN + self-play sweep
npm run nnue:quantize         # winner -> Int16 weights / Int32 accumulator
npm run nnue:validate-targets # independent, exact-FEN-deduplicated holdout
npm run tactical:nnue
```

Результаты ниже относятся к отклонённой сети v1. Текущий holdout (4983 партии,
52 330 позиций): NNUE MSE `0.3920`, классическая
оценка `0.3891`; точность знака в решающих партиях `55.10%` против `55.95%`.
Следовательно, сеть пока не прошла quality-gate. Кроме того, полный пересчёт
аккумулятора даёт около 0.33 млн оценок/с против 1.92 млн у `evaluate.js`.
Старый dataset содержал 27 807 train-позиций (20 000 PDN + 7 807 self-play) и
3 216 validation-позиций. Из исходных 4 000 удалены 784 exact-FEN пересечения с
train. Потоковое детерминированное перемешивание устраняет
сдвиг от последовательных PDN/self-play блоков. Лучший кандидат — 129→32→1:
holdout MSE `0.06672`, улучшение `3.84%` против нулевого predictor и `14.16%`
против classical на этой target-метрике. Эти targets и результаты теперь
архивированы как `legacy-rules-v1` и не являются evidence. Квантование с scale 4096 не имело
saturation и меняет MSE менее чем на `0.000002`.

Инкрементальный accumulator реализован в `NnuePosition`. Вместо копирования всей
скрытой матрицы на каждом узле он хранит sparse-журнал изменённых признаков;
make/undo сверяется с полным refresh. Для квантованной сети microbenchmark даёт
около 0.92 млн инкрементальных оценок/с против 0.30 млн при полном refresh и
2.67 млн у classical (числа зависят от CPU/Node). Несмотря на хороший holdout,
кандидат прошёл лишь 7/10 tactical и был отклонён SPRT после 44 партий
(`1–0–43`, H0 accepted). Поэтому `EvalFile` закрыт.

Новый runtime поддерживает `side-relative-factorized-v2`: 132 входа, два
инкрементальных accumulator перспектив и форматы float v2 / quantized q2.
Mini-batch AdamW trainer и sweep сравнивают absolute и side-relative сети.
End-to-end smoke пройден, однако полный dataset и strength gates обязательны —
smoke-модель не публикуется как `EvalFile`.

Полный прогон rules revision 2 от 5 сентября 2026 года показал важный доменный
сдвиг. Все четыре сети на смешанных 60 000 targets проиграли validation
baselines; лучший mixed-кандидат имел MSE `0.099821` против `0.087089` у zero и
`0.091410` у classical. Кандидат 132→96→1, обученный только на 40 000
PDN deep-search targets, получил на независимых 5 240 позициях MSE `0.066286`
после Int16/Int32-квантования: улучшение `23.89%` против zero и `27.49%` против
classical, tactical `11/11`, saturation `0`. Несмотря на это, решающий depth-6
SPRT отклонил его после 316 партий: `86–109–121`, score `44.46%`, LLR `-3.009`,
`accepted-h0`. Поисковая скорость составила `161 766` против `1 159 354` NPS.
NNUE остаётся отклонённой, но `EvalFile` больше не означает только нейросеть:
принятая целочисленная PSQT-модель описана ниже и загружается через тот же
протокольный параметр.

`models/eval-psqt-v1.json` обучена на rules-v2 deep-search targets и
обновляется инкрементально в `SearchPosition`. На независимых 5 215 позициях
она улучшила MSE на `18.77%`, MAE на `2.90%`, прошла tactical `11/11` и depth-8
SPRT: `274–299–215`, score `53.74%`, LLR `3.022`, `accepted-h1`. Скорость поиска
составила `1 283 490` против `1 291 312` NPS (`99.4%`). Поэтому именно эта
классическая модель была первым принятым `EvalFile`; NNUE по-прежнему выключена.

Текущий `EvalFile` — `models/eval-strategic-domain-v1.json`. Поверх PSQT он
оценивает центр, мобильность, структуру, проходные, угрозу превращения,
блокирование и распределение сил по флангам. На двух независимых depth-6
выборках профессиональных партий совпадение при реальном выборе выросло с
`45.11%` до `47.20%` и с `45.34%` до `47.18%`. Решающий depth-8 SPRT против
PSQT принят после 654 партий: `221–268–165`, score `54.28%`, LLR `3.014`.
Цена усиления — более медленная оценка; измеренный матчевый минимум остался
выше 250 тысяч NPS, поэтому модель пригодна для анализа и прошла специальный
strategic speed gate.

Дополнительный проход без книги охватил все 109 617 партий и 5 185 789
полуходов. В 4 084 595 позициях с несколькими легальными ходами совпадение с
профессионалами выросло с `30.494%` до `30.656%` (+6 625 ходов), особенно в
миттельшпиле и окончаниях. Полный отчёт: `reports/corpus-agreement.json`.

Для недельного расчёта без выборок добавлен возобновляемый pipeline глубокой
разметки каждой позиции и обучения нескольких NNUE. Инструкция:
[`docs/DEEP_TRAINING.md`](docs/DEEP_TRAINING.md).

После rules revision 2 заново обучен отдельный WDL-smoke на 10 000 партиях. На
112 161 holdout-позиции он получил MSE `0.37595` против `0.38467` у classical,
но меньшую decisive accuracy (`53.22%` против `55.23%`), поэтому сохранён в
`models/nnue/rejected/`, а не включён в движок.

## Многопоточность

`ParallelSearcher` держит persistent worker pool и поддерживает root split и
Lazy SMP. Общая TT использует `SharedArrayBuffer` и неблокирующие
блокировки кластеров для согласованного чтения и записи. Lazy workers получают разные root-order offsets, а
root work stealing использует главный поток для первого хода, после чего
`threads − 1` workers забирают пакеты оставшихся ходов. Первый точный score
задаёт null-window; fail-high перепроверяется полным окном. Gate требует
совпадения хода и оценки и ускорения ≥1.05x на каждой из глубин 11–13.
`Threads` в протоколе закрыт. API анализа и workers поддерживают явно
загруженные квантованные сети в экспериментальном режиме.

## Автоматические матчи, SPRT и публикация опций

`tools/sprt-match.js` проводит партии парами со сменой цвета и использует
логистический SPRT с `elo0=-5`, `elo1=20`, `alpha=beta=0.05`. Решение принимается
только после завершения пары. Он поддерживает кандидаты `eval`, `book`,
`search` и `policy`, пишет
полный JSON-отчёт и прекращает матч при пересечении H0/H1:

```bash
node tools/sprt-match.js eval models/nnue/candidate-v2.q.json 6 400 data/pdn/russian2012.pdn reports/sprt-nnue-v2.json -5 20 validation resume
node tools/sprt-match.js book books/book-candidate.json 6 400 data/pdn/russian2012.pdn reports/sprt-book-independent.json -5 20 validation resume
```

Все match-отчёты, рассчитанные до исправления полного боя дамки, перемещены в
`reports/legacy-rules-v1`. Книга была пересобрана на rules revision 2 и заново
принята независимым SPRT после 168 партий: `76–62–30`, score `63.69%`, LLR
`3.049`, `accepted-h1`. Затем двухуровневая книга до 32-го полухода была
проверена против неё на том же независимом split: `383–667–312`, score
`52.61%`, LLR `2.995`, `accepted-h1`. Именно расширенная книга теперь является
`BookFile`; проверенная база окончаний до 4 фигур также включена. NNUE и Threads
пока закрыты. Каждый артефакт и отчёт привязаны к своему SHA-256.
`tools/release-gates.js` работает fail-closed. `BookFile` требует H1 в
book SPRT; `TablebaseFile` — полного WDL/DTM verification report и совпадающего
SHA-256; `EvalFile` одновременно требует
улучшение на holdout, 100% tactical и H1. Для PSQT и NNUE порог
скорости 0.95× baseline NPS. Для Strategic Domain действуют пороги
0.35× и 250 000 NPS. `Threads` требует глубины 11, 12, 13,
совпадающие ход и score, не менее трёх повторов и speedup ≥1.05 на каждой глубине.
Hub/UCI публикует только реально прошедшие опции. Экспериментальный многопоточный
анализ доступен отдельно через `npm run search:parallel` и `Engine.searchParallel()`:
[устройство, ограничения и запуск](docs/PARALLEL.md).
Подробный воспроизводимый pipeline описан в [`docs/TRAINING.md`](docs/TRAINING.md).

## Tactical suite и Texel

`npm run tactical` проверяет 11 эталонных позиций, включая обязательное полное
взятие дамкой. Активную оценку показывает `npm run engine:config`. Параметры
`config/eval-params.json` используются как резервные при отключённом EvalFile или модели v1 базовой оценки. Texel tuner всегда пишет отдельный
`eval-params.tuned.json`: текущий кандидат улучшил holdout MSE на 2.04%, но
прошёл только 9/10 tactical cases, поэтому автоматически не принят.

## Правило приёмки производительности

Набор проверок зависит от [затронутых подсистем](docs/DEVELOPMENT.md). Для полной приёмки ядра перед выпуском используются следующие команды.

```bash
npm test
node main.js perft 10       # строго 22 450 647 узлов
node main.js bench 10 5     # сравнивать медиану после JIT-разогрева
node main.js searchbench 12 5
npm run pdn:validate
```

NPS шумит из-за JIT, температуры CPU и фоновой нагрузки. Изменение принимается
по медиане нескольких прогонов; корректность — только по точному perft и полному
replay корпуса. Фиксируйте версию Node и параметры машины рядом с результатом.

## Проверенные оптимизации поиска

MovePicker теперь использует гибрид: 1 ход не сортируется, 2–3 хода используют
inline scoring, а при 4+ score вычисляется один раз в типизированный массив.
Чередующийся A/B на depth 11 сохранил одинаковые PV, score и nodes и дал
`1.07x–1.15x` на трёх позициях. `npm run bench:search-ab` воспроизводит сравнение.

Эксперименты с countermove/history penalties и mate-distance pruning отклонены
из-за tactical-регрессии либо потери скорости. Root TT ordering оставлен только
за флагом `rootTtMove: true`: матч из 100 партий показал 45.5% (`−31 Elo`) при
росте скорости, поэтому по умолчанию он выключен. Целочисленный Texel-кандидат
улучшает WDL holdout на 2.10%, но набрал лишь 53.5% (`+24 Elo`, интервал
`−39…+89`) в 100 партиях, поэтому также не заменяет baseline.

## Активный профиль поиска v4

При поиске на заданную depth профиль делает однополуходное продление при
единственном ходе и превращении, но расходует не более одного продления на
ветвь. LMR начинается с depth 4 и пятого хода. При конечном `timeMs`
адаптивный профиль отключает продления и использует LMR depth/move 3/3.
Активные параметры хранятся в `config/search-config.json` и выводятся
командой `npm run engine:config`. В поиске по времени без баз лучший ход
предыдущей итерации проверяется первым.

Далее приведены исторические результаты, на которых выбирался профиль v3.
Воспроизвести сравнение можно отдельной командой.

```bash
npm run strength:profile
```

На одинаковой depth 6 новый профиль набрал `45–43–12` в 100 парных партиях:
66.5%, оценочно `+119 Elo`, 95% интервал `+69…+174`. Цена — примерно `1.62x`
узлов и времени при практически прежнем NPS. При одинаковых 10 мс результат
был `17–22–11` (56%, интервал пересекает ноль), а 50-мс smoke — `2–8–0`.
На 300 отложенных человеческих позициях depth 6 agreement в позициях выбора
не снизился: 43.64% против 43.22%. Контрольный depth-10 searchbench занимает
в историческом замере около 0.02–0.71 с на трёх эталонных позициях, поэтому профиль
остаётся пригодным для интерактивного анализа. Абсолютные времена зависят от
CPU, Node.js и фоновой нагрузки.

Неадаптивный v2 на 200 партиях при 50 мс/ход дал
`50–95–55`: 48.75%, `−9 Elo`, 95% интервал `−44…+26`. Это нейтральный результат,
а не пройденный gate. Средняя завершённая глубина была 11.82 у v2 против 12.96
у legacy, NPS — 0.944×. Полная команда `npm run strength:profile:time` также
проверяет 100 и 250 мс. Независимые пары распределяются между четырьмя match
workers, но каждый движок остаётся однопоточным. Принимать профиль по времени
можно только после всех контролей.

Контроль 100 мс также нейтрален: `54–90–56`, 49.5%, `−3 Elo`, 95% интервал
`−39…+32`; средняя depth 11.57 против 12.60, NPS 0.961×. Совпадение двух
нейтральных результатов показывает, что fixed-depth преимущество нельзя
автоматически трактовать как выигрыш при реальном лимите времени.

На 250 мс неадаптивный v2 проиграл статистически значимо: `26–123–51`, 43.75%,
`−44 Elo`, 95% интервал `−74…−14`. Поэтому именно этот режим отклонён, а v3
использует real-time-safe budget. Регрессионный тест подтверждает, что поиск с
конечным временем и достаточным лимитом воспроизводит legacy depth-8 signature
`c3-b4`, score `−1`, 10 772 nodes; depth-only сохраняет усиленную signature.

## Протокол

`npm start` запускает строчный Hub/UCI-подобный протокол. `BookFile`, `EvalFile`,
`TablebaseFile`, `TablebaseCache`, `TablebaseCacheMB`, `TablebaseMaxPieces` и
`Threads` появляются в `uci`/`hub` и принимаются через
`setoption` только если соответствующие поля `release-gates.json` открыты.
Поддерживаются:

```text
uci | hub
isready
ucinewgame
setoption name Hash value 64
position startpos moves a3-b4 b6-a5
position fen W:Wa3,Kc5:Bb6,Kh8
go depth 12 movetime 5000
go wtime 60000 btime 60000 winc 1000 binc 1000
legal
d
status
quit
```
