# Инструменты разработки, обучения и оценки

Матчевая проверка Root/Lazy SMP: [запуск, resume и интерпретация](PARALLEL_MATCH.md),
команда `npm run parallel:match`.

Этот документ описывает рабочие команды проекта, создаваемые ими артефакты и
порядок принятия изменений. Все команды запускаются из корня проекта на Node.js
20 или новее.

Полный многодневный pipeline разметки всех 5,18 млн позиций и обучения описан в
[`docs/DEEP_TRAINING.md`](DEEP_TRAINING.md).

## Главный принцип

Ни модель, ни книга, ни новый профиль поиска не принимаются по одной метрике.
Порядок проверки всегда такой:

1. корректность правил и точный `perft`;
2. unit/integration tests и tactical suite;
3. независимый validation-набор;
4. скорость относительно baseline;
5. парные матчи со сменой цвета;
6. статистический результат SPRT;
7. только после этого — `release:gates` и сборка релиза.

Targets, NNUE-модели, tactical/SPRT/parallel evidence содержат
`rulesRevision`. Артефакты без текущей ревизии не допускаются к публикации.
Исторические файлы предыдущей ревизии лежат в каталогах `legacy-rules-v1`.

## Проверять только затронутый контур

Полный список ниже нужен перед крупным релизом, но не после каждого изменения.
Изменение EvalFile требует evaluator unit tests, holdout, tactical и матч/SPRT;
оно не требует повторного `perft`, проверки PDN или пересчёта tablebase.
Изменение генератора или make/undo, наоборот, требует perft, PDN replay и
tablebase compatibility. Изменение упаковки релиза требует release tests и
smoke. Уже подписанные SHA-256 артефакты не пересчитываются, пока не изменился
сам файл, `rulesRevision` или код, который его читает.

## Полная проверка перед релизом

После изменения генератора, позиции, оценки или поиска выполните:

```bash
npm run audit:code
npm test
npm run tactical
node main.js perft 10
npm run bench
npm run searchbench
npm run pdn:validate
npm run pdn:validate:console
npm run nnue:audit
npm run tablebase:verify
npm run build:release
npm run release:smoke
node dist/russian-draughts-engine/verify-release.js
```

Тяжёлые strength/SPRT и многопоточные проверки запускаются отдельно: они могут
занимать от минут до часов. Пересчёт больших tablebase может занимать часы или
дни и требовать много дискового пространства.

## Основные команды движка

| Команда | Назначение | Основной результат |
|---|---|---|
| `npm test` | Встроенные проверки генератора, make/undo, поиска, NNUE, CLI, tablebase и release | Все тесты должны пройти |
| `npm run tactical` | Поиск решений эталонных тактических позиций | Сейчас ожидается `11/11` |
| `npm run audit:code` | Проверка относительных import/require и очевидного мёртвого кода | `0 warnings` |
| `node main.js perft N` | Точное число листьев на глубине `N` | На depth 10: `22 450 647` |
| `node main.js perft N divide` | Разбивка perft по корневым ходам | Поиск ветви расхождения |
| `npm run bench` | JIT-разогретый perft benchmark | Узлы, время, NPS |
| `npm run searchbench` | Поисковые сигнатуры на нескольких позициях | Лучший ход, score, nodes, NPS |
| `npm run search` | Один поиск из начальной позиции | Лучший ход и статистика |
| `npm run targets:deep:corpus` | Deep-search target для каждого полухода, возобновляемо | `data/training/deep-corpus-v1` |
| `npm run nnue:campaign:deep` | NNUE 64/96/128 с checkpoint каждой эпохи | `models/nnue/deep-corpus-v1` |
| `npm run strength:sprt:search:full` | Отдельный SPRT полного search-профиля | `reports/sprt-search-full-width-v1.json` |
| `npm run play` | Консольная игра с записью завершённых партий | `data/pdn/console-games.pdn` |
| `npm run pdn:analyze:console` | Повторный depth-10 анализ последней консольной партии | `reports/console-game-analysis.json` |
| `npm start` | Hub/UCI-подобный строковый протокол | Подключение GUI/сервиса |

Параметры консольной игры:

```bash
npm run play -- --color black --time-ms 1000 --name Player
npm run play -- --color white --depth 10 --no-book
npm run play -- --tablebase tablebases/endgames-compact/tablebases.json --tablebase-cache-mb 256
```

Доступны `--color`, `--depth` или `--time-ms`, `--games`, `--name`, `--hash`,
`--tablebase`, `--tablebase-cache-mb`, `--no-tablebase`, `--no-book`.

Каждый полуход сохраняется с PDN-комментарием `EngineAnnotations v1`.
`evalWhite` всегда положителен в пользу белых, а `scoreStm` положителен в пользу
стороны, которая делала ход. Поэтому отрицательный `scoreStm` чёрных означает,
что поиск уже считает позицию чёрных хуже, а не ошибку выбора минимального хода.
Также сохраняются depth, timeMs, nodes, qnodes, NPS, legal, TT/tablebase hits,
cutoffs, hashfull и PV. Для обычного поиска время и счётчики включают
финальную прерванную итерацию. Ход, оценка, PV и глубина берутся из
последнего завершённого результата. Введённые пользователем ходы имеют `source human` и
статическую оценку после хода; статистика неизвестного внешнего движка не
выдумывается.

Повторный анализ старой партии:

```bash
npm run pdn:analyze:console
node tools/analyze-pdn-game.js data/pdn/console-games.pdn last 14 reports/console-depth14.json
```

Аргументы: `PDN GAME|last DEPTH OUTPUT`. Отчёт хранит FEN каждого полухода,
сыгранный и лучший ход, обе ориентации score, потерю относительно лучшего хода,
узлы, PV и точный WDL/DTM там, где доступна база.

Для benchmark сравнивайте медианы нескольких прогонов на одной машине и одной
версии Node.js. Точные `nodes`, лучший ход и score важнее одиночного измерения
времени: NPS заметно зависит от JIT и фоновой нагрузки.

## Корпусы PDN

### Проверка

```bash
npm run pdn:validate
node tools/pdn-validate.js data/pdn/russian2012.pdn 5000
npm run pdn:validate:console
```

Аргументы `pdn-validate.js`: `PDN [LIMIT]`. Отчёт показывает `games`, `valid`,
`invalid`, `plies` и первые ошибки. Для обучения допустим только корпус с
`invalid: 0`. Партии с известными нарушениями перемещаются в
`data/pdn/quarantine/`.

### Сравнение ходов с человеком

```bash
npm run strength:human
node tools/human-agreement.js \
  4,6,8 1000 8 data/pdn/russian2012.pdn \
  reports/human-agreement.json
```

`human-agreement` берёт воспроизводимую выборку по одной позиции из партии. Для
исчерпывающего прохода всех полуходов корпуса без дебютной книги используется:

```bash
npm run strength:corpus
```

Команда сравнивает PSQT и принятую стратегическую оценку на depth 1,
пропускает сам поиск при единственном обязательном ходе и сохраняет checkpoint
в `reports/corpus-agreement.json`. Повторный запуск с `--resume` продолжает с
`nextGame`. Главная метрика — `choice.agreement`; `all.agreement` завышена
обязательными ходами. Дополнительно выводятся quiet/capture и
opening/middlegame/endgame. Несколько `--eval` проверяются в одном PDN-проходе.

Полный depth-1 проход завершён на 109 617 партиях и 5 185 789 полуходах без
ошибок. Из 4 084 595 позиций с выбором PSQT совпала с сыгранным ходом в
`30.494%`, стратегическая оценка — в `30.656%` (+6 625 совпадений). Прирост по
взятиям составляет `+0.337` п.п., по миттельшпилю `+0.594` п.п., по окончаниям
`+1.853` п.п. Тихая игра улучшилась лишь на `+0.046` п.п., а дебют без книги
ухудшился на `-0.987` п.п.; это зафиксированные направления следующего цикла,
а не повод подгонять один общий вес по всему корпусу.

Аргументы: `DEPTHS SAMPLES MIN_PLY PDN OUTPUT [EVAL_FILE]
[SEARCH_PROFILES_FILE] [PROFILE_NAME]`.

Основная метрика — agreement в `buckets.choice`: доля позиций с несколькими
легальными ходами, где движок выбрал ход человека. `forced` почти всегда будет
высоким и не характеризует силу. Отдельно смотрите `capture`, `quiet`, стадии
партии, Wilson confidence interval и список `disagreements`. Совпадение с
человеком полезно для диагностики, но не заменяет матчи: человек тоже может
ошибаться, а несколько ходов могут иметь одинаковую силу.

## Дебютная книга

### Создание кандидата

```bash
npm run book:build
npm run book:build:extended
node tools/build-book.js \
  data/pdn/russian2012.pdn books/book-candidate.json 20 3 train
```

Аргументы: `PDN OUTPUT MAX_PLY MIN_GAMES SPLIT`.

- `MAX_PLY=20` — до какого полухода собирать дебюты;
- `MIN_GAMES=3` — минимальная статистика позиции/хода;
- `train` исключает validation fold и обязателен для честного strength gate.

Книга хранит статистику W/D/L ходов по Zobrist-ключам. Больший `MAX_PLY`
увеличивает покрытие, но добавляет позиции с худшей статистикой. Больший
`MIN_GAMES` уменьшает книгу и обычно повышает надёжность.

Расширенная команда сохраняет порог 3 партии до 20-го полухода и требует 8
партий для слоя до 32-го полухода. Этот вариант принят против прежней книги на
независимом split: `383–667–312`, LLR `2.995` после 1362 партий.

### Проверка книги

```bash
npm run strength:sprt:book
```

Эквивалентный полный вызов:

```bash
node tools/sprt-match.js book books/book-candidate.json 6 400 \
  data/pdn/russian2012.pdn reports/sprt-book-independent.json \
  -5 20 validation resume
```

Аргументы: `KIND CANDIDATE DEPTH MAX_GAMES PDN OUTPUT ELO0 ELO1 SPLIT
[resume]`. Матчи идут парами со сменой цвета. `resume` продолжает совместимую
незавершённую кампанию.

Книгу можно принять только если:

- `sprt.status` равен `accepted-h1`;
- использован независимый `validation` split;
- не снизилась скорость после выхода из книги;
- нет тактической/протокольной регрессии;
- `npm run release:gates` действительно открыл `book.enabled`.

`continue` означает лишь недостаток данных. `accepted-h0` означает, что
кандидат отклонён. Простое положительное соотношение побед без SPRT недостаточно.

## Обучение NNUE

Есть два разных режима.

### WDL bootstrap

```bash
npm run nnue:train
npm run nnue:validate
```

Он учится непосредственно по результатам человеческих партий. Это быстрый
bootstrap и тест pipeline, но результат партии является слабой меткой для
конкретной позиции. Такой кандидат нельзя включать без tactical, speed и
матчевого gate.

### Рекомендуемый deep-search pipeline и self-play-эксперименты

#### 1. Проверить источник

```bash
npm run pdn:validate
npm run nnue:audit
```

#### 2. Сделать небольшой smoke

```bash
npm run nnue:dataset:smoke
```

Smoke проверяет генерацию PDN/self-play targets и split, но не создаёт сильную
сеть и не является quality evidence.

#### 3. Создать полный dataset

```bash
npm run nnue:dataset
```

Полный вызов:

```bash
node tools/build-nnue-dataset.js \
  data/pdn/russian2012.pdn data/nnue/dataset-v2 \
  40000 300 9 3
```

Аргументы: `PDN PREFIX PDN_TARGETS SELFPLAY_GAMES DEPTH OVERSAMPLE`.

Создаются:

- `dataset-v2.pdn-train.jsonl` — targets из train-fold PDN;
- `dataset-v2.selfplay.jsonl` — self-play targets;
- `dataset-v2.train.jsonl` — объединённый train;
- `dataset-v2.validation.jsonl` — независимый validation fold;
- `dataset-v2.meta.json` — параметры, размеры, histogram и `rulesRevision`.

Каждая target-строка содержит позицию, search score, нормализованный target,
WDL-компонент, depth, nodes и лучший ход. Reservoir балансирует четыре диапазона
по `abs(searchTarget)`, чтобы набор не состоял почти целиком из равных позиций.

Отдельные генераторы:

```bash
npm run targets:pdn
npm run targets:selfplay
```

Формат `generate-targets.js`: `pdn OUTPUT POSITIONS DEPTH PDN SPLIT` либо
`selfplay OUTPUT GAMES DEPTH`.

#### 4. Удалить пересечения

`build-nnue-dataset.js` делает это автоматически. Для повторной ручной проверки:

```bash
npm run nnue:dedupe-validation
```

Exact-FEN из train удаляются из validation. Иначе validation MSE будет
оптимистичной из-за утечки данных.

#### 5. Обучить несколько архитектур

```bash
npm run nnue:sweep
```

Sweep обучает absolute и side-relative-factorized сети с hidden 32/64/96,
сравнивает их на одном validation-наборе и записывает winner в
`models/nnue/nnue-sweep-v2.json`. Основная команда учится на PDN deep-search
части: текущий self-play distribution ухудшил независимый human-PDN holdout.
Для исследовательского смешанного прогона есть `npm run nnue:sweep:mixed`.
Sweep не назначает winner и завершается с ошибкой, если ни один кандидат не
лучше одновременно zero и classical baselines.

Один кандидат вручную:

```bash
node tools/train-nnue-targets.js \
  data/nnue/dataset-v2.pdn-train.jsonl models/nnue/candidate-v2.json \
  8 32 0.001 side-relative-factorized-v2 64
```

Аргументы: `TRAIN OUTPUT EPOCHS HIDDEN LEARNING_RATE FEATURE_SET BATCH_SIZE`.
Trainer использует streaming shuffle и mini-batch AdamW.

#### 6. Квантовать winner

```bash
npm run nnue:quantize
```

Создаётся `models/nnue/candidate-v2.q.json`: веса `Int16`, bias и accumulator
`Int32`. В отчёте quantizer `saturation` должен быть `0`; ненулевое значение
означает потерю весов при выбранном scale.

#### 7. Проверить качество и скорость

```bash
npm run nnue:validate-targets
npm run tactical:nnue
npm run eval:bench
```

Как читать NNUE validation:

- `mse`, `mae` — меньше лучше;
- `correlation` — ближе к `1` лучше, около `0` означает слабую связь;
- `improvementVsZero > 0` — лучше постоянного нулевого predictor;
- `improvementVsClassical > 0` — лучше классической оценки на тех же targets;
- float и quantized результаты должны быть практически одинаковыми;
- tactical должен быть `100%`;
- incremental NNUE должна давать тот же score, что full refresh;
- `eval:bench` должен показать приемлемую скорость; release gate требует не
  менее `0.95x` baseline NPS в матчевом отчёте.

Хороший MSE ещё не доказывает усиление игры. Последняя обязательная проверка:

```bash
npm run strength:sprt:nnue
```

NNUE принимается только при `accepted-h1`, положительном holdout, tactical 100%,
достаточной скорости, совпадающем `rulesRevision` и SHA-256 модели из SPRT.
После этого запустите
`npm run release:gates` и убедитесь, что `eval.enabled` стал `true`.

Последний полный кандидат rules revision 2 прошёл target validation (MSE
`0.066286`, +`27.49%` к classical) и tactical `11/11`, но отклонён SPRT:
`86–109–121`, 316 партий, `accepted-h0`; его search NPS — `161 766` против
`1 159 354`. Следовательно, этот файл является исследовательским кандидатом,
а не разрешённым релизным EvalFile.

## Настройка классической оценки

Параметры боевой оценки находятся в `config/eval-params.json`. Никогда не
перезаписывайте их первым экспериментом.

```bash
npm run texel:tune
npm run texel:validate
npm run strength:eval
```

- `texel:tune` создаёт отдельный `models/eval-params.tuned.json`;
- `texel:validate` сравнивает ошибку на отложенной части PDN;
- `strength:eval` играет парный матч candidate против текущей оценки.

Texel improvement должен быть положительным, tactical — 100%, а confidence
interval матча не должен показывать вероятную деградацию. Для окончательного
решения предпочтителен отдельный SPRT harness.

### Симметричная PSQT по deep-search targets

```bash
npm run psqt:train
npm run psqt:validate
node tools/tactical.js test/tactical.json models/eval-psqt-v1.json
npm run strength:sprt:psqt
```

`train-psqt.js` обучает 16 зеркально-симметричных классов клеток отдельно для
шашек и дамок на train-части deep-search/self-play targets. Runtime остаётся
целочисленным, а `SearchPosition` обновляет таблицу инкрементально.
`validate-psqt.js` сравнивает MSE/MAE с боевой оценкой на очищенном validation
split. Модель публикуется как `EvalFile` лишь после positive holdout, tactical
100%, не менее 0.95× NPS и `accepted-h1` в SPRT.

Для анализа расхождений с мастерами служит `npm run
strength:professional-audit`: он берёт позиции независимого policy validation
split с несколькими наблюдениями, глубоко оценивает профессиональный и лучший
ход движка и сортирует отчёт по потере оценки.

Текущий воспроизводимый depth-10 результат на одинаковых 156 позициях:
baseline совпал в `42.31%`, принятая PSQT — в `49.36%`. Средняя потеря
профессионального хода составила соответственно `5.12` и `5.09`; лишь одна
позиция в каждом прогоне превысила порог 50.

### Стратегическая оценка

```bash
npm run strategic:train
npm run strategic:validate
node tools/tactical.js test/tactical.json models/eval-strategic-domain-v1.json \
  reports/eval-strategic-domain-v1.tactical.json
npm run strength:sprt:strategic
npm run strength:corpus
```

`evaluate-strategic.js` добавляет к инкрементальной PSQT динамические признаки:
контроль центра, связность и изоляцию, мобильность, проходные и близость к
превращению, блокировку, баланс флангов, крупнейшую связанную группу и тыл.
Неконтролируемая регрессия по коррелированным признакам ухудшила реальную игру,
поэтому боевой `eval-strategic-domain-v1.json` использует ограниченные по смыслу
знаки весов. Он улучшил независимое совпадение выбранных ходов на двух depth-6
выборках и принят depth-8 SPRT против PSQT: `221–268–165`, score `54.28%`,
LLR `3.014`, `accepted-h1`. На policy validation прирост top-1 составляет
`0.246` процентного пункта; deep-target MSE улучшен на `0.10%`, MAE хуже на
`0.51%`. Фактический матч имеет приоритет над этой малой разнонаправленной
ошибкой регрессии.

Стратегический evaluator делает полный расчёт динамических признаков в листьях
и потому медленнее PSQT. Для него gate отдельно требует не менее 250 тысяч NPS
и 0.35× baseline; для PSQT/NNUE остаётся прежний порог 0.95×. Это осознанный
предел пригодности для анализа, а не общее ослабление контроля скорости.

## «Обучение» и настройка поиска

Alpha-beta/PVS поиск не обучается градиентом по размеченным позициям, но его
можно автоматически настраивать по результатам партий. В
`config/search-config.json` находятся 61 активный параметр; типы, допустимые
границы и шаги определяет `search-params.js`. SPSA одновременно оценивает
направление изменения многих параметров на training split. Полный протокол — в
`docs/SEARCH_TUNING.md`.

### Безопасный цикл эксперимента

1. Запустить `npm run search:tune:safe`; повторный запуск продолжает checkpoint.
2. При необходимости отдельно запустить `npm run search:tune:experimental`.
3. Проверить кандидата независимым `npm run search:tune:validate`.
4. Только при `accepted-h1` выполнить `npm run search:tune:promote`.
5. Повторить тесты, benchmark, effective-config report и release build.

Команды:

```bash
npm run bench:search-ab
npm run strength:profile
npm run strength:profile:time
npm run strength:root-tt
npm run strength:depth
npm run strength:human
npm run search:tune:safe
npm run search:tune:validate
npm run search:tune:promote
```

`config/search-profiles.json` сохранён для коротких ручных A/B-экспериментов,
но не является источником боевой конфигурации.

Для контроля оптимизаций без изменения силы/параметров:

```bash
npm run bench:optimizations
# Отдельно игровой поиск или инструменты, медиана 5 повторов:
node tools/bench-optimizations.js engine 5 reports/optimization-engine.json
node tools/bench-optimizations.js tools 5 reports/optimization-tools.json
```

Инструмент сравнивает текущую реализацию с зафиксированными эталонами в
`test/fixtures/*.reference.cjs`: 100 000 PDN-позиций, идентичность поисковых
сигнатур, отбор дебютов из полного PDN и обучение на небольшой реальной выборке.
Пишет сырые времена, медианы, SHA-256, счётчики и результаты в JSON; при
расхождении останавливается с ошибкой. Параметры/модели и release gates он не
меняет. Не запускайте одновременно другие вычислительные кампании.
Обычный `searchbench` использует базовый оценщик, поэтому его NPS нельзя выдавать
за скорость принятой стратегической оценки с подключёнными базами.

Ручной профиль:

```bash
node tools/search-profile-match.js selective-1 6 50 \
  data/pdn/russian2012.pdn reports/profile-selective-1.json \
  - 0 config/search-profiles.json
```

Аргументы: `PROFILE DEPTH OPENINGS PDN OUTPUT [EVAL_FILE|-] [TIME_MS]
[PROFILES_FILE]`.

Fixed-time campaign:

```bash
node tools/search-time-campaign.js \
  50,100,250 100 data/pdn/russian2012.pdn \
  reports/profile-selective-1-fixed-time 4 selective-1
```

Аргументы: `TIME_CONTROLS OPENINGS PDN OUTPUT_PREFIX HARNESS_WORKERS PROFILE`.
Это особенно важно: эвристика может выигрывать на depth 8, но проигрывать при
100 мс из-за стоимости вычислений или нестабильной глубины.

`strength:depth` играет глубины друг против друга. Формат `depth-match.js`:
`DEPTHS OPENINGS OPENING_PLY MAX_PLY PDN [OUTPUT]`. Он показывает standings,
парные результаты, Elo, confidence interval, nodes и NPS.

## Многопоточность

```bash
npm run parallel
npm run parallel:gate
npm run parallel:tactical
npm run parallel:diagnose
npm run search:parallel -- --threads 4 --mode root --time-ms 1000
npm run search:parallel -- --threads 4 --mode lazy --time-ms 1000
```

`parallel-bench.js DEPTH THREADS [OUTPUT] [RUNS=3]` — diagnostic single-thread
против persistent worker pool. `parallel-gate.js DEPTHS THREADS BATCH_SIZE
OUTPUT [RUNS=3] [MODE=root]` — приёмочный тест depth 11–13, отчёт `parallel-gate-v3.json`.
Бенчмарк сравнивает root batch 1/2/4, отдельные TT и Lazy SMP; отчёт диагностический,
сам по себе ничего не включает. `search:parallel` — одиночный анализ с активными
EvalFile и TablebaseFile, без книги; по умолчанию 4 потока, root, 1000 мс, depth cap 64.
CLI заранее подготавливает workers и отдельно показывает `setupMs`.
`parallel:tactical` проверяет root и lazy на всём tactical suite без книги и баз.
Обе стороны используют один EvalFile, каталог баз и параметры поиска, книга
отключена. Каждый повтор начинает с новой пары поисковиков и одного прогрева
каждой стороны; запуск workers не включён во время. Порядок измерений чередуется.

Gate требует на каждой глубине:

- одинаковый лучший ход;
- одинаковый score во всех повторах и реально достигнутую глубину;
- speedup не менее `1.05x`;
- текущий `rulesRevision`.

Для приёмки нужны как минимум 3 повтора. `RUNS=1` допустим для диагностики,
но такой отчёт никогда не открывает Threads gate.

Ускорение на одной глубине не разрешает `Threads`. Отрицательный speedup возможен
на коротком поиске из-за стоимости worker communication.

Подробности API, общего лимита времени, истории повторений и ограничений:
[`PARALLEL.md`](PARALLEL.md). Для другой глубины бенчмарка передавайте позиционные
аргументы напрямую: `node tools/parallel-bench.js 13 4 reports/parallel-depth13.json 3`.
Старые отчёты v2 больше не открывают Threads gate: в прежнем инструменте могла
сравниваться выдача из книги с настоящим поиском на другой оценке.

## Как читать матчи и SPRT

### Обычный парный матч

- `wins/draws/losses` считаются с точки зрения кандидата;
- `score = (wins + draws / 2) / games`;
- `score > 0.5` — кандидат набрал больше очков;
- положительный `elo` — оценка преимущества, но не гарантия;
- `confidence95` — диапазон правдоподобных результатов.

Если confidence interval пересекает `0 Elo` или `50%`, данных недостаточно для
уверенного вывода. Если весь интервал ниже нуля — кандидат нужно отклонить.

### SPRT

- `continue` — продолжить набор партий;
- `accepted-h1` — статистика поддерживает гипотезу усиления;
- `accepted-h0` — кандидат не достиг требуемого усиления;
- `llr` должен пересечь верхнюю или нижнюю границу;
- решение принимается только после завершения пары цветов.

Стандартные параметры проекта `elo0=-5`, `elo1=20`, `alpha=beta=0.05` означают:
мы допускаем небольшую нейтральную зону, ищем заметное усиление и ограничиваем
вероятность ошибочного решения примерно пятью процентами с каждой стороны.

## Базы окончаний

| Команда | Назначение |
|---|---|
| `npm run tablebase:prepare:rust` | Собрать закреплённую версию адаптивного Rust-сборщика |
| `npm run tablebase:build:smoke -- --output tablebases/smoke` | Быстрый пересчёт двух фигур в отдельном каталоге |
| `npm run tablebase:build` | Расчёт и упаковка до четырёх фигур по умолчанию |
| `npm run tablebase:verify` | Исчерпывающая WDL/DTM и SHA-256 проверка |
| `npm run tablebase:bench` | Lookup benchmark и сравнение поиска |
| `npm run tablebase:estimate` | План RAM, CPU и места до шести фигур |
| `npm run tablebase:build:large` | Возобновляемый расчёт до четырёх фигур |
| `npm run tablebase:build:5` | Продолжить существующий набор до пяти фигур |
| `npm run tablebase:build:6` | Продолжить существующий набор до шести фигур |
| `npm run tablebase:verify:large -- --resume` | Полная проверка каталога с сохранением прогресса |
| `node tools/verify-tablebase-equivalence.js DENSE COMPACT REPORT --resume` | Послотовая сверка компактного каталога с проверенным плотным |
| `npm run tablebase:fetch -- URL` | Загрузка локального/HTTP manifest и шардов |
| `npm run tablebase:gate -- MANIFEST release-gates.local.json` | Подключить проверенный локальный каталог к новым процессам движка |
| `node tools/compare-tablebases.js BASE CANDIDATE PDN REPORT` | Сравнить соседние покрытия на реальных окончаниях по WDL, DTM и времени |

Адаптивный Rust-сборщик выбирает RAM или disk. Его параметры — `--max-pieces`,
`--output`, `--binary`, `--workers`, `--memory-mb`, `--storage`,
`--import-dense`, `--checkpoint-passes`, `--verify-workers`,
`--verify-compact-exhaustive` и `--estimate`.
Команды build по умолчанию используют `tablebases/calculated`.
Подробности и оценки размеров — в
[`TABLEBASE.md`](TABLEBASE.md).

После изменения правил старую базу нельзя перепроверить как новую: её нужно
пересчитать. Только verification report с совпадающим SHA-256 открывает gate.

## Release gates и публикация

```bash
npm run release:gates
npm run release:gates:large
npm run build:release
npm run build:release:large
```

`release:gates` работает fail-closed: отсутствующий, старый или отрицательный
отчёт выключает функцию. Не редактируйте `enabled` вручную.

Основной `release-gates.json` в Git ссылается на публичный каталог 1–4 фигур.
`npm run release:gates` перезаписывает основной gate по отчётам всех подсистем.
Для локальной активации базы используйте `release-gates.local.json`.
Команда `release:gates:large` берёт каталог из `tablebases/active/`.
Чтобы выбрать другой проверенный каталог для `build:release:large`, передайте
его явно через `npm run tablebase:gate -- /path/tablebases.json release-gates.large.json`.
Обычная сборка берёт каталог из основного gate.

Низкоуровневый `tools/release-gates.js` принимает именованные параметры
`--book-report`, `--book-file`, `--eval-report`, `--eval-file`,
`--validation-report`, `--tactical-report`, `--tablebase-report`,
`--tablebase-file`, `--prefer-tablebase-report`, `--prefer-tablebase-file`,
`--parallel-report`, `--output`. Готовые npm-команды уже
передают согласованный набор путей.

Обычная и расширенная сборки каждый раз очищают и заново создают
`dist/russian-draughts-engine`. В неё попадают только runtime whitelist,
документация интеграции и разрешённые gate-артефакты.

Проверка результата:

```bash
npm run release:smoke
node dist/russian-draughts-engine/verify-release.js
npm pack ./dist/russian-draughts-engine --dry-run --json \
  --cache /tmp/russian-draughts-npm-cache
```

Две последовательные сборки без изменения входов должны иметь одинаковый
`buildId`.

`tools/build-release.js` поддерживает `--output DIR` для разовых проверок,
`--gates FILE`, `--extended` и `--no-smoke`. Сборка разрешена во вложенную
папку `dist/`, выделенную для текущей сборки или проверки. `dist/archive/`
защищён от перезаписи. Файлы `packaging/cli.js`,
`packaging/play-cli.js` и `packaging/verify-release.js` являются шаблонами
release entrypoints и вручную обычно не запускаются.

## Справочник по инструментам

| Файл | Для чего используется |
|---|---|
| `audit-code.js` | Статический аудит JS и относительных imports |
| `audit-nnue.js` | Ревизия targets/models и регрессия полного боя дамки |
| `build-book.js` | Создание статистической дебютной книги |
| `build-nnue-dataset.js` | Смешанный PDN + self-play dataset |
| `generate-targets.js` | Отдельная генерация search targets |
| `dedupe-nnue-validation.js` | Удаление exact-FEN leakage |
| `train-nnue.js` | Простой WDL bootstrap trainer |
| `train-nnue-targets.js` | Основной mini-batch AdamW trainer |
| `nnue-sweep.js` | Обучение и сравнение архитектур |
| `quantize-nnue.js` | Float → Int16/Int32 NNUE |
| `validate-nnue.js` | WDL holdout NNUE против classical |
| `validate-nnue-targets.js` | MSE/MAE/correlation на search targets |
| `eval-bench.js` | Скорость classical/full/incremental NNUE |
| `texel-tune.js` | Настройка параметров классической оценки |
| `validate-eval.js` | Holdout проверка Texel-кандидата |
| `train-psqt.js` | Обучение целочисленной симметричной PSQT на search targets |
| `validate-psqt.js` | Независимая MSE/MAE-проверка PSQT |
| `eval-match.js` | Парный матч новой оценки против baseline |
| `tactical.js` | Tactical suite для baseline/eval/NNUE/profile |
| `depth-match.js` | Сравнение силы разных глубин |
| `human-agreement.js` | Совпадение выбора движка с людьми |
| `professional-audit.js` | Глубокая оценка расхождений с консенсусом мастеров |
| `analyze-pdn-game.js` | Повторный анализ партии и поиск потерь на каждом полуходе |
| `search-ab.js` | Детерминированный micro A/B поисковой эвристики |
| `search-options-match.js` | Матч root-TT ordering против baseline |
| `search-profile-match.js` | Матч именованного профиля поиска |
| `search-time-campaign.js` | Серия fixed-time матчей |
| `sprt-match.js` | Последовательные парные тесты для оценки, книги, поиска и policy |
| `parallel-bench.js` | Быстрое сравнение single/multi-thread |
| `parallel-gate.js` | Строгий gate root work stealing |
| `build-tablebase.js` | Ретроградный расчёт базы 1–3 фигур |
| `verify-tablebase.js` | Полная проверка малой базы |
| `tablebase-bench.js` | Скорость lookup и влияние на поиск |
| `build-tablebase-set.js` | Прежний JS-сборщик плотных шардов для контрольных расчётов |
| `prepare-tablebase-rust.js`, `build-tablebases-rust.js`, `tablebase-resources.js` | Подготовка Rust, расчёт и план ресурсов |
| `tablebase-pass-worker.js` | Внутренний worker builder-а; вручную не запускать |
| `pack-tablebases.js`, `verify-tablebase-set.js`, `verify-tablebase-equivalence.js` | Упаковка, возобновляемая проверка WDL/DTM и послотовая сверка форматов |
| `fetch-tablebases.js` | Проверяемая загрузка баз из файла/HTTP |
| `gate-compact-tablebases.js` | Допуск проверенного компактного каталога |
| `tablebase-cpu-bench.js`, `tablebase-gpu-sample.js` | Старый CPU-замер JS-сборщика и эксперимент одного прохода на GPU |
| `release-gates.js` | Формирование fail-closed разрешений |
| `build-release.js`, `release-archive.js` | Чистая сборка и архив с номером версии |
| `smoke-release.js` | Проверка API, CLI, protocol, tablebase и manifest |

| Группа | Инструменты и назначение |
|---|---|
| Данные и позиции | `pdn-validate.js` проверяет легальность партий, `corpus-agreement.js` сравнивает ходы на всём корпусе. `build-policy-dataset.js` и `compile-policy.js` готовят базу человеческих ходов и её runtime-представление. |
| Подбор оценки и поиска | `deep-corpus-targets.js` размечает партии. `nnue-deep-campaign.js` ведёт обучение кандидатов, `nnue-cost.js` измеряет стоимость NNUE. `train-strategic-eval.js`, `validate-strategic-eval.js` и `scale-strategic-eval.js` работают с классической стратегической оценкой. `tune-eval-spsa.js` и `tune-search-spsa.js` ведут парный автотюнинг. |
| Параллельный поиск | `parallel-search.js` запускает анализ, `parallel-tactical.js` проверяет тактику, `parallel-diagnose.js` исследует расхождения, `parallel-match.js` ведёт матчи. `parallel-sprt-match.js` обслуживает параллельные SPRT, `parallel-archive.js` проверяет полноту завершённых архивов. |
| Статистика матчей | `pair-calibration.js`, `pair-controls.js`, `pair-power.js` измеряют критерий и калибруют его. `paired-sequential.js` считает последовательную статистику, `pair-checkpoint.js` обслуживает сохранение пар. |
| Тактика и разбор | `promotion-*.js`, `quiet-*.js`, `lmr-study.js`, `search-state-audit.js`, `tt-review.js` и `tt-openings.js` воспроизводят конкретные тактические и поисковые расхождения. `selective-*.js`, `review-losses.js`, `check-loss-review.js`, `verify-losses.js`, `loss-bench.js` и `tune-losses.js` работают с партиями и потерями. |
| Позиционная игра | `train-phase.js` и `phase-openings.js` проверяют фазы. `train-passage.js` и `passage-bench.js` исследуют проход в дамки. `blockade-*.js` и `train-blockade.js` проверяют запирание. `pattern-*.js` и `train-patterns.js` используют локальные шаблоны. `mixed-*.js`, `merge-mixed.js` и `weight-campaign.js` собирают выборки и сравнивают веса. |
| Замеры и контроль | `bench-*.js` сравнивают эквивалентность и скорость компонентов, `js-cost.js` измеряет отдельные операции поиска, `control-suite.js` готовит контрольную выборку, `control-bench.js` и `strength-review.js` проверяют зафиксированные эксперименты. |
| Публикация и интеграция | `engine-config-report.js` показывает активные файлы. `promote-search.js` и `promote-release-gates.js` проверяют допуск при продвижении. `lidraughts-setup.js`, `lidraughts-run.js` и `lidraughts-common.js` обслуживают прежний Python bridge. |

