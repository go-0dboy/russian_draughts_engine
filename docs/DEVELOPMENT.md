# Разработка и quality gates

[Действующий план](STRENGTH_ROADMAP.md) · [Журнал решений и бюджеты](STRENGTH_DECISIONS.md)

## Статус

Актуальные версии, настройки и результаты тестов собраны в
[снимке проекта](PROJECT_STATUS.md). В рабочем коде после v0.4.3
ускорены горячие участки JS и упорядочивание корня поиска по времени,
уточнены DTM и контроль дедлайна, добавлены режим disk для расчёта баз
и контрольные точки полной проверки. В протоколе закрыт Threads,
в игровой оценке используется Strategic Domain.

Таблица ниже хранит также результаты исторических приёмок.

| Подсистема | Статус | Gate |
|---|---|---|
| Полный PDN replay | готово | 109 617/109 617 партий |
| Tactical suite | готово | baseline 11/11, включая полный бой дамки |
| Versioned evaluation | готово | Активный `models/eval-strategic-domain-v1.json`; `config/eval-params.json` служит запасной конфигурацией |
| Texel tuning | эксперимент | holdout +2.04%, tactical 9/10 — отклонён |
| PDN validation split | готово | modulo 10, fold 0 |
| Deep-search/self-play targets | пересчитаны | rules-v2: 60 000 train, 5 240 deduplicated validation |
| Balanced targets v2 | реализовано | depth 9 preset, 4 score buckets, terminal self-play WDL |
| Side-relative factorized NNUE | реализовано | 132 inputs, dual sparse accumulator, q2 Int16/Int32 |
| Mini-batch optimizer | реализовано | streaming shuffle + AdamW, batch 64–128 |
| Incremental/quantized NNUE | реализовано | holdout +27.49%, tactical 11/11; SPRT H0 и speed gate провалены |
| Persistent workers + shared TT | реализовано | depth-11 gate провален |
| Lazy SMP/root batching | реализовано | по 1000 партий на режим, оба теста `continue`; кандидат с общим поколением TT проверяется отдельно |
| Root work stealing v2 | gate провален | main-first/YBWC probe; depth 11–13 не прошли все условия |
| SPRT match harness | готово | paired colors, early H0/H1, JSON report |
| Depth strength match | готово | paired colors, Elo/CI/NPS report |
| Human move agreement | готово | 1000 heldout positions, depth 4/6/8 |
| Hybrid cached MovePicker | принято | одинаковые PV/score/nodes, 1.07x–1.15x |
| Adaptive search v3 | принято | extensions для depth-only, legacy budget при конечном timeMs |
| Selective search v2 | принят только depth-only | depth 6: 66.5%, +119 Elo/100 games |
| Search v2 fixed-time 50 ms | нейтрально | 50–95–55/200, −9 Elo, CI −44…+26 |
| Search v2 fixed-time 100 ms | нейтрально | 54–90–56/200, −3 Elo, CI −39…+32 |
| Search v2 fixed-time 250 ms | отклонено | 26–123–51/200, −44 Elo, CI −74…−14 |
| Root TT ordering | отклонено по умолчанию | 45.5%, −31 Elo/100 games |
| Integer Texel candidate | кандидат | holdout +2.10%, match +24 Elo, CI пересекает 0 |
| Symmetric PSQT | принята H1 | MSE +18.77%, MAE +2.90%, tactical 11/11; 274–299–215/788, LLR 3.022, NPS 99.4% |
| Strategic classical eval | принята H1 | 221–268–165/654, score 54.28%, LLR 3.014; center/structure/passed/blockade features |
| Professional policy dataset | готово | 4 322 047 samples; holdout top-1 76.52%; runtime policy SPRT пока `continue` |
| Professional disagreement audit | готово | depth 10: PSQT 49.36% top-1 против baseline 42.31% на тех же 156 позициях |
| Full-corpus move agreement | готово | 109 617 партий, 5 185 789 plies; choice 30.656% против PSQT 30.494% |
| Exhaustive deep-target pipeline | готово | все plies, depth 14–18, atomic shards, workers, SHA-256 resume, train/validation FEN barrier |
| Resumable NNUE campaign | готово | SR 64/96/128, checkpoint каждой эпохи, validation, Int16/Int32, tactical |
| Search SPRT | готово | отдельные candidate/baseline search JSON используют один SHA-bound EvalFile |
| Book/Eval/Tablebase/Threads в протоколе | fail-closed | Book, strategic Eval и 4-piece TB открыты; NNUE/Threads закрыты |
| Extended book SPRT | принят H1 | против прежней книги: 383–667–312/1362, LLR 2.995, SHA-256 bound |
| Чистая release-сборка | готово | whitelist, deterministic buildId, API/CLI smoke, SHA-256 manifest |
| Code audit/refactor | готово | `npm run audit:code` |
| Компактная база 1–4 | включена в публичную поставку | 14 722 180 позиций и 97 047 626 переходов |
| Базы 5+ | расширение отдельным каталогом | RAM/disk расчёт, возобновляемая проверка, страничное чтение, локальный и HTTP-каталог |

