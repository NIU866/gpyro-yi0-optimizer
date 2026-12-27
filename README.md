# Gpyro脚本（支持优化 SPROPS 物性、分层初始质量分数 YI0（IC/GEOM）和表面热流 BC）

一个零第三方依赖（仅需 Node.js ≥ 18）的 **Gpyro 外部遗传算法（Genetic Algorithm, GA）参数优化脚本**。

该脚本将 **`&GPYRO_IC` 表中的初始材料质量分数 `YI0`**（支持单层与自定义多层结构）直接纳入 Gpyro 遗传优化算法的基因空间，可与 **`&GPYRO_SPROPS` 固相物性** 和 **`&GPYRO_ALLBC` 表面热流边界** 在同一套遗传算法框架下联合优化，并行调用官方 `gpyro.exe` / `gpyro` 求解器并采用与 `gpyro_propest` 一致的多通道归一化适应度指标。

---

## 为什么需要这个脚本？

Gpyro 原生遗传算法程序 `gpyro_propest`（见源码 `src/propest/propest_subs.f90`）仅支持将以下 6 张表的字段设为优化变量：
`sprops`、`rxns`、`hgrxns`、`gprops`、`gyields`、`hgyields`。

如果希望把 **`IC` 表的初始材料质量分数 `YI0`**（包括多层试样各层的 `YI0`）或 **`BC` 表的时变表面热流 `QE(t)`** 也一并交给遗传算法优化，原生 `gpyro_propest` 无法直接配置。

本脚本通过**外部实数编码遗传算法（精英保留 + 锦标赛选择 + BLX-α 交叉 + 自适应变异）并行调用官方 `gpyro` 求解器**，支持在同一套配置中灵活勾选以下任意参数作为优化基因：

| 优化对象 | Gpyro Namelist | 本脚本支持能力 |
|---|---|---|
| **固相热物性** | `&GPYRO_SPROPS` | 支持多组分联动共享参数（如组分 `[1, 2, 3]` 共享 `K0Z / NKZ / C0 / EMIS / KAPPA`）、线性偏置联动（如 `EMIS(4) = EMIS(1) + 0.08`）及函数变换（如 `KAPPA = 1000 / abs_mm`、`10^x`） |
| **初始材料质量分数（单层 / 分层）** | `&GPYRO_IC` (`YI0`) + `&GPYRO_GEOM` | **`ic_genes` 模式**：直接将 `IC` 表中单层或多层各组分的初始质量分数 `YI0` 归入遗传算法基因；支持指定固定组分（如 `YI0(layer, 4) = 0`）或层间共用配比，每层自动归一化严格保证 `YI0 ≥ 0` 且 `∑ YI0 = 1` |
| **时变表面边界热流** | `&GPYRO_ALLBC` (`QE`) | 支持恒定热流（`constant_flux`）与分段线性时变热流（`piecewise_flux`），可将各时间节点热流增量与爬坡时间纳入遗传基因，并支持非负约束（`Δq ≥ 0`） |
| **反应动力学保护** | `&GPYRO_RXNS` | 内置冻结守卫（`freeze_rxns: true`），确保已有动力学参数在优化过程中逐字节保持不变 |

---

## 目录结构

```text
gpyro-yi0-optimizer/
├── src/
│   ├── cli.mjs                 # 命令行入口（--dry-run / GA 优化 / --eval-only）
│   ├── deck_builder.mjs        # Gpyro 输入卡改写（SPROPS / IC(YI0) / GEOM / ALLBC）与守恒校验
│   ├── gpyro_runner.mjs        # 跨平台 gpyro 调用、并行工作池与表头自适应 CSV 解析
│   └── ga_optimizer.mjs        # 实数编码遗传算法引擎、Gpyro 风格适应度评估与结果导出
├── examples/
│   ├── single_layer_yi0/       # 示例 1：单层多组分初始质量分数 YI0 + SPROPS 遗传优化
│   │   ├── template.data
│   │   └── config.json
│   └── multi_layer_yi0/        # 示例 2：多层分层初始质量分数 YI0 + SPROPS + BC 联合遗传优化
│       ├── template.data
│       ├── config.json
│       └── exp_case1_{TMP,CML,MLR}.csv
├── package.json
└── README.md
```

---

## 快速开始

### 环境要求
- **Node.js ≥ 18**（零外部依赖，不需要 `npm install`）
- 已编译好的 **Gpyro 可执行文件**（Windows 下为 `gpyro.exe`，Linux/macOS 下为 `gpyro`）

### 1. 先跑 `--dry-run` 检查配置与生成的 `YI0` 表（无需 `gpyro.exe`）

```bash
# 示例 1：单层 YI0 + SPROPS 遗传优化配置预览
node src/cli.mjs --config examples/single_layer_yi0/config.json --dry-run

# 示例 2：多层分层 YI0 + SPROPS + BC 联合遗传优化配置预览
node src/cli.mjs --config examples/multi_layer_yi0/config.json --dry-run
```

`--dry-run` 会在 `results/<示例名>/dry_run_decks/` 下生成完整的 `gpyro.data` 预览文件，并在终端打印每层的深度边界、各组分 `YI0` 及 `sum = 1.000000` 校验结果。

### 2. 配置自己的模板与实验数据并运行遗传优化

在 `config.json` 中修改：
- `"gpyro_exe"`：指向本机的 `gpyro.exe`（或 `gpyro`）路径；
- `"template_deck"`：指向你的基础 `gpyro.data` 模板；
- `"genes"`：定义要放入遗传算法优化的变量范围 `[min, max]`、初值 `init`、是否对数空间搜索 `use_log` 与变异概率 `pmut`；
- `"ic"`：把 `IC` 表中各层待优化的 `YI0` 物种与 `"genes"` 中的基因名绑定；
- `"cases"`：填入标定工况（`"role": "calibration"`）和验证工况（`"role": "validation"`）及其实验数据 CSV（两列格式：`t,y`）。

运行遗传算法优化：

```bash
node src/cli.mjs --config path/to/your_config.json --pop 24 --gens 20 --concurrency 8
```

优化完成后会在输出目录生成：
- `best_params.json`：全局最优基因参数
- `ga_history.json`：每一代的最优适应度、种群平均适应度、未收敛个体数及各通道误差
- `metrics.csv`：全部工况的适应度、RMSE、R² 及质量守恒检查（`MassGap`）
- `decks/<case_id>_best.data`：每个工况可直接用 `gpyro` 运行的最优输入卡

### 3. 冻结最优参数跑独立验证（`--eval-only`）

```bash
node src/cli.mjs --config path/to/your_config.json --eval-only --params results/best_params.json
```

---

## 如何把 `IC` 表的 `YI0` 加入遗传算法基因？

在 `config.json` 中只需两步：

1. **在 `"genes"` 中声明基因（与 `SPROPS` / `BC` 参数完全并列）**：

```json
"genes": [
  { "name": "L1_c1", "min": 0.05, "max": 0.90, "init": 0.45 },
  { "name": "L1_c2", "min": 0.05, "max": 0.90, "init": 0.35 },
  { "name": "L1_c3", "min": 0.05, "max": 0.90, "init": 0.20 }
]
```

2. **在 `"ic"` 中把基因映射到 `&GPYRO_IC` 的对应层与物种编号**：

```json
"ic": {
  "mode": "ic_genes",
  "ncellz": 51,
  "cuts_mm": [0.0, 1.0, 3.0, 5.0],
  "layers": [
    {
      "fixed": { "4": 0.0 },
      "genes": [
        { "species": 1, "param": "L1_c1" },
        { "species": 2, "param": "L1_c2" },
        { "species": 3, "param": "L1_c3" }
      ]
    },
    {
      "fixed": { "4": 0.0 },
      "genes": [
        { "species": 1, "param": "L2_c1" },
        { "species": 2, "param": "L2_c2" },
        { "species": 3, "param": "L2_c3" }
      ]
    },
    {
      "copy_from_layer": 2
    }
  ]
}
```

- 每层中 `genes` 对应的权重会自动归一化填充剩余质量分数 `1 - sum(fixed)`，严格保证 `YI0(layer, j) ≥ 0` 且每层 `∑ YI0 = 1.0`；
- 如需两层保持相同初始配比，直接使用 `"copy_from_layer": <层号>` 即可减少遗传维度；
- 若 `"cuts_mm"` 只有两个端点（如 `[0.0, 5.0]`）且 `layers` 长度为 1，即自动退化为标准单层模型（`NIC = 1, NOBST = 0`）。

---

## 命令行参数

| 参数 | 说明 |
|---|---|
| `--config <file>` | 配置文件路径（必填） |
| `--dry-run` | 仅生成输入卡并打印 `YI0` 归一化结果，不调用 `gpyro` |
| `--eval-only` | 冻结参数单次评估所有工况，不执行遗传进化 |
| `--params <file>` | 读取外部 JSON 参数覆盖初始基因值 |
| `--pop <N>` | 覆盖遗传算法种群规模（默认读取 `ga.population_size`） |
| `--gens <N>` | 覆盖遗传算法进化代数（默认读取 `ga.generations`） |
| `--seed <N>` | 覆盖随机种子（默认 `42`，保证结果可复现） |
| `--concurrency <N>` | 覆盖并行调用 `gpyro` 的并发进程数 |
| `--out <dir>` | 指定结果输出目录（默认 `./results/<config目录名>`） |
| `--work <dir>` | 指定 `gpyro` 临时运行目录（默认 `./work`） |

### 适应度函数与 CSV 解析
- 适应度定义参考 `gpyro_propest`，对 `TMP`、`CML`、`MLR` 通道按 `phi`（权重）与 `eps`（容差比例）计算归一化适应度，**适应度越高表示拟合越好**；未收敛个体自动记为 `0` 并自然淘汰。
- `src/gpyro_runner.mjs` 自动读取 Gpyro 输出文件 `<CASENAME>_summary_01_0001.csv` 的表头，自动识别 `TEMPERATURE(z_x_y)`、`TOTAL_MASS` 与 `MLR` 列；当设置多个深度测温点时，可根据 `sensor_depth_mm` 自动插值。

---

## 许可证

MIT License
