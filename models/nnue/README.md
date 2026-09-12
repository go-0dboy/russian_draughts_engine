# NNUE models

Рабочие кандидаты текущей версии правил создаются непосредственно в этой папке.
`legacy-rules-v1/` содержит несовместимые deep-search модели, а `rejected/` —
модели, не прошедшие проверку качества. Release gate не публикует ни одну из них.

`candidate-v2.q.json` (rules revision 2, 132→96→1) прошёл holdout и tactical,
но получил `accepted-h0` в `reports/sprt-nnue-v2.json`; поэтому он намеренно не
включён. Единственный источник истины для публикации — `release-gates.json`.