Готовые команды задаёт [package.json](../package.json). Параметры и результаты
закрытых исследований хранятся в [журнале решений](STRENGTH_DECISIONS.md)
и [журнале серверных запусков](SERVER_RUNS.md).

## Кеш признаков стратегического policy-обучения

`tools/train-strategic-eval.js` принимает дополнительный последний аргумент —
каталог кеша после learning rate. Без этого аргумента работает прежний путь.
Пример отдельного кандидата, 5 эпох:

```bash
node tools/train-strategic-eval.js data/nnue/dataset-v2.train.jsonl data/policy/professional-v1.train.jsonl models/eval-psqt-v1.json models/eval-strategic-cache-candidate.json 200 5 2 tuning/strategic-feature-cache
```

Первый запуск автоматически строит бинарный кеш, следующие используют его.
Это кеш **policy-признаков классической стратегической оценки**, не обучение
NNUE и не кеш глубокого поиска. Deep-fit выполняется как раньше. Кандидат
не включается в движок или релиз автоматически; проверяйте его обычными gates.

`tools/strategic-feature-cache.js` хранит для каждой позиции порядок легальных
ходов, их признаки (Float64 LE), PSQT-оценку, target и visits. Фактически
порядок представлен последовательностью записей ходов, а не их строковыми
именами. Сами обучаемые веса не кешируются. Можно менять initial weights,
epochs, batch size, rate, temperature и l2, повторно используя те же данные.
Порядок арифметических операций optimizer сохранён.

Идентичность записи: SHA-256 JSONL, PSQT, исходников вычислений, список
признаков, версия правил и формат. Копия JSONL по другому пути совместима;
изменение содержимого или PSQT создаёт другую запись. На каждом запуске
проверяются хеш источника и всего бинарного кеша — один раз, не на каждой эпохе.
Первичная сборка повторно сверяет хеш реально прочитанного источника.
Не изменяйте входные файлы, код и кеш во время обучения.

Кеш состоит из `<sha256>.bin` и `<sha256>.json`. Файл читается блоками по 1 MiB,
а не целиком. Диск: примерно `24 + 120 × число_ходов` байт на сохранённую
позицию при текущих 13 признаках; позиции с 0/1 ходом не сохраняются, как и
в прежнем policy-fit. Планируйте свободное место: миллион позиций по 8 ходов —
около 984 MB без сжатия. Кеш не входит в релиз.

Один writer на запись защищён `.lock`; временные файлы публикуются через rename.
Повреждённый или частично опубликованный кеш отклоняется, а не перезаписывается.
После аварийного завершения могут остаться `.lock`/`.tmp`: используйте новый
каталог либо разбирайте только конкретную прерванную запись при остановленных
процессах. Автоматической очистки чужих/старых файлов и гарантии fsync нет.

Контрольный бенчмарк (создаёт тестовые данные и кеш во временном каталоге):

```bash
node tools/bench-feature-cache.js 5 reports/feature-cache-new-run.json
```

Проверяет точное совпадение всех весов, cross-entropy и счётчиков; существующий
отчёт не перезаписывает. На 1500 позициях × 5 эпох повторный прогон дал 2.35x
с построением кеша и 5.36x с готовым кешем по медианам. Это не прогноз для
полного корпуса: размер данных, диск, число эпох и затраты deep-fit влияют на
общее время. На одной эпохе построение кеша может не окупиться.

## Минимальные критерии принятия

| Изменение | Что обязательно должно пройти |
|---|---|
| Генератор/Position | tests, tactical, exact perft, полный PDN replay, tablebase rebuild |
| NNUE | rules revision, holdout лучше baselines, quantization без потерь, tactical 100%, speed ≥0.95x, SPRT H1 |
| Книга | train-only build, независимый validation SPRT H1 |
| Оценка | Texel holdout, tactical 100%, speed, парный матч/SPRT |
| Поиск | одинаковые корректные сигнатуры, tactical, fixed-depth и fixed-time матчи |
| Потоки | одинаковый ход/score и ≥1.05x на каждой обязательной глубине |
| Tablebase | полный rebuild, Bellman/WDL/DTM verification и SHA-256 |

Если хотя бы один обязательный пункт не пройден, артефакт остаётся кандидатом
или помещается в `rejected/`; боевой runtime и релиз не меняются.
