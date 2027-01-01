# Полное обучение движка без ограничения времени

Этот pipeline предназначен для многодневного или многонедельного расчёта. Он
не делает выборку из корпуса: при стандартных параметрах search target
рассчитывается для каждого из 5 185 789 полуходов 109 617 партий. Дебютная
книга во время разметки и проверки ходов не используется.

Это руководство для новых кампаний. Ни один NNUE-кандидат
из описанных экспериментов пока не вошёл в рабочую конфигурацию.
[Действующие модель и gates](PROJECT_STATUS.md#конфигурация)

## Что именно обучается

Профессиональная партия даёт два разных сигнала:

- глубокий поиск учителя — локальная тактика, жертвы, форсированные серии боя,
  превращения и конкретная цена хода;
- итог партии WDL — отдалённые позиционные последствия, которые ещё не видны
  на конечной глубине поиска.

В target по умолчанию входит 80% deep-search оценки и 20% WDL. Оригинальные
`searchTarget`, `wdl`, score, лучший ход учителя и фактический человеческий ход
сохраняются отдельно. Если ходы различаются, учитель полным root search на той
же глубине отдельно получает `humanScore` и `humanRegret`. Поэтому будущий
ranking/policy trainer сможет отличить равноценный профессиональный выбор,
сильную жертву и человеческую ошибку. Validation fold состоит из целых партий
(`gameIndex % 10 === 0`) и никогда не используется для обновления весов.

Статическая оценка сама по себе не «видит» последовательность нескольких
жертв. Её видит alpha-beta search учителя. Поэтому для подобных комбинаций
важна реальная depth 14–18, полный бой в quiescence, forced/promotion extensions
и отсутствие агрессивного LMR. Для этого можно выбрать профиль `full-width`.

## 1. Оценить место и выбрать кампанию

Полный набор создаёт исходные task-файлы, target parts и два объединённых
JSONL. Нужен значительный запас диска: практично иметь 10–30 ГиБ свободно в
зависимости от длины JSON и числа сохраняемых кампаний. Новая глубина, evaluator
или search profile должны получать новый `--output-dir`; инструмент специально
не позволяет смешать несовместимые результаты.

Рекомендуемый первый полный запуск:

```bash
npm run targets:deep:corpus
```

Эквивалентная команда полностью:

```bash
node tools/deep-corpus-targets.js \
  --pdn data/pdn/russian2012.pdn \
  --output-dir data/training/deep-corpus-v1 \
  --depth 14 \
  --workers 6 \
  --task-positions 5000 \
  --eval models/eval-strategic-domain-v1.json \
  --tablebase tablebases/endgames-compact/tablebases.json \
  --tablebase-cache-mb 128 \
  --profile analysis \
  --hash-mb 64 \
  --min-ply 0 \
  --max-ply 0 \
  --ply-stride 1 \
  --wdl-weight 0.2 \
  --merge
```

Для максимальной тактической точности можно создать отдельную, более дорогую
кампанию:

```bash
node tools/deep-corpus-targets.js \
  --output-dir data/training/deep-corpus-d18-full \
  --depth 18 --workers 6 --profile full-width --hash-mb 128 \
  --tablebase-cache-mb 256 --wdl-weight 0.2 --merge
```

`--max-ply 0` означает всю партию, `--ply-stride 1` — каждый полуход. Не нужно
менять их ради скорости, если целью является максимальное качество.

## 2. Возобновление и целостность

Подготовка создаёт `raw/*.jsonl` атомарными блоками. Каждый worker создаёт
`parts/*.jsonl.tmp`, и только полностью законченную часть переименовывает в
`.jsonl`. Рядом находится `.meta.json`. При повторном запуске части с
совпадающими fingerprint и SHA-256 пропускаются автоматически.

Можно отдельно выполнить быструю подготовку:

```bash
npm run targets:deep:prepare
```

Затем запускать анализ сколько угодно раз той же командой. После сбоя питания
потеряется максимум текущая незавершённая часть каждого worker. Уже готовые
части не пересчитываются.

В `campaign.json` зафиксированы:

- SHA-256 исходного PDN;
- SHA-256 evaluator учителя;
- SHA-256 manifest и всех shard-файлов tablebase;
- search profile и его SHA-256;
- depth, hash, WDL weight и ревизия правил.

`targets.json` содержит суммарные positions, nodes, время, NPS и список всех
частей. `complete: true` обязателен перед обучением.

При объединении строится консервативный Bloom-индекс всех train FEN. Любая
validation-позиция, уже встречавшаяся в train-партии, удаляется. У фильтра нет
ложных отрицаний; оценка возможных лишних удалений записана в
`dataset.json/dedupe.falsePositiveEstimate`.

## 3. Обучить несколько NNUE

После `--merge` появляются:

- `data/training/deep-corpus-v1/dataset.train.jsonl`;
- `data/training/deep-corpus-v1/dataset.train.augmented.jsonl`;
- `data/training/deep-corpus-v1/dataset.validation.jsonl`.

NNUE campaign использует `dataset.train.augmented.jsonl`. Помимо исходных
позиций он содержит состояние после каждого отличавшегося профессионального
хода с отдельно рассчитанным `humanTarget`. Ошибочный человеческий ход получает
свою худшую оценку, а не объявляется хорошим; сильная жертва получает высокий
target, если глубокий поиск и/или итог партии её подтверждают. Обычный train
сохранён для ablation-сравнения без этого сигнала.

Запуск:

```bash
npm run nnue:campaign:deep
```

Кампания обучает три независимых side-relative сети:

| Имя | Архитектура | Эпохи | Batch |
|---|---:|---:|---:|
| `sr64` | 132→64→1 | 16 | 256 |
| `sr96` | 132→96→1 | 20 | 384 |
| `sr128` | 132→128→1 | 24 | 512 |

Каждая эпоха сохраняется отдельным файлом
`NAME.epoch-NNN.json`. Поэтому завершённая эпоха никогда не теряется и не
применяется дважды. После каждой эпохи считается validation MSE/MAE/correlation.
Повторный запуск продолжает с первой отсутствующей эпохи.

Один кандидат можно считать отдельно:

```bash
node tools/nnue-deep-campaign.js --only sr128
```

После последней эпохи создаются float и `Int16/Int32` модели, validation report
и tactical report. `campaign-report.json` назначает предварительного winner
только если одновременно выполнены:

- improvement против zero и текущего strategic EvalFile положителен;
- quantization saturation равен нулю;
- tactical suite пройдена полностью.

Это ещё не разрешение включить сеть в движок.

## 4. Проверить winner настоящими партиями

Посмотрите поле `winner`:

```bash
node -e "console.log(require('./models/nnue/deep-corpus-v1/campaign-report.json').winner)"
```

Для примера, если winner — `sr96.q.json`:

```bash
node tools/sprt-match.js eval \
  models/nnue/deep-corpus-v1/sr96.q.json \
  10 2000 data/pdn/russian2012.pdn \
  reports/sprt-nnue-deep-sr96.json \
  -5 20 validation resume models/eval-strategic-domain-v1.json
```

`accepted-h1` — кандидат доказан сильнее. `continue` — просто продолжите той же
командой с большим числом партий, например замените 2000 на 5000. `accepted-h0`
— кандидат отклонён независимо от красивого MSE.

Параллельно измерьте совпадение с профессиональными ходами:

```bash
node tools/corpus-agreement.js \
  --pdn data/pdn/russian2012.pdn \
  --eval models/eval-strategic-domain-v1.json,models/nnue/deep-corpus-v1/sr96.q.json \
  --depth 6 --output reports/corpus-agreement-d6-sr96.json --resume
```

Depth 6 на всём корпусе намеренно может работать много дней. Главная метрика —
`choice.agreement`, затем quiet/capture и разрез по стадиям. Совпадение с людьми
не заменяет SPRT: сильный неединственный ход может отличаться от сыгранного.

## 5. Настраивать поиск отдельно от оценки

Готовый консервативный кандидат полного поиска:
`models/search/full-width-v1.json`. Он включает threat quiescence, до трёх
extensions и отключает LMR. Проверка использует один strategic EvalFile у обеих
сторон:

```bash
npm run strength:sprt:search:full
```

Для реальной игры важнее одинаковое время, а не одинаковая глубина. Полная
кампания с лимитом 250 мс/ход и depth 64 как верхним предохранителем:

```bash
npm run strength:sprt:search:time
```

Именно fixed-time результат следует использовать для выбора профиля бота.
Более медленный профиль не получает искусственного преимущества одинаковой
глубины.

Для своего кандидата скопируйте JSON под новым именем, меняйте только параметры
поиска и запускайте:

```bash
node tools/sprt-match.js search \
  models/search/my-search-v1.json \
  10 2000 data/pdn/russian2012.pdn \
  reports/sprt-search-my-v1.json \
  -5 20 validation resume \
  config/search-config.json \
  models/eval-strategic-domain-v1.json
```

Так можно независимо проверять `threatQuiescence`, `maxExtensions`, LMR depth и
move index. Не меняйте несколько смысловых групп в одном кандидате: иначе после
победы будет неизвестно, что именно помогло. Победивший профиль становится новым
baseline, после чего следующий кандидат сравнивается уже с ним.

## 6. Когда публиковать

Ни глубокая разметка, ни хороший human agreement автоматически не изменяют
боевой движок. Для публикации нужны matching SHA-256, independent validation,
tactical 100%, приемлемая скорость и `accepted-h1`. Только затем обновляются
аргументы `release:gates`, выполняются `npm run release:gates` и
`npm run build:release`.

Это защищает от главной ошибки машинного обучения игровых движков: сеть может
очень хорошо копировать учителя или профессиональные ходы и при этом играть
хуже из-за систематического смещения оценки внутри alpha-beta.

## 7. Уже рассчитанный classical-кандидат

Для нового допуска отчёт validation и tactical должен содержать SHA-256 модели.
Проверки, сохранённые до появления этих полей, нужно воспроизвести исходными
валидаторами. Исходный матчевый отчёт должен отдельно совпадать по SHA-256.

`models/eval-strategic-deep-v1.json` уже имеет обученные некруглые веса и на
независимом validation улучшает MSE на 7.59%, MAE на 4.04% и policy agreement
на 6.69 процентного пункта относительно PSQT. Это ещё не игровая победа.

Полная проверка против текущего боевого `eval-strategic-domain-v1`:

```bash
npm run strategic:validate:deep
npm run tactical:strategic:deep
npm run strength:sprt:strategic:deep:time
npm run release:gates:strategic:deep
```

Матч использует уникальные стартовые позиции и одинаковый контроль 250 мс.
Запускайте его после завершения других матчей на время на этой машине.
Если итоговый gate показывает `eval.enabled: true`, модель можно
активировать и собрать релиз:

```bash
npm run release:promote:strategic:deep
npm run engine:config
npm run build:release
```

Если статус `continue`, повторите SPRT с большим `maxGames`; resume не повторяет
готовые партии. Если `accepted-h0`, promotion откажется менять боевой gate.