## Инварианты горячего пути

Все strength/search/NNUE-отчёты, полученные до rules revision 2, находятся в
`reports/legacy-rules-v1` и не используются как подтверждение качества.

- Никакого `BigInt`: битборд — unsigned 32-bit, ход — два `Int32` слова.
- `MoveList`, state stack, PV и TT предвыделены типизированными массивами.
- Снятые фигуры блокируют маршрут до конца цепочки (турецкий удар).
- `doMove64/undoMove` восстанавливают доску, списки, Zobrist и историю.
- Опциональные NNUE/workers не добавляют состояние в обычный `Position`.
- Tablebase decisive score используется только при DTM в пределах 30-ply rule.

## Приёмка по затронутому контуру

Неизменённые артефакты с тем же SHA-256 повторно не проверяются. EvalFile:
evaluator tests, independent holdout, tactical, speed и SPRT. Movegen/Position:
unit tests, perft и PDN replay. Tablebase: verify только при изменении формата,
данных или probe. Packaging/protocol: release tests и smoke. Полный комплекс
запускается перед крупной публикацией или при смене `rulesRevision`.

Параметры или модель принимаются только при одновременном прохождении tactical,
независимого holdout, search-speed и статистически значимого engine match.

## Архив гипотез и проверок

Предложения ниже не открывают задачи автоматически.

Актуальная последовательность и критерии допуска указаны в [плане развития](STRENGTH_ROADMAP.md).

1. Фазировать strategic weights: полный corpus показывает +0.594 п.п. в
   миттельшпиле и +1.853 п.п. в окончаниях, но -0.987 п.п. в дебюте без книги.
2. Улучшить quiet positional features: общий прирост только +0.046 п.п.; нужны
   pattern-признаки окружения, запирания, темпов и слабых флангов с ablation.
3. Улучшить NNUE runtime: текущий q2-кандидат даёт 161 766 против 1 159 354 NPS
   и отклонён SPRT (`86–109–121`, 316 партий), несмотря на хороший holdout.
4. Перегенерировать self-play targets более глубоким/сильным teacher и добавлять
   их только после отдельного domain-ablation на human-PDN validation.
5. Iterative root work stealing с общей alpha/очередью и Lazy SMP переработаны:
   общий дедлайн, история повторений, отмена, корректная завершённая глубина.
   Продолжить performance/strength приёмку; Threads остаётся закрытым.
   Устройство и команды: [PARALLEL.md](PARALLEL.md).
   Этап диагностики завершён: 240 сравнений; без LMR оценки на depth 11–12
   совпали, при LMR есть расхождения; отдельно проверен размер private TT.
   Сводка в [журнале решений](STRENGTH_DECISIONS.md#62-потоки).
   Исходный локальный отчёт хранится в `reports/parallel-diagnosis-stage1-2026-09-12.md`.
   Инструмент этапа 2 готов: [парные fixed-time матчи](PARALLEL_MATCH.md),
   сохранение каждой партии, resume/расширение лимита и парная статистика.
   На исторической выборке Lazy набрал 51,45%, Root 49,25%. В новых кампаниях
   одна пара приходится на одну уникальную FEN. Threads остаётся закрытым.
6. Расширенная двухуровневая книга до 32-го полухода принята; следующий кандидат
   должен сравниваться именно с ней на неизменном train/validation split.
7. Искать усиление timed search через более точную оценку и pruning: extensions
   v2 отклонены на 250 мс, adaptive v3 возвращает real-time-safe budget.
