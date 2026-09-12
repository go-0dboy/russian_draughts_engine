# Что действительно влияет на силу движка

## Активная цепочка

Боевой `Engine` читает `release-gates.json`. Сейчас он включает:

1. `config/search-config.json` — 61 алгоритмический переключатель, порог и вес
   alpha-beta/PVS; границы определены в `search-params.js`;
2. `models/eval-strategic-domain-v1.json` через gate — 32 PSQT-значения,
   tempo, масштаб равнодамочных окончаний и 13 стратегических весов;
3. `books/book-extended-candidate.json` — только дебютное упорядочивание/выбор;
4. `tablebases/endgames-large/tablebases.json` — точные позиции до 4 фигур.

Точный снимок с путями и SHA-256 всегда показывает команда:

```bash
npm run engine:config
```

`config/eval-params.json` и `config/eval-v2-params.json` — fallback для API
совместимости. При включённом strategic EvalFile они не определяют оценку
боевой партии. `config/search-profiles.json` — лаборатория кандидатов и в релиз
не копируется.

## Честная текущая оценка

- strategic-domain победил PSQT в независимом depth-8 SPRT: 221–268–165,
  54.28%, примерно +30 Elo внутри этого тестового пула;
- book-extended победил прежнюю книгу: 383–667–312, 52.61%;
- на полном корпусе при depth 1 и без книги совпадение на позициях с выбором
  равно 30.66%; это диагностическая метрика, не рейтинг;
- на 1000 независимых позициях depth 6 совпадение strategic-domain с ходом
  человека равно 47.20% среди нефорсированных позиций;
- профессиональный audit содержит всего 156 отфильтрованных позиций и 49.36%
  точных совпадений, поэтому его нельзя превращать в спортивный разряд;
- матчей против калиброванного внешнего движка или рейтингового пула пока нет.

Следовательно, утверждать уровень мастера спорта сейчас нельзя. LiDraughts bot
даст внешний рейтинг, но для сравнения версий нужны также парные матчи с
одинаковыми дебютами и контролем времени.

## Непрерывный порядок усиления

### 1. Проверить уже обученную classical-модель

```bash
npm run tactical:strategic:deep
npm run strength:sprt:strategic:deep
npm run release:gates:strategic:deep
```

Она лучше PSQT по offline loss, но на отдельной human-depth6 выборке уступила
текущему domain prior. Поэтому только `accepted-h1` в прямом SPRT против
`eval-strategic-domain-v1` разрешает promotion:

```bash
npm run release:promote:strategic:deep
npm run engine:config
npm run build:release
```

### 2. Проверить поиск при реальном времени

```bash
npm run strength:sprt:search:time
```

Кандидат и baseline получают один evaluator и ровно 250 мс на ход. Одинаковая
depth для профилей разной стоимости используется только как дополнительная
диагностика.

### 3. Построить полный teacher dataset и NNUE

```bash
npm run targets:deep:corpus
npm run nnue:campaign:deep
```

После этого имя winner берётся из
`models/nnue/deep-corpus-v1/campaign-report.json`; затем он обязан пройти
прямой SPRT против текущего EvalFile. Полные команды и правила resume приведены
в `DEEP_TRAINING.md`.

## Правило против «расчётов для вида»

Файлы в `data/`, `models/` и `reports/` сами по себе никогда не меняют игру.
Изменение боевого движка можно считать произошедшим только если одновременно:

- кандидат имеет независимый validation и tactical 100%;
- SPRT завершён `accepted-h1`;
- SHA-256 кандидата совпал во всех отчётах;
- создан новый `release-gates.json`;
- `npm run engine:config` показывает новый активный путь и SHA-256;
- новый release build имеет другой `buildId` и проходит smoke.
