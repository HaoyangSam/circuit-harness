# Agent 评测基线

> 这里的数字只能来自真实模型的 `--generate` 实测；不要用 mock 或回归集召回率冒充泛化能力。

## 两套用例

- **回归集**：`examples/eval/cases.json`（16 条）。期望值来自 `examples/` 里已经跑通的设计，作用是防止提示词/检索/规则回退；`npm test` 会跑检索召回门禁（平均 ≥ 90%，单条 ≥ 50%）。
- **独立 holdout**：`examples/eval/holdout.json`（10 条）。独立改写措辞、隐藏必需小件、相近型号/阻值陷阱、图片输入（`examples/eval/holdout-led.png`）和多页要求；带 `forbid` 的用例专门捉「schema 合法但选错料」（例如 3.3V 传感器要小封装 LDO，却选了 SOT-223 的 AMS1117）。

不跑模型时 `npm run test:agent` 会输出两套检索召回，并把漏召回样本写到 `out/eval/misses.json`（用例、需求原文、漏掉的 part id、实际候选头部、tags），用来反过来改检索规则，而不是只盯平均召回率。

## 真实模型跑法

```bash
npm run eval:agent -- --generate
# 只跑 holdout：
npm run eval:agent -- --generate --suite=holdout
# 只跑部分用例 / 指定明细输出：
npm run eval:agent -- --generate --only=h-ldo-lowpower,h-usbc-sink --out=out/eval/my-run.json
```

- 需要配置真实模型（`data/models.json` 或 `CIRCUIT_API_KEY` 等）；没配会记为 SKIP（`STRICT=1` 算失败），不会假装测过。
- 默认 `--suite=all`；生成明细写到 `out/eval/last-run.json`（可用 `--out=` 改路径），包含逐条结果与 `semanticMisses`。
- 指标口径：
  - **合法率**：`generateConverged` 返回 `ok` 的比例（schema/ERC/自修复全过）。
  - **语义正确率**：`ok` 且所有 `expect`/`anyOf` 要求满足、没有命中 `forbid`、满足 `minSheets` 的用例比例。
  - **需求项通过**：`expect` 每组 + `forbid` 每条 + 页数要求（若有）按权重计算的平均通过率。
  - **错料次数**：`forbid` 里被实际用进设计的器件总数。
  - **平均轮数 / token / 耗时**：来自 `generateConverged` 的实测统计。

## 基线表（待真实模型运行后填写）

当前仓库提交时没有可用的模型密钥，尚未跑出真实模型基线；不要填入未经实测的数字。跑完后按下面格式把数字和日期/模型/提交号填进来：

| 日期 | 模型 | 提交 | 套件 | 条数 | 合法率 | 语义正确率 | 需求项通过 | 错料次数 | 平均轮数 | 平均 token | 平均耗时 |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 待跑 | 待填 | 待填 | regression | 16 | — | — | — | — | — | — | — |
| 待跑 | 待填 | 待填 | holdout | 10 | — | — | — | — | — | — | — |

## 已知盲区（来自评审）

- 生成侧评测需要真实模型；CI 的夜间任务 `.github/workflows/nightly-eval.yml` 跑 `--generate`，没有密钥会明确失败，不静默跳过。
- 补丁（patch）目前只支持扁平设计，`canPatch` 仍拒绝 `sheets / boards / templates / reuseBlocks`；大设计的迭代策略记在 `ROADMAP.md` 的实验 backlog。
- 图片输入用例依赖模型的多模态能力；若所选模型不支持图片，该条会体现为失败/异常，这是真实信号，不应删除用例。