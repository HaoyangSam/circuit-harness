# CI 与固定版本工具链

## 一条硬门槛

GitHub Actions 工作流 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 在
`pull_request`、`push main` 和手动触发时跑 **`npm run test:full`**：

1. `test:toolchain`：核对 Node / KiCad / Freerouting 与 [`tools/toolchain.json`](../tools/toolchain.json) 完全一致；
2. `npm test`（`STRICT=1`）：快速层全量回归，**任何 SKIP 都算失败**；
3. `test:golden-pcb`：在固定版本上真跑黄金路径（布局 → Freerouting → 收尾 → Gerber/DRC →
   制造包 → `.epro2`/DFM/几何），钉住 `docs/GOLDEN_PATH.md` 的 70.484×30.302mm、DRC 0/0/0。

**合并前请把 `test:full (pinned toolchain)` 设为分支保护的 Required status check**（GitHub 仓库
Settings → Branches → Branch protection rule → Require status checks）。仓库文件本身没法替
维护者勾选这一项；没勾之前它只是「跑了」，不是「拦住了」。发版前在本地也跑 `npm run test:full`。

## 固定版本在哪

| 组件 | 版本 | 来源 |
| --- | --- | --- |
| Node | 22.23.2 | `.nvmrc`（CI 通过 `actions/setup-node` 读取） |
| KiCad | 10.0.8 | `ppa:kicad/kicad-10.0-releases`，apt 精确匹配 `10.0.8*` |
| Freerouting | 2.6.0 | GitHub Release `freerouting-2.6.0.jar`，校验 SHA-256 |
| Java | ≥ 25 | CI 用 Temurin 25（Freerouting 2.6.0 的构建基线） |

版本清单唯一真相源是 `tools/toolchain.json`；改版本时同步改 `.nvmrc`、工作流 env、
`GOLDEN_PATH.md` 并重跑 `npm run test:full` 重写文档里的实测数字。

## 制造包与 run manifest 里的版本

- `manufacturing.json` 的 `toolchain` 字段：`{ node, kicad, freerouting, java }`；
- `out/<dir>/run-manifest.json`（每次 `buildPcb`/`circuit pcb` 写出）：额外带输入/输出文件的
  SHA-256 与字节数、`ok/routed/layoutOk/finishOk`，失败运行也会写。

这样拿到一份 `fab.zip` 或旧产物时，能先判断它是哪套工具链跑出来的，再决定结论能不能信。

## 夜间生成侧评测

`eval:agent --generate` 要真调模型，放到 [`.github/workflows/nightly-eval.yml`](../.github/workflows/nightly-eval.yml)
（每天 02:00 Asia/Shanghai，可手动 `workflow_dispatch`）。仓库需要配置：

- Secrets：`CIRCUIT_API_KEY`（必填；缺失时夜间任务明确失败，不静默 SKIP）
- Variables（可选）：`CIRCUIT_PROVIDER`（默认 `openai`）、`CIRCUIT_API_BASE`、`CIRCUIT_MODEL`

夜间任务实际执行 `npm run eval:agent -- --generate --suite=all --out=out/eval/nightly.json`，
跑回归集（16 条）+ 独立 holdout（10 条），记录合法率、语义正确率、需求项通过率、错料次数、轮数、token、耗时，
并把 `out/eval/nightly.json` 与漏召回样本 `out/eval/misses.json` 作为 artifact 上传；基线表见
[`docs/EVAL_BASELINE.md`](EVAL_BASELINE.md)。

本地跑同一条命令：`npx tsx scripts/agent-eval.ts --generate --suite=all --out=out/eval/last-run.json`
（需要配置 `CIRCUIT_API_KEY` 等模型环境变量）。