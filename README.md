# Gpyro脚本（支持优化 SPROPS 物性、分层初始质量分数 YI0（IC/GEOM）和表面热流 BC）

一个零第三方依赖（仅需 Node.js ≥ 18）的 **Gpyro 外部遗传算法（Genetic Algorithm, GA）参数优化工具**。

本工具**完全沿用 Gpyro 官方 Excel 的 `ga` 表填表规则**，在原生支持的 6 张表基础上，正式新增 **`ic`（初始材料质量分数 `YI0`）** 和 **`bc`（时变表面热流 `q(t)`）** 两类一等优化表，支持：
- **像官方一样直接在 Excel（`.xlsx`）里填表运行**（附带现成模板 `Gpyro_GA_Template.xlsx`，无需启用 VBA 宏，跑完自动输出 `Gpyro_GA_Best.xlsx` 与 `gpyro_best.data`）；
- **直接接管官方 Excel（`.xls`）导出的 `gpyro.data` + `exp_XX_YY.csv`**（只需在官方 `ga` 表里多填几行 `ic` / `bc` 基因即可）；
- 兼容 `config.json` 自动化批处理模式。

---

## 一、官方风格 `ga` 表完整语法规范（在官方 6 类上新增 `ic` 与 `bc`）

直接在 Excel 的 **`ga` 表**（或 `gpyro.data` 的 `&GA_VARS`）中填写以下 8 类 `Sheet names`：

| Sheet names | Index 1 | Index 2 | Types | 说明 |
|---|---|---|---|---|
| `sprops` | `ISSPEC` | `isspec (optnl)` | `K0Z, NKZ, R0, NR, C0, NC, EMIS, KAPPA, TMELT, DHMELT, SIGMA2MELT, GAMMA, PERMZ, RS0, PORE_DIAMETER, K0X, NKX, K0Y, NKY, PERMX, PERMY` | 完全兼容官方；`Index 2 > 0` 且 `Min/Max < 0` 时按比例联动（如 `-1.0` 表示与 `Index 2` 组分相等） |
| `rxns` | `IRXN` | `irxn (optnl)` | `Z, E, DHS, DHV, CHI, ORDER, O2ORDER, M, KCAT, TCRIT` | 完全兼容官方；同样支持 `Index 2 > 0` 负值比例联动 |
| `gprops` | `IGSPEC` | `Not used` | `CPG, MW, SIGMA, EPSOK` | 完全兼容官方 |
| `gyields` | `IGSPEC` | `IRXN` | `Not used` | 完全兼容官方（同一反应多个气体产率自动归一化） |
| `hgyields` | `IGSPEC` | `IHGRXN` | `Not used` | 完全兼容官方 |
| `hgrxns` | `IHGRXN` | `ihgrxn (optnl)` | `P, Q, B, Z, E, DH` | 完全兼容官方 |
| **`ic`（新增）** | **`ICNUM`**（层号 `1..NIC`） | **`ISSPEC`**（组分编号 `1..NSSPEC`；填 `0` 仅用于 `TMP_INITIAL`） | **`YI0`**, **`YI0_COPY`**, **`TMP_INITIAL`** | **将 `IC` 表初始质量分数直接纳入遗传基因**，自动归一化严格保证 `YI0 ≥ 0` 且每层 `∑ YI0 = 1.0` |
| **`bc`（新增）** | **`IBC`**（`BC` 表行号 `1..NSURF_IDX`） | **`ibc_ref (optnl)`**（参考行号，填 `0` 表示绝对值） | **`QE`**, **`DQE`**, **`T`**, **`DT`**, **`HC`**, **`TINF`**, **`HM`** | **按 `BC` 表节点行号直接优化时变表面热流 `q(t)`**，用 `DQE` 保证非负增量、用 `DT` 保证时间严格递增 |

---

## 二、在 Excel 里怎么写 `ic`（质量分数 `YI0`）和 `bc`（时变热流 `q(t)`）？

### 1. 优化初始质量分数 `YI0`（`Sheet name = ic`）
假设 `template.data` 的 `&GPYRO_IC` 里有 3 层（`NIC = 3`）、每层 4 个固相组分（`comp1..comp3` 和初始为 `0` 的 `residue`），在 Excel 的 `ga` 表直接这样写：

| Sheet name | Index 1 | Index 2 | Type | Min val | Max val | Use log | 含义 |
|---|---:|---:|---|---:|---:|---|---|
| `ic` | `1` | `1` | `YI0` | `0.05` | `0.85` | `FALSE` | 第 1 层、组分 1 的初始质量分数 |
| `ic` | `1` | `2` | `YI0` | `0.05` | `0.85` | `FALSE` | 第 1 层、组分 2 的初始质量分数 |
| `ic` | `1` | `3` | `YI0` | `0.05` | `0.85` | `FALSE` | 第 1 层、组分 3 的初始质量分数 |
| `ic` | `2` | `1` | `YI0` | `0.05` | `0.85` | `FALSE` | 第 2 层只放 1 个组分时，其余非零组分自动按原比例缩放保持和为 `1` |
| `ic` | `3` | `2` | `YI0_COPY` | `1` | `1` | `FALSE` | 第 3 层整行复制第 2 层的 `YI0`（减少自由度） |

- **同一层选入 ≥ 2 个 `YI0` 组分时**：未选入的组分保持 `template.data` 里的固定值，选入的组分按权重自动归一化填满剩余质量 `1 - ∑固定组分`；
- **同一层只选入 1 个 `YI0` 组分时**：该组分取精确基因值，该层其余非零组分按模板原比例自动缩放，同样严格保证 `∑ YI0 = 1.0`。

### 2. 在 Excel 里优化时变热流 `q(t)`（`Sheet name = bc`）
在 Gpyro 的 `&GPYRO_ALLBC`（`BC` 表）里，时变热流 `q(t)` 本身就是逐行记录的折线节点，例如：
- 行 `1`（`IBC=1`）：`SURF_IDX=1, T(1)=0,  QE(1)=35000`（基准热流）
- 行 `2`（`IBC=2`）：`SURF_IDX=1, T(2)=5,  QE(2)=35000`
- 行 `3`（`IBC=3`）：`SURF_IDX=1, T(3)=8,  QE(3)=50000`（待优化折线节点 1）
- 行 `4`（`IBC=4`）：`SURF_IDX=1, T(4)=16, QE(4)=45000`（待优化折线节点 2）
- 行 `5`（`IBC=5`）：`SURF_IDX=2, T(5)=0,  QE(5)=0, HC(5)=4`（背面换热）

因此只要在 Excel 的 `ga` 表按 `IBC` 行号直接添加基因，就能完整优化任意分段 `q(t)` 曲线：

| Sheet name | Index 1 (`IBC`) | Index 2 (`ibc_ref`) | Type | Min val | Max val | 效果 |
|---|---:|---:|---|---:|---:|---|
| `bc` | `3` | `1` | **`DQE`** | `0` | `40000` | `QE(3) = QE(1) + DQE`（`Min ≥ 0` 天然保证非负热流增量） |
| `bc` | `3` | `2` | **`DT`** | `1.0` | `10.0` | `T(3) = T(2) + DT`（`Min > 0` 天然保证时间严格递增） |
| `bc` | `4` | `1` | **`DQE`** | `0` | `30000` | `QE(4) = QE(1) + DQE` |
| `bc` | `4` | `3` | **`DT`** | `2.0` | `15.0` | `T(4) = T(3) + DT` |
| `bc` | `5` | `0` | **`HC`** | `1.0` | `15.0` | 直接优化第 5 行背面换热系数 `HC(5)` |

> 也可以直接用 `Type = QE` / `Type = T`（`Index 2 = 0`）直接优化绝对值；引擎会自动校验同一 `SURF_IDX` 下的时间单调递增。

---

## 三、三种使用方式（4 步快速上手）

### 环境要求
- **Node.js ≥ 18**（零第三方依赖，无需 `npm install`）
- 已编译好的 **Gpyro 可执行文件**（Windows 下为 `gpyro.exe`，Linux/macOS 下为 `gpyro`）

### 方式一（推荐）：直接编辑 `.xlsx` Excel 模板运行
仓库已内置官方同款排版的 **`examples/excel_ga/Gpyro_GA_Template.xlsx`**（含 `ga`、`ga_phi`、`ga_settings`、`README` 四张表）：

1. 用你平时的方式（或官方 Excel）准备好基础 `template.data` 和实验 CSV（两列 `t,y` 或官方 `exp_01_01.csv` 均可）；
2. 用 Excel / WPS 打开 **`Gpyro_GA_Template.xlsx`**：
   - 在 `ga_settings` 表填好 `GPYRO_EXE`、`TEMPLATE_DECK`、代数 `NGEN`、种群 `NINDIV`、并发数 `CONCURRENCY`；
   - 在 `ga_phi` 表填好拟合目标（`ICASE / CTYPE / ZT / TSTOP / PHI / EPS / EXP_CSV`）；
   - 在 `ga` 表按上面 8 类规则填好要优化的 `sprops / ic / bc / rxns` 基因并保存；
3. 先干跑检查配置与归一化结果（无需 `gpyro.exe`）：
   ```bash
   node src/cli.mjs --excel examples/excel_ga/Gpyro_GA_Template.xlsx --dry-run
   ```
4. 正式启动多核并行遗传优化：
   ```bash
   node src/cli.mjs --excel examples/excel_ga/Gpyro_GA_Template.xlsx --gpyro D:/path/to/gpyro.exe
   ```

跑完后会在输出目录自动生成：
- **`gpyro_best.data`**：已回填最优 `SPROPS / IC(YI0) / BC(q(t))` 的成品输入卡，可直接交给 `gpyro.exe` 正算；
- **`Gpyro_GA_Best.xlsx`**：Excel 汇总结果簿（包含 `best_genes`、`best_ic_YI0`、`best_bc_qt`、`metrics` 四张表）；
- **`best_genes.csv`**、**`metrics.csv`**、**`ga_history.json`**。

> 如需生成新的空白模板，可运行：`node src/create_excel_template.mjs my_case/My_GA.xlsx`

---

### 方式二：直接运行官方 `.xls` 导出的 `gpyro.data`（无需改用新模板）
如果你习惯继续用官方的 `.xls` Excel 文件：
1. 在官方 Excel 的 **`ga` 表**里，直接按上表语法新增 `ic` 和 `bc` 行；
2. 点击官方按钮生成 `gpyro.data` 和同目录下的 `exp_01_01.csv`、`exp_02_01.csv`...；
3. 用本脚本代替 `gpyro_propest.exe` 运行即可（支持单工况与多工况 `NCASES ≥ 1`）：
   ```bash
   # 先干跑预览
   node src/cli.mjs --deck examples/excel_ga/gpyro_official_style.data --dry-run

   # 正式启动并行遗传优化
   node src/cli.mjs --deck path/to/gpyro.data --gpyro D:/path/to/gpyro.exe --concurrency 8
   ```
脚本会自动读取 `gpyro.data` 里的 `&GA_GENINPUT`、`&GA_PHI`、`&GA_VARS` 和同目录 `exp_XX_YY.csv`，并自动补全 `&GPYRO_OUTPUT` 中对应的深度测温探针。

---

### 方式三：纯 `config.json` 配置模式（适合批处理自动化）
```bash
# 单层 YI0 + SPROPS
node src/cli.mjs --config examples/single_layer_yi0/config.json --dry-run

# 多层 YI0 + SPROPS + BC
node src/cli.mjs --config examples/multi_layer_yi0/config.json --dry-run
```

---

## 四、实验数据 CSV 格式（同时兼容两种格式）

脚本自动兼容以下两种常见实验数据格式：
1. **标准两列 CSV（带表头）**：
   ```csv
   t,TMP_C
   0,26.85
   2,54.0
   4,92.0
   ```
2. **Gpyro 官方 `exp_XX_YY.csv` 格式（首行为点数）**：
   ```csv
    8
   0,26.85
   2,54.0
   4,92.0
   ```

---

## 五、目录结构

```text
gpyro-yi0-optimizer/
├── src/
│   ├── cli.mjs                    # 命令行入口（支持 --excel / --deck / --config）
│   ├── ga_sheet_engine.mjs        # 官方风格 8 表（含 ic / bc）GA 引擎与多工况评估
│   ├── xlsx_io.mjs                # 零依赖纯 JS .xlsx 读写引擎
│   ├── create_excel_template.mjs  # Excel 模板生成器
│   ├── deck_builder.mjs           # JSON 模式输入卡生成与 YI0 归一化
│   ├── ga_optimizer.mjs           # JSON 模式遗传算法引擎
│   └── gpyro_runner.mjs           # 跨平台 gpyro 调用、并行池与 CSV 自适应解析
├── examples/
│   ├── excel_ga/                  # 推荐入口：Excel 模板 + 官方风格 gpyro.data + 实验 CSV 示例
│   │   ├── Gpyro_GA_Template.xlsx
│   │   ├── template.data
│   │   ├── gpyro_official_style.data
│   │   └── exp_01_01.csv ~ exp_03_01.csv
│   ├── single_layer_yi0/          # JSON 示例 1：单层 YI0 + SPROPS
│   └── multi_layer_yi0/           # JSON 示例 2：多层 YI0 + SPROPS + BC
├── package.json
└── README.md
```

---

## 六、常用命令行参数

| 参数 | 说明 |
|---|---|
| `--excel <file.xlsx>` | 从 Excel 模板读取 `ga / ga_phi / ga_settings` 并优化 |
| `--deck <gpyro.data>` | 直接从官方导出的 `gpyro.data`（含 `&GA_*`）读取并优化 |
| `--config <file.json>` | 从 JSON 配置文件读取并优化 |
| `--gpyro <path>` | 指定 `gpyro.exe` / `gpyro` 可执行文件路径 |
| `--dry-run` | 仅预览改写后的 `SPROPS / IC(YI0) / BC(q(t))` 并导出预览卡，不运行 `gpyro` |
| `--eval-only` | 冻结参数单次评估所有通道，不执行遗传进化 |
| `--pop <N>` | 覆盖遗传算法种群规模（`NINDIV`） |
| `--gens <N>` | 覆盖遗传算法进化代数（`NGEN`） |
| `--seed <N>` | 覆盖随机种子（`ISEED`） |
| `--concurrency <N>` | 覆盖并行调用 `gpyro` 的进程数 |
| `--out <dir>` | 指定输出目录 |
| `--work <dir>` | 指定 `gpyro` 临时运行目录（默认 `./work`） |

---

## 许可证

MIT License
