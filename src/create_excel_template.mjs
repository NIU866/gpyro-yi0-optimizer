#!/usr/bin/env node
/**
 * create_excel_template.mjs
 *
 * Generates a ready-to-use Excel (.xlsx) workbook matching Gpyro's official GA sheet layout,
 * extended with "ic" (initial mass fractions YI0) and "bc" (time-varying surface heat flux q(t)).
 *
 * Usage:
 *   node src/create_excel_template.mjs [output.xlsx]
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeXlsx } from './xlsx_io.mjs';

const outPath = path.resolve(process.argv[2] || 'examples/excel_ga/Gpyro_GA_Template.xlsx');
fs.mkdirSync(path.dirname(outPath), { recursive: true });

const readmeRows = [
  ['Gpyro 遗传算法优化 Excel 模板使用说明（支持 SPROPS + IC(YI0) + BC(q(t))）'],
  [''],
  ['1. 本模板沿用官方 Gpyro Excel 的 ga / ga_phi 填表习惯，无需启用 VBA 宏，直接编辑保存即可运行。'],
  ['2. 工作表说明：'],
  ['   - ga_settings : 填写 gpyro.exe 路径、基础输入卡 template.data 路径、种群规模 NINDIV、代数 NGEN、并发数 CONCURRENCY。'],
  ['   - ga_phi      : 填写拟合通道（TMP / CML / MLR / DLT）、测点深度 ZT(m)、权重 PHI、容差 EPS 及实验 CSV 文件名。'],
  ['   - ga          : 顶部附 8 类 Sheet names 速查表（在官方 6 类基础上新增 ic 与 bc），下方直接逐行填写优化基因。'],
  ['3. 运行方式（在仓库根目录打开终端）：'],
  ['   - 干跑检查：node src/cli.mjs --excel examples/excel_ga/Gpyro_GA_Template.xlsx --dry-run'],
  ['   - 正式优化：node src/cli.mjs --excel examples/excel_ga/Gpyro_GA_Template.xlsx --gpyro path/to/gpyro.exe'],
  ['4. 输出结果：自动生成 gpyro_best.data（最优成品输入卡）、Gpyro_GA_Best.xlsx（最优基因/IC/BC汇总表）与 metrics.csv。'],
  [''],
  ['关于新增的 ic（初始质量分数 YI0）与 bc（时变热流 q(t)）填法说明：'],
  ['- ic 表优化 YI0：Index 1 = 层号 ICNUM (1..NIC)，Index 2 = 组分编号 ISSPEC (1..NSSPEC)，Type = YI0。'],
  ['  同一层中所有选入 ga 表的组分会自动归一化，严格保证 YI0 >= 0 且每层 sum(YI0) = 1.0；未选入的组分保持模板原值。'],
  ['  若需某层与另一层保持相同配比，可写 Type = YI0_COPY，Index 1 = 目标层，Index 2 = 参考层（Min/Max 填 1）。'],
  ['- bc 表优化 q(t)：先在 template.data 的 &GPYRO_ALLBC 里写好分段边界行（IBC = 1, 2, ...），再在 ga 表按行号优化：'],
  ['  * Type = QE  : 直接优化第 IBC 行热流（W/m2）'],
  ['  * Type = DQE : 相对第 Index 2 行的热流增量 QE(IBC) = QE(Index 2) + val（Min >= 0 天然非负）'],
  ['  * Type = T   : 直接优化第 IBC 行的时间坐标（s）'],
  ['  * Type = DT  : 相对第 Index 2 行的时间间隔 T(IBC) = T(Index 2) + val（Min > 0 天然保持时间递增）'],
  ['  * Type = HC  : 优化第 IBC 行的对流换热系数（W/m2-K）'],
];

const settingsRows = [
  ['KEY', 'VALUE', 'DESCRIPTION'],
  ['GPYRO_EXE', 'gpyro.exe', 'Path to gpyro.exe / gpyro executable (absolute or relative to this .xlsx)'],
  ['TEMPLATE_DECK', 'template.data', 'Base Gpyro deck (exported from official Excel or edited manually)'],
  ['NGEN', 20, 'Number of GA generations'],
  ['NINDIV', 24, 'Population size per generation'],
  ['ELITISM', 2, 'Number of top individuals preserved unchanged per generation'],
  ['CROSSOVER_RATE', 0.85, 'Crossover probability (0..1)'],
  ['MUTATION_RATE', 0.15, 'Default gene mutation probability (0..1)'],
  ['MUTATION_SIGMA', 0.12, 'Initial normalized Gaussian mutation step size'],
  ['TOURNAMENT_SIZE', 3, 'Tournament selection size'],
  ['CONCURRENCY', 4, 'Number of parallel gpyro processes'],
  ['ISEED', 42, 'Random seed for reproducible GA runs'],
  ['FITEXPONENT', 2, 'Gpyro fitness exponent (default 2, matching official gpyro_propest)'],
  ['ISOTROPIC_THERMAL_CONDUCTIVITY', true, 'TRUE: updating K0Z automatically updates K0X and K0Y'],
  ['ISOTROPIC_PERMEABILITY', false, 'TRUE: updating PERMZ automatically updates PERMX and PERMY'],
  ['FREEZE_RXNS', true, 'TRUE: guard &GPYRO_RXNS from accidental modification'],
];

const phiRows = [
  ['IPHI', 'ICASE', 'CTYPE', 'XT', 'YT', 'ZT', 'TMIN', 'TSTOP', 'PHI', 'EPS', 'RELATIVE_CML', 'EXP_CSV'],
  [1, 1, 'TMP', 0, 0, 0.0005, 0, 20, 1.0, 0.05, false, 'exp_01_01.csv'],
  [2, 1, 'CML', 0, 0, 0.0000, 0, 30, 1.0, 0.05, false, 'exp_02_01.csv'],
  [3, 1, 'MLR', 0, 0, 0.0000, 0, 30, 1.0, 0.05, false, 'exp_03_01.csv'],
];

const gaRows = [
  ['Sheet names', 'Index 1', 'Index 2', 'Types', '', '', '', '', '', '', '', ''],
  ['sprops',   'ISSPEC', 'isspec (optnl)', 'K0Z,NKZ,R0,NR,C0,NC,EMIS,KAPPA,TMELT,DHMELT,SIGMA2MELT,GAMMA,PERMZ,RS0,PORE_DIAMETER,K0X,NKX,K0Y,NKY,PERMX,PERMY'],
  ['rxns',     'IRXN',   'irxn (optnl)',   'Z, E, DHS, DHV, CHI, ORDER, O2ORDER, M, KCAT, TCRIT'],
  ['gprops',   'IGSPEC', 'Not used',       'CPG, MW, SIGMA, EPSOK'],
  ['gyields',  'IGSPEC', 'IRXN',           'Not used'],
  ['hgyields', 'IGSPEC', 'IHGRXN',         'Not used'],
  ['hgrxns',   'IHGRXN', 'ihgrxn (optnl)', 'P, Q, B, Z, E, DH'],
  ['ic',       'ICNUM',  'ISSPEC',         'YI0, YI0_COPY, TMP_INITIAL  (NEW: auto-normalized sum(YI0)=1 per layer)'],
  ['bc',       'IBC',    'ibc_ref (optnl)','QE, DQE, T, DT, HC, TINF, HM  (NEW: direct q(t) optimization by BC row)'],
  [''],
  ['GENE', 'Sheet name', 'Index 1', 'Index 2', 'Type', 'Min val', 'Max val', 'Use log', 'p_mut', 'v_mut_max', 'ivarpair', 'Init (optnl)', 'Note'],
  [1,  'sprops', 1, 0, 'K0Z',  0.10,   0.25,   false, 0.15, 1, 0, 0.16,  'Species 1 conductivity'],
  [2,  'sprops', 2, 1, 'K0Z', -1.0001,-0.9999, false, 0.15, 1, 0, -1.0,  'Tie species 2 K0Z = species 1'],
  [3,  'sprops', 3, 1, 'K0Z', -1.0001,-0.9999, false, 0.15, 1, 0, -1.0,  'Tie species 3 K0Z = species 1'],
  [4,  'sprops', 1, 0, 'C0',   1300,   2200,   false, 0.15, 1, 0, 1700,  'Species 1 heat capacity'],
  [5,  'sprops', 2, 1, 'C0',  -1.0001,-0.9999, false, 0.15, 1, 0, -1.0,  'Tie species 2 C0 = species 1'],
  [6,  'sprops', 3, 1, 'C0',  -1.0001,-0.9999, false, 0.15, 1, 0, -1.0,  'Tie species 3 C0 = species 1'],
  [7,  'sprops', 1, 0, 'EMIS', 0.55,   0.90,   false, 0.15, 1, 0, 0.75,  'Species 1 emissivity'],
  [8,  'sprops', 2, 1, 'EMIS',-1.0001,-0.9999, false, 0.15, 1, 0, -1.0,  'Tie species 2 EMIS = species 1'],
  [9,  'sprops', 3, 1, 'EMIS',-1.0001,-0.9999, false, 0.15, 1, 0, -1.0,  'Tie species 3 EMIS = species 1'],
  [10, 'ic',     1, 1, 'YI0',  0.05,   0.85,   false, 0.15, 1, 0, 0.50,  'Layer 1 initial mass fraction: comp1'],
  [11, 'ic',     1, 2, 'YI0',  0.05,   0.85,   false, 0.15, 1, 0, 0.30,  'Layer 1 initial mass fraction: comp2'],
  [12, 'ic',     1, 3, 'YI0',  0.05,   0.85,   false, 0.15, 1, 0, 0.20,  'Layer 1 initial mass fraction: comp3'],
  [13, 'ic',     2, 1, 'YI0',  0.05,   0.85,   false, 0.15, 1, 0, 0.35,  'Layer 2 initial mass fraction: comp1'],
  [14, 'ic',     2, 2, 'YI0',  0.05,   0.85,   false, 0.15, 1, 0, 0.40,  'Layer 2 initial mass fraction: comp2'],
  [15, 'ic',     2, 3, 'YI0',  0.05,   0.85,   false, 0.15, 1, 0, 0.25,  'Layer 2 initial mass fraction: comp3'],
  [16, 'ic',     3, 2, 'YI0_COPY', 1,  1,      false, 0.00, 1, 0, 1,     'Layer 3 copies Layer 2 YI0'],
  [17, 'bc',     3, 1, 'DQE',  0,      40000,  false, 0.15, 1, 0, 15000, 'q(t) node 3 excess flux: QE(3) = QE(1) + DQE'],
  [18, 'bc',     3, 2, 'DT',   1.0,    10.0,   false, 0.15, 1, 0, 3.0,   'q(t) node 3 time step: T(3) = T(2) + DT'],
  [19, 'bc',     4, 1, 'DQE',  0,      30000,  false, 0.15, 1, 0, 10000, 'q(t) node 4 excess flux: QE(4) = QE(1) + DQE'],
  [20, 'bc',     4, 3, 'DT',   2.0,    15.0,   false, 0.15, 1, 0, 8.0,   'q(t) node 4 time step: T(4) = T(3) + DT'],
  [21, 'bc',     5, 0, 'HC',   1.0,    15.0,   false, 0.15, 1, 0, 4.0,   'Back-surface convection coefficient HC(5)'],
];

writeXlsx(outPath, [
  {
    name: 'ga',
    rows: gaRows,
    headerRows: [0, 10],
    highlightRows: [7, 8],
    colWidths: [14, 14, 16, 16, 14, 12, 12, 10, 10, 11, 10, 13, 44],
  },
  {
    name: 'ga_phi',
    rows: phiRows,
    headerRows: [0],
    colWidths: [8, 8, 10, 8, 8, 10, 8, 10, 8, 8, 14, 18],
  },
  {
    name: 'ga_settings',
    rows: settingsRows,
    headerRows: [0],
    colWidths: [34, 24, 58],
  },
  {
    name: 'README',
    rows: readmeRows,
    titleRows: [0, 12],
    colWidths: [96],
  },
]);

console.log(`Created Excel template: ${outPath}`);
