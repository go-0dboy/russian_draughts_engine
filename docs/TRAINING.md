# NNUE, матчи и release gates

## Воспроизводимый NNUE pipeline

Все разбиения и случайные дебютные ходы используют фиксированные seed. PDN
делится по номеру целой партии: fold 0 из 10 используется только для validation,
остальные folds — только для train. Это предотвращает попадание продолжений
одной партии в обе выборки. После смешивания выполняется дополнительный exact-FEN
dedupe: одинаковая позиция из другой партии также удаляется из validation.

```bash
npm run nnue:dataset
npm run nnue:sweep
npm run nnue:quantize
npm run nnue:validate-targets
npm run tactical:nnue
npm run eval:bench
```

Артефакты:

- `data/nnue/dataset-v2.meta.json` — размер, depth, seed и версия правил;
- `data/nnue/dataset-v2.train.jsonl` — смешанные PDN/self-play search targets;
- `data/nnue/dataset-v2.validation.jsonl` — независимый PDN fold;
- `models/nnue/nnue-sweep-v2.json` — конфигурации и holdout-метрики всех кандидатов;
- `models/nnue/candidate-v2.q.json` — автоматически квантованный winner;
- `reports/nnue-candidate-v2.q.validation.json` и `.tactical.json` — gate evidence.

Targets и модели содержат `rulesRevision`. Артефакты без текущей версии правил
не допускаются к обучению, validation или release gate. Данные, рассчитанные до
исправления полного боя дамки, сохранены только для аудита в
`data/nnue/legacy-rules-v1` и не должны использоваться повторно.

Dataset v2 по умолчанию строится на depth 9: 40 000 PDN targets и до 20 000
self-play targets. Перед отбором анализируется до трёхкратного числа PDN-позиций,
после чего детерминированный reservoir выравнивает диапазоны
`|searchTarget| = 0–0.2 / 0.2–0.5 / 0.5–0.8 / 0.8–1.0`.

Одна JSONL-строка содержит FEN, итоговый `target` с точки зрения белых, отдельные
`searchTarget`, `wdl`, `wdlWeight`, centipawn score, глубину, узлы, лучший packed
move и источник. PDN использует 30% WDL партии. Self-play сначала накапливает
позиции партии, определяет реальный terminal WDL (`no-legal-moves`, repetition
или reversible limit), затем смешивает его с search target с весом 40%. Партия,
дошедшая только до `maxPly`, не получает выдуманной WDL-метки.

Trainer использует streaming shuffle и mini-batch AdamW. Sweep сравнивает
absolute-v1 и `side-relative-factorized-v2` признаки при hidden 32/64/96.
Side-relative сеть учится оценке стороны хода и содержит два accumulator
перспектив: смена хода выбирает другой accumulator, а изменения фигур sparse
обновляют оба без полного refresh.

## Квантованный runtime

Форматы `js-russian-draughts-nnue-q1/q2` хранят input/output weights в `Int16`,
bias и accumulator — в `Int32`; `q2` соответствует side-relative сети. Scale
записываются в модели. Quantizer сообщает число saturated weights; ненулевое
значение требует пересмотра scale. `NnuePosition` записывает sparse feature
deltas и при undo применяет обратные дельты к одному либо двум accumulator.
Корректность проверяется сравнением incremental/full refresh и float/quantized.
Runtime также отклоняет модель без совпадающего `rulesRevision`, даже при ручном
указании `EvalFile`.

## SPRT

```bash
npm run strength:sprt:nnue
npm run strength:sprt:book
```

Каждый дебют играется дважды со сменой цветов. По умолчанию проверяются гипотезы
`H0 = -5 Elo` и `H1 = +20 Elo`, ошибки первого/второго рода — 5%. Draw даёт 0.5,
а решение проверяется после полной пары. `continue` означает, что нужны новые
партии; это не успешный gate.

Book-кандидат строится только по train-fold (`gameIndex % 10 !== 0`), а SPRT
берёт дебюты только из validation-fold. Hash-priority выборка детерминирована и
prefix-stable: увеличение лимита сохраняет сыгранные пары. Аргумент `resume`
восстанавливает LLR/WDL/speed из JSON и проверяет совместимость кампании.
Прежний отчёт перенесён в `reports/legacy-rules-v1`. Книга rules revision 2
заново принята после 168 партий (`76–62–30`, score 63.69%, LLR 3.049,
`accepted-h1`). SPRT-отчёт и release gate связаны с точным SHA-256 книги.

`npm run strength:profile:time` проводит по 200 партий на 50/100/250 мс.
Дебютные пары распределяются между четырьмя match workers; сами движки внутри
каждой партии остаются однопоточными. Отчёт каждого контроля сохраняется
отдельно, и повторный запуск пропускает уже завершённый контроль.

## Потоки и публикация протокола

```bash
npm run parallel:gate
npm run release:gates
npm start
```

`release:gates` заново вычисляет файл разрешений и при отсутствующем, устаревшем
или отрицательном evidence закрывает опцию. Условия:

- `BookFile`: book SPRT завершён `accepted-h1`, имя кандидата совпадает;
- `EvalFile`: independent holdout, tactical 100%, eval SPRT `accepted-h1` и
  точная привязка отчётов к SHA-256 файла. Для PSQT/NNUE требуется не менее
  0.95× baseline NPS. Стратегическая классическая модель дополнительно должна
  улучшать professional-policy agreement и deep-target MSE, не ухудшать MAE
  более чем на 1%, а также сохранять >=0.35× baseline и >=250 тысяч NPS;
- `TablebaseFile`: WDL/DTM проверены для каждой позиции и каждого перехода,
  SHA-256 verification report совпадает с бинарным файлом либо manifest и
  каждым входящим в него shard-файлом;
- `Threads`: `root-work-stealing` должен на каждой глубине 11, 12 и 13 сохранить
  лучший ход и оценку и показать ускорение не меньше 1.05× минимум на трёх
  повторах. [Проверка потоков](PARALLEL.md#проверка-и-допуск)

Не редактируйте `enabled` вручную: отчёт gate нужен и для воспроизводимости, и
для защиты от случайного включения медленного либо слабого эксперимента.
