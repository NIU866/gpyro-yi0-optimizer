/**
 * ga_sheet_engine.mjs
 *
 * Official Gpyro Excel-compatible Genetic Algorithm engine.
 * Directly reads:
 *   - Mode 1 (--deck gpyro.data): official Gpyro Excel exported gpyro.data (&GA_GENINPUT, &GA_PHI, &GA_VARS) + exp_XX_YY.csv
 *   - Mode 2 (--excel Gpyro_GA_Template.xlsx): macro-free .xlsx workbook with official-style ga / ga_phi / ga_settings sheets
 *
 * Extends Gpyro's native 6 GA sheet types (sprops, rxns, gprops, gyields, hgyields, hgrxns)
 * with 2 new first-class official-style sheet types:
 *   - ic : I1 = ICNUM (1..NIC), I2 = ISSPEC (1..NSSPEC), Type = YI0 | YI0_COPY | TMP_INITIAL
 *          (automatic per-layer normalization guaranteeing YI0 >= 0 and sum_j YI0(ICNUM, j) = 1.0)
 *   - bc : I1 = IBC (1..NSURF_IDX), I2 = ibc_ref (optional), Type = QE | DQE | T | DT | HC | TINF | HM
 *          (enables direct optimization of piecewise-linear q(t) time-heat-flux curves in Excel!)
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  clamp, fmtVal, extractNamelist, replaceNamelist, readNsspec, readCasename,
} from './deck_builder.mjs';
import { loadExpCsv, runGpyroDeck, runPool, interpTime, calcMassGap } from './gpyro_runner.mjs';
import { readXlsx, writeXlsx } from './xlsx_io.mjs';

const sum = (arr) => arr.reduce((s, v) => s + v, 0);
const rms = (arr) => (arr.length ? Math.sqrt(sum(arr.map((v) => v * v)) / arr.length) : NaN);

function calcR2(err, obs) {
  if (!obs.length) return NaN;
  const mean = sum(obs) / obs.length;
  const ssTot = sum(obs.map((v) => (v - mean) ** 2));
  if (ssTot < 1e-12) return NaN;
  return 1.0 - sum(err.map((v) => v * v)) / ssTot;
}

function createRng(seed = 42) {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randNormal(rng) {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

// ---------------- Namelist Helpers ----------------
function parseScalar(block, key, fallback = undefined) {
  const re = new RegExp(`\\b${key}\\s*=\\s*([^,\\r\\n/]+)`, 'i');
  const m = block.match(re);
  if (!m) return fallback;
  const raw = m[1].trim();
  if (/^\.true\.$/i.test(raw)) return true;
  if (/^\.false\.$/i.test(raw)) return false;
  if (/^'[^']*'$/.test(raw)) return raw.slice(1, -1);
  const num = Number(raw.replace(/[dD]/g, 'e'));
  return Number.isFinite(num) ? num : raw;
}

function parseArray1D(block, key) {
  const map = new Map();
  const re = new RegExp(`\\b${key}\\(\\s*(\\d+)\\s*\\)\\s*=\\s*([^,\\r\\n/]+)`, 'gi');
  let m;
  while ((m = re.exec(block)) !== null) {
    const idx = Number(m[1]);
    const raw = m[2].trim();
    if (/^\.true\.$/i.test(raw)) map.set(idx, true);
    else if (/^\.false\.$/i.test(raw)) map.set(idx, false);
    else if (/^'[^']*'$/.test(raw)) map.set(idx, raw.slice(1, -1));
    else {
      const num = Number(raw.replace(/[dD]/g, 'e'));
      map.set(idx, Number.isFinite(num) ? num : raw);
    }
  }
  return map;
}

function parseArray2D(block, key) {
  const map = new Map();
  const re = new RegExp(`\\b${key}\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*\\)\\s*=\\s*([^,\\r\\n/]+)`, 'gi');
  let m;
  while ((m = re.exec(block)) !== null) {
    const i1 = Number(m[1]);
    const i2 = Number(m[2]);
    const raw = m[3].trim();
    const num = Number(raw.replace(/[dD]/g, 'e'));
    map.set(`${i1},${i2}`, Number.isFinite(num) ? num : raw);
  }
  return map;
}

function setKey1D(block, key, i1, val) {
  const re = new RegExp(`\\b(${key})\\(\\s*${i1}\\s*\\)\\s*=\\s*[^,\\r\\n/]+`, 'gi');
  const rep = `${key.toUpperCase()}(${i1}) = ${fmtVal(val)}`;
  if (re.test(block)) return block.replace(re, rep);
  return block.replace(/\s*\/\s*$/, `\n${rep},\n /`);
}

function setKey2D(block, key, i1, i2, val) {
  const re = new RegExp(`\\b(${key})\\(\\s*${i1}\\s*,\\s*${i2}\\s*\\)\\s*=\\s*[^,\\r\\n/]+`, 'gi');
  const rep = `${key.toUpperCase()}(${i1},${i2}) = ${fmtVal(val)}`;
  if (re.test(block)) return block.replace(re, rep);
  return block.replace(/\s*\/\s*$/, `\n${rep},\n /`);
}

function getKey1D(block, key, i1) {
  const re = new RegExp(`\\b${key}\\(\\s*${i1}\\s*\\)\\s*=\\s*([^,\\r\\n/]+)`, 'i');
  const m = block.match(re);
  if (!m) return NaN;
  return Number(m[1].trim().replace(/[dD]/g, 'e'));
}

function getKey2D(block, key, i1, i2) {
  const re = new RegExp(`\\b${key}\\(\\s*${i1}\\s*,\\s*${i2}\\s*\\)\\s*=\\s*([^,\\r\\n/]+)`, 'i');
  const m = block.match(re);
  if (!m) return NaN;
  return Number(m[1].trim().replace(/[dD]/g, 'e'));
}

function normalizeVarType(sheet, vtype) {
  const s = String(sheet || '').trim().toLowerCase();
  const t = String(vtype || '').trim().toUpperCase();
  if (s === 'rxns' && t === 'O2ORDER') return 'ORDERO2';
  if (s === 'gprops' && t === 'MW') return 'M';
  return t;
}

/**
 * Ensure &GPYRO_OUTPUT contains every TEMPERATURE ZT depth, TOTAL_MASS, MLR, and THICKNESS
 * required by phiList, so official gpyro.exe always dumps every quantity needed by GA fitness.
 */
export function ensureOutputProbes(deckText, phiList) {
  let outBlk = extractNamelist(deckText, 'GPYRO_OUTPUT');
  const nOrig = Number(parseScalar(outBlk, 'N_POINT_QUANTITIES', 0));
  const pqNames = parseArray1D(outBlk, 'POINT_QUANTITY');
  const pqIdx = parseArray1D(outBlk, 'POINT_QUANTITY_INDEX');
  const pqZ = parseArray1D(outBlk, 'POINT_Z');

  const existing = [];
  for (let i = 1; i <= nOrig; i++) {
    existing.push({
      q: String(pqNames.get(i) || '').toUpperCase(),
      idx: Number(pqIdx.get(i) ?? 0),
      z: Number(pqZ.get(i) ?? 0),
    });
  }

  const needed = [];
  const hasEntry = (q, z = 0) => (
    existing.some((e) => e.q === q && e.idx === 0 && (q !== 'TEMPERATURE' || Math.abs(e.z - z) < 1e-6))
    || needed.some((e) => e.q === q && (q !== 'TEMPERATURE' || Math.abs(e.z - z) < 1e-6))
  );

  for (const phi of phiList) {
    const ct = phi.ctype.toUpperCase();
    if (ct === 'TMP') {
      const z = Number(phi.zt || 0);
      if (!hasEntry('TEMPERATURE', z)) needed.push({ q: 'TEMPERATURE', z });
    } else if (ct === 'CML') {
      if (!hasEntry('TOTAL_MASS', 0)) needed.push({ q: 'TOTAL_MASS', z: 0 });
    } else if (ct === 'MLR') {
      if (!hasEntry('MLR', 0)) needed.push({ q: 'MLR', z: 0 });
    } else if (ct === 'DLT') {
      if (!hasEntry('THICKNESS', 0)) needed.push({ q: 'THICKNESS', z: 0 });
    }
  }
  if (!hasEntry('TOTAL_MASS', 0)) needed.push({ q: 'TOTAL_MASS', z: 0 });
  if (!hasEntry('MLR', 0)) needed.push({ q: 'MLR', z: 0 });

  if (!needed.length) return deckText;

  const newN = nOrig + needed.length;
  outBlk = outBlk.replace(/\bN_POINT_QUANTITIES\s*=\s*\d+/i, `N_POINT_QUANTITIES = ${newN}`);
  const addLines = needed.map((item, k) => {
    const id = nOrig + k + 1;
    return `POINT_QUANTITY(${id}) = '${item.q}', POINT_QUANTITY_INDEX(${id}) = 0, POINT_IMESH(${id}) = 0, POINT_Z(${id}) = ${fmtVal(item.z)}, POINT_X(${id}) = 0, POINT_Y(${id}) = 0,`;
  });
  outBlk = outBlk.replace(/\s*\/\s*$/, `\n${addLines.join('\n')}\n /`);
  return replaceNamelist(deckText, 'GPYRO_OUTPUT', outBlk);
}

/**
 * Parse a complete official-style gpyro.data (containing &GA_GENINPUT, &GA_PHI, &GA_VARS).
 */
export function loadProblemFromDeck(deckPath) {
  const fullDeckPath = path.resolve(deckPath);
  const baseDir = path.dirname(fullDeckPath);
  const deckText = fs.readFileSync(fullDeckPath, 'utf8');

  const genBlk = extractNamelist(deckText, 'GA_GENINPUT');
  const phiBlk = extractNamelist(deckText, 'GA_PHI');
  const varBlk = extractNamelist(deckText, 'GA_VARS');

  const gaSettings = {
    generations: Number(parseScalar(genBlk, 'NGEN', 20)),
    population_size: Number(parseScalar(genBlk, 'NINDIV', 24)),
    seed: Number(parseScalar(genBlk, 'ISEED', 42)),
    fit_exponent: Number(parseScalar(genBlk, 'FITEXPONENT', 2)),
    isotropic_k: Boolean(parseScalar(genBlk, 'ISOTROPIC_THERMAL_CONDUCTIVITY', true)),
    isotropic_perm: Boolean(parseScalar(genBlk, 'ISOTROPIC_PERMEABILITY', false)),
    elitism: 2,
    crossover_rate: 0.85,
    mutation_rate: 0.15,
    mutation_sigma: 0.12,
    tournament_size: 3,
    concurrency: 4,
    timeout_ms: 180000,
    freeze_rxns: false,
  };

  const nPhi = Number(parseScalar(phiBlk, 'NPHI', 0));
  const pCase = parseArray1D(phiBlk, 'ICASE');
  const pType = parseArray1D(phiBlk, 'CTYPE');
  const pXt = parseArray1D(phiBlk, 'XT');
  const pYt = parseArray1D(phiBlk, 'YT');
  const pZt = parseArray1D(phiBlk, 'ZT');
  const pTstop = parseArray1D(phiBlk, 'TSTOP');
  const pPhi = parseArray1D(phiBlk, 'PHI');
  const pEps = parseArray1D(phiBlk, 'EPS');

  const phiList = [];
  for (let i = 1; i <= nPhi; i++) {
    const icase = Number(pCase.get(i) ?? 1);
    const expName = `exp_${String(i).padStart(2, '0')}_${String(icase).padStart(2, '0')}.csv`;
    const expPath = path.join(baseDir, expName);
    phiList.push({
      iphi: i,
      icase,
      ctype: String(pType.get(i) || 'TMP').toUpperCase(),
      xt: Number(pXt.get(i) ?? 0),
      yt: Number(pYt.get(i) ?? 0),
      zt: Number(pZt.get(i) ?? 0),
      tstop: Number(pTstop.get(i) ?? 1e9),
      tmin: 0,
      relativeCml: false,
      phi: Number(pPhi.get(i) ?? 1.0),
      eps: Number(pEps.get(i) ?? 0.05),
      expFile: expPath,
      expData: fs.existsSync(expPath) ? loadExpCsv(expPath) : [],
    });
  }

  const nGene = Number(parseScalar(varBlk, 'NGENE', 0));
  const vSheet = parseArray1D(varBlk, 'SHEET_NAME');
  const vI1 = parseArray1D(varBlk, 'I1');
  const vI2 = parseArray1D(varBlk, 'I2');
  const vType = parseArray1D(varBlk, 'VAR_TYPE');
  const vMin = parseArray1D(varBlk, 'MINVAL');
  const vMax = parseArray1D(varBlk, 'MAXVAL');
  const vLog = parseArray1D(varBlk, 'USE_LOG');
  const vPmut = parseArray1D(varBlk, 'PMUT');
  const vVmut = parseArray1D(varBlk, 'VMUTMAX');
  const vPair = parseArray1D(varBlk, 'IVARPAIR');

  const genes = [];
  for (let i = 1; i <= nGene; i++) {
    const sheet = String(vSheet.get(i) || '').trim().toLowerCase();
    const vtype = normalizeVarType(sheet, vType.get(i));
    genes.push({
      id: i,
      name: `${sheet}_${vtype || 'VAL'}_${vI1.get(i)}_${vI2.get(i) ?? 0}`,
      sheet,
      i1: Number(vI1.get(i) ?? 1),
      i2: Number(vI2.get(i) ?? 0),
      type: vtype,
      min: Number(vMin.get(i)),
      max: Number(vMax.get(i)),
      use_log: Boolean(vLog.get(i)),
      pmut: Number(vPmut.get(i) ?? 0.15),
      vmutmax: Number(vVmut.get(i) ?? 1.0),
      ivarpair: Number(vPair.get(i) ?? 0),
      init: undefined,
    });
  }

  return {
    sourceType: 'deck',
    sourceName: path.basename(fullDeckPath, path.extname(fullDeckPath)),
    baseDir,
    templateDeck: deckText,
    gpyroExe: 'gpyro.exe',
    gaSettings,
    phiList,
    genes,
  };
}

/**
 * Parse an Excel (.xlsx) workbook structured with official-style ga / ga_phi / ga_settings sheets.
 */
export function loadProblemFromExcel(xlsxPath) {
  const fullPath = path.resolve(xlsxPath);
  const baseDir = path.dirname(fullPath);
  const sheets = readXlsx(fullPath);

  const findSheet = (candidates) => {
    for (const k of Object.keys(sheets)) {
      if (candidates.includes(k.trim().toLowerCase())) return sheets[k];
    }
    return null;
  };

  const settingsRows = findSheet(['ga_settings', 'settings', 'config']);
  const phiRows = findSheet(['ga_phi', 'phi', 'objectives']);
  const gaRows = findSheet(['ga', 'ga_vars', 'genes']);

  if (!gaRows) throw new Error(`Missing "ga" sheet in Excel workbook: ${xlsxPath}`);
  if (!phiRows) throw new Error(`Missing "ga_phi" sheet in Excel workbook: ${xlsxPath}`);

  // 1. Parse ga_settings (key-value pairs in col 0, col 1)
  const kv = new Map();
  if (settingsRows) {
    for (const r of settingsRows) {
      const k = String(r[0] ?? '').trim().toUpperCase();
      if (!k || k === 'KEY' || k === 'PARAMETER' || k.startsWith('#')) continue;
      kv.set(k, r[1]);
    }
  }
  const getBool = (k, def) => {
    if (!kv.has(k)) return def;
    const v = kv.get(k);
    if (typeof v === 'boolean') return v;
    return /^(true|1|yes|\.true\.)$/i.test(String(v).trim());
  };

  const templateRel = String(kv.get('TEMPLATE_DECK') || 'template.data').trim();
  const templatePath = path.isAbsolute(templateRel) ? templateRel : path.resolve(baseDir, templateRel);
  if (!fs.existsSync(templatePath)) {
    throw new Error(`Template deck referenced in ga_settings not found: ${templatePath}`);
  }
  const templateDeck = fs.readFileSync(templatePath, 'utf8');
  const gpyroExeRel = String(kv.get('GPYRO_EXE') || 'gpyro.exe').trim();

  const gaSettings = {
    generations: Number(kv.get('NGEN') ?? 20),
    population_size: Number(kv.get('NINDIV') ?? 24),
    seed: Number(kv.get('ISEED') ?? 42),
    fit_exponent: Number(kv.get('FITEXPONENT') ?? 2),
    elitism: Number(kv.get('ELITISM') ?? 2),
    crossover_rate: Number(kv.get('CROSSOVER_RATE') ?? 0.85),
    mutation_rate: Number(kv.get('MUTATION_RATE') ?? 0.15),
    mutation_sigma: Number(kv.get('MUTATION_SIGMA') ?? 0.12),
    tournament_size: Number(kv.get('TOURNAMENT_SIZE') ?? 3),
    concurrency: Number(kv.get('CONCURRENCY') ?? 4),
    timeout_ms: Number(kv.get('TIMEOUT_MS') ?? 180000),
    isotropic_k: getBool('ISOTROPIC_THERMAL_CONDUCTIVITY', true),
    isotropic_perm: getBool('ISOTROPIC_PERMEABILITY', false),
    freeze_rxns: getBool('FREEZE_RXNS', false),
  };

  // 2. Parse ga_phi table (find header row containing ICASE and CTYPE)
  let phiHeaderIdx = -1;
  for (let i = 0; i < phiRows.length; i++) {
    const upper = phiRows[i].map((c) => String(c ?? '').trim().toUpperCase());
    if (upper.includes('ICASE') && upper.includes('CTYPE')) {
      phiHeaderIdx = i;
      break;
    }
  }
  if (phiHeaderIdx === -1) throw new Error('Could not find header row (ICASE, CTYPE) in ga_phi sheet');

  const pCols = {};
  phiRows[phiHeaderIdx].forEach((c, idx) => {
    const key = String(c ?? '').trim().toUpperCase();
    if (key) pCols[key] = idx;
  });

  const phiList = [];
  for (let i = phiHeaderIdx + 1; i < phiRows.length; i++) {
    const r = phiRows[i];
    const ctypeRaw = String(r[pCols.CTYPE] ?? '').trim().toUpperCase();
    if (!ctypeRaw || ctypeRaw.startsWith('#')) continue;
    const iphi = Number(r[pCols.IPHI] ?? phiList.length + 1);
    const icase = Number(r[pCols.ICASE] ?? 1);
    const expCol = pCols.EXP_CSV ?? pCols.EXP_FILE ?? pCols.CSV;
    const expRel = expCol !== undefined && r[expCol]
      ? String(r[expCol]).trim()
      : `exp_${String(iphi).padStart(2, '0')}_${String(icase).padStart(2, '0')}.csv`;
    const expPath = path.isAbsolute(expRel) ? expRel : path.resolve(baseDir, expRel);

    phiList.push({
      iphi,
      icase,
      ctype: ctypeRaw,
      xt: Number(r[pCols.XT] ?? 0),
      yt: Number(r[pCols.YT] ?? 0),
      zt: Number(r[pCols.ZT] ?? 0),
      tstop: Number(r[pCols.TSTOP] ?? 1e9),
      tmin: Number(r[pCols.TMIN] ?? 0),
      relativeCml: /^(true|1|yes)$/i.test(String(r[pCols.RELATIVE_CML] ?? '').trim()),
      phi: Number(r[pCols.PHI] ?? 1.0),
      eps: Number(r[pCols.EPS] ?? 0.05),
      expFile: expPath,
      expData: fs.existsSync(expPath) ? loadExpCsv(expPath) : [],
    });
  }

  // 3. Parse ga gene table (locate header row with "Sheet name" & "Min val")
  let gaHeaderIdx = -1;
  for (let i = 0; i < gaRows.length; i++) {
    const norm = gaRows[i].map((c) => String(c ?? '').trim().toLowerCase().replace(/\s+/g, '_'));
    if ((norm.includes('sheet_name') || norm.includes('sheet')) && (norm.includes('min_val') || norm.includes('minval') || norm.includes('min'))) {
      gaHeaderIdx = i;
      break;
    }
  }
  if (gaHeaderIdx === -1) {
    throw new Error('Could not find gene table header ("Sheet name", "Index 1", "Min val", "Max val") in "ga" sheet');
  }

  const gCols = {};
  gaRows[gaHeaderIdx].forEach((c, idx) => {
    const key = String(c ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    if (key) gCols[key] = idx;
  });

  const colOf = (...names) => {
    for (const n of names) if (gCols[n] !== undefined) return gCols[n];
    return undefined;
  };

  const cSheet = colOf('sheet_name', 'sheet');
  const cI1 = colOf('index_1', 'i1');
  const cI2 = colOf('index_2', 'i2');
  const cType = colOf('type', 'var_type');
  const cMin = colOf('min_val', 'minval', 'min');
  const cMax = colOf('max_val', 'maxval', 'max');
  const cLog = colOf('use_log', 'uselog', 'log');
  const cPmut = colOf('p_mut', 'pmut');
  const cVmut = colOf('v_mut_max', 'vmutmax');
  const cPair = colOf('ivarpair', 'var_pair');
  const cInit = colOf('init', 'init_optnl', 'initial');
  const cNote = colOf('note', 'comment', 'description');

  const genes = [];
  for (let i = gaHeaderIdx + 1; i < gaRows.length; i++) {
    const r = gaRows[i];
    const sheet = String(r[cSheet] ?? '').trim().toLowerCase();
    if (!sheet || sheet.startsWith('#')) continue;
    const i1 = Number(r[cI1] ?? 1);
    const i2 = Number(r[cI2] ?? 0);
    const vtype = normalizeVarType(sheet, r[cType]);
    const min = Number(r[cMin]);
    const max = Number(r[cMax]);
    if (!Number.isFinite(min) || !Number.isFinite(max)) continue;
    const useLogRaw = cLog !== undefined ? r[cLog] : false;
    const useLog = typeof useLogRaw === 'boolean' ? useLogRaw : /^(true|1|yes|\.true\.)$/i.test(String(useLogRaw ?? '').trim());
    const initRaw = cInit !== undefined ? r[cInit] : '';
    const initVal = initRaw !== '' && initRaw !== undefined && Number.isFinite(Number(initRaw)) ? Number(initRaw) : undefined;

    genes.push({
      id: genes.length + 1,
      name: `${sheet}_${vtype || 'VAL'}_${i1}_${i2}`,
      sheet,
      i1,
      i2,
      type: vtype,
      min,
      max,
      use_log: useLog,
      pmut: cPmut !== undefined && Number.isFinite(Number(r[cPmut])) ? Number(r[cPmut]) : gaSettings.mutation_rate,
      vmutmax: cVmut !== undefined && Number.isFinite(Number(r[cVmut])) ? Number(r[cVmut]) : 1.0,
      ivarpair: cPair !== undefined && Number.isFinite(Number(r[cPair])) ? Number(r[cPair]) : 0,
      init: initVal,
      note: cNote !== undefined ? String(r[cNote] ?? '') : '',
    });
  }

  return {
    sourceType: 'excel',
    sourceName: path.basename(fullPath, path.extname(fullPath)),
    baseDir,
    templateDeck,
    gpyroExe: gpyroExeRel,
    gaSettings,
    phiList,
    genes,
  };
}

/**
 * Apply a decoded vector of official-style GA genes (sprops, rxns, gprops, gyields, hgyields, hgrxns, ic, bc)
 * directly to a Gpyro input deck text, returning { deckText, appliedValues, icSummary, bcSummary }.
 */
export function applyGaGenesToDeck(baseDeckText, genes, geneValues, gaSettings = {}) {
  const nsspec = readNsspec(baseDeckText);
  const origRxns = extractNamelist(baseDeckText, 'GPYRO_RXNS');

  const blocks = {
    sprops: extractNamelist(baseDeckText, 'GPYRO_SPROPS'),
    rxns: origRxns,
    gprops: extractNamelist(baseDeckText, 'GPYRO_GPROPS'),
    gyields: extractNamelist(baseDeckText, 'GPYRO_GYIELDS'),
    hgyields: extractNamelist(baseDeckText, 'GPYRO_HGYIELDS'),
    hgrxns: extractNamelist(baseDeckText, 'GPYRO_HGRXNS'),
    ic: extractNamelist(baseDeckText, 'GPYRO_IC'),
    bc: extractNamelist(baseDeckText, 'GPYRO_ALLBC'),
  };

  const appliedValues = new Array(genes.length).fill(NaN);
  const icYi0ByLayer = new Map(); // icnum -> [{ geneIdx, species, rawVal }]
  const icCopyList = [];          // [{ geneIdx, dstLayer, srcLayer }]
  const gyieldsByRxn = new Map(); // irxn -> [{ geneIdx, igspec, val }]
  const bcNodeOps = [];           // applied in order so DT/DQE chains work cleanly!

  // Pass 1: Independent non-linked genes & collect ic/bc/gyields groups
  genes.forEach((g, idx) => {
    const val = geneValues[idx];
    const sheet = g.sheet;

    if (sheet === 'sprops') {
      if (g.i2 > 0 && val < 0) return; // Pass 2 linked ratio
      blocks.sprops = setKey1D(blocks.sprops, g.type, g.i1, val);
      if (gaSettings.isotropic_k && g.type === 'K0Z') {
        blocks.sprops = setKey1D(blocks.sprops, 'K0X', g.i1, val);
        blocks.sprops = setKey1D(blocks.sprops, 'K0Y', g.i1, val);
      }
      if (gaSettings.isotropic_perm && g.type === 'PERMZ') {
        blocks.sprops = setKey1D(blocks.sprops, 'PERMX', g.i1, val);
        blocks.sprops = setKey1D(blocks.sprops, 'PERMY', g.i1, val);
      }
      appliedValues[idx] = val;
    } else if (sheet === 'rxns') {
      if (gaSettings.freeze_rxns) {
        throw new Error(`Gene #${g.id} targets "rxns" while FREEZE_RXNS is enabled`);
      }
      if (g.i2 > 0 && val < 0) return;
      blocks.rxns = setKey1D(blocks.rxns, g.type, g.i1, val);
      appliedValues[idx] = val;
    } else if (sheet === 'hgrxns') {
      if (g.i2 > 0 && val < 0) return;
      blocks.hgrxns = setKey1D(blocks.hgrxns, g.type, g.i1, val);
      appliedValues[idx] = val;
    } else if (sheet === 'gprops') {
      if (g.type === 'CPG') {
        blocks.gprops = blocks.gprops.replace(/\bCPG\s*=\s*[^,\r\n/]+/i, `CPG = ${fmtVal(val)}`);
      } else {
        blocks.gprops = setKey1D(blocks.gprops, g.type, g.i1, val);
      }
      appliedValues[idx] = val;
    } else if (sheet === 'gyields') {
      if (!gyieldsByRxn.has(g.i2)) gyieldsByRxn.set(g.i2, []);
      gyieldsByRxn.get(g.i2).push({ geneIdx: idx, igspec: g.i1, val: Math.max(0, val) });
    } else if (sheet === 'hgyields') {
      blocks.hgyields = setKey2D(blocks.hgyields, 'HGYIELDS', g.i1, g.i2, val);
      appliedValues[idx] = val;
    } else if (sheet === 'ic') {
      if (g.type === 'YI0') {
        if (!icYi0ByLayer.has(g.i1)) icYi0ByLayer.set(g.i1, []);
        icYi0ByLayer.get(g.i1).push({ geneIdx: idx, species: g.i2, rawVal: Math.max(0, val) });
      } else if (g.type === 'YI0_COPY') {
        icCopyList.push({ geneIdx: idx, dstLayer: g.i1, srcLayer: g.i2 });
      } else if (g.type === 'TMP_INITIAL') {
        blocks.ic = setKey1D(blocks.ic, 'TMP_INITIAL', g.i1, val);
        blocks.ic = setKey1D(blocks.ic, 'TMPG_INITIAL', g.i1, val);
        appliedValues[idx] = val;
      } else {
        throw new Error(`Unsupported ic VAR_TYPE "${g.type}" (supported: YI0, YI0_COPY, TMP_INITIAL)`);
      }
    } else if (sheet === 'bc') {
      bcNodeOps.push({ g, idx, val });
    } else {
      throw new Error(`Unsupported SHEET_NAME "${sheet}" in gene #${g.id}`);
    }
  });

  // Pass 2: Linked negative-ratio genes for sprops / rxns / hgrxns (100% official convention)
  genes.forEach((g, idx) => {
    const val = geneValues[idx];
    if (!(g.i2 > 0 && val < 0)) return;
    if (g.sheet === 'sprops') {
      const refVal = getKey1D(blocks.sprops, g.type, g.i2);
      const eff = Math.abs(val) * refVal;
      blocks.sprops = setKey1D(blocks.sprops, g.type, g.i1, eff);
      if (gaSettings.isotropic_k && g.type === 'K0Z') {
        blocks.sprops = setKey1D(blocks.sprops, 'K0X', g.i1, eff);
        blocks.sprops = setKey1D(blocks.sprops, 'K0Y', g.i1, eff);
      }
      if (gaSettings.isotropic_perm && g.type === 'PERMZ') {
        blocks.sprops = setKey1D(blocks.sprops, 'PERMX', g.i1, eff);
        blocks.sprops = setKey1D(blocks.sprops, 'PERMY', g.i1, eff);
      }
      appliedValues[idx] = eff;
    } else if (g.sheet === 'rxns') {
      const refVal = getKey1D(blocks.rxns, g.type, g.i2);
      const eff = Math.abs(val) * refVal;
      blocks.rxns = setKey1D(blocks.rxns, g.type, g.i1, eff);
      appliedValues[idx] = eff;
    } else if (g.sheet === 'hgrxns') {
      const refVal = getKey1D(blocks.hgrxns, g.type, g.i2);
      const eff = Math.abs(val) * refVal;
      blocks.hgrxns = setKey1D(blocks.hgrxns, g.type, g.i1, eff);
      appliedValues[idx] = eff;
    }
  });

  // Pass 3: GYIELDS normalization per reaction (when multiple gas species are optimized for one rxn)
  for (const [irxn, list] of gyieldsByRxn.entries()) {
    const s = list.reduce((acc, it) => acc + it.val, 0);
    for (const it of list) {
      const norm = list.length > 1 && s > 1e-12 ? it.val / s : it.val;
      blocks.gyields = setKey2D(blocks.gyields, 'GYIELDS', it.igspec, irxn, norm);
      appliedValues[it.geneIdx] = norm;
    }
  }

  // Pass 4: IC YI0 normalization per layer (ICNUM)
  const icSummary = {};
  for (const [icnum, entries] of icYi0ByLayer.entries()) {
    const curRow = [];
    for (let sp = 1; sp <= nsspec; sp++) {
      const v = getKey2D(blocks.ic, 'YI0', icnum, sp);
      curRow.push(Number.isFinite(v) ? Math.max(0, v) : 0);
    }

    const optSet = new Set(entries.map((e) => e.species));
    if (entries.length === 1) {
      // Single YI0 gene in this layer: set exact value and proportionally rescale remaining species
      const e = entries[0];
      const v = clamp(e.rawVal, 0, 1);
      const otherSum = curRow.reduce((acc, x, j) => (j + 1 === e.species ? acc : acc + x), 0);
      const newRow = curRow.map((x, j) => {
        if (j + 1 === e.species) return v;
        return otherSum > 1e-12 ? x * ((1.0 - v) / otherSum) : 0;
      });
      const tot = newRow.reduce((a, b) => a + b, 0);
      if (Math.abs(tot - 1.0) > 1e-6) {
        throw new Error(`IC layer ${icnum} single-gene YI0 cannot sum to 1 (no other non-zero species)`);
      }
      newRow[e.species - 1] += 1.0 - tot;
      for (let sp = 1; sp <= nsspec; sp++) {
        blocks.ic = setKey2D(blocks.ic, 'YI0', icnum, sp, newRow[sp - 1]);
      }
      appliedValues[e.geneIdx] = newRow[e.species - 1];
      icSummary[icnum] = newRow;
    } else {
      // Multiple YI0 genes in this layer: keep non-gene species fixed, normalize gene species to fill remaining mass
      let fixedSum = 0;
      for (let sp = 1; sp <= nsspec; sp++) {
        if (!optSet.has(sp)) fixedSum += curRow[sp - 1];
      }
      if (fixedSum > 1.0 + 1e-9) {
        throw new Error(`IC layer ${icnum} fixed non-gene YI0 sum exceeds 1.0 (${fixedSum})`);
      }
      const remain = Math.max(0, 1.0 - fixedSum);
      const rawSum = entries.reduce((acc, e) => acc + Math.max(1e-12, e.rawVal), 0);
      const newRow = [...curRow];
      for (const e of entries) {
        const w = (Math.max(1e-12, e.rawVal) / rawSum) * remain;
        newRow[e.species - 1] = w;
        appliedValues[e.geneIdx] = w;
      }
      // Rounding compensation on dominant optimized species
      const tot = newRow.reduce((a, b) => a + b, 0);
      let maxSp = entries[0].species;
      for (const e of entries) if (newRow[e.species - 1] > newRow[maxSp - 1]) maxSp = e.species;
      newRow[maxSp - 1] += 1.0 - tot;
      for (const e of entries) appliedValues[e.geneIdx] = newRow[e.species - 1];
      for (let sp = 1; sp <= nsspec; sp++) {
        blocks.ic = setKey2D(blocks.ic, 'YI0', icnum, sp, newRow[sp - 1]);
      }
      icSummary[icnum] = newRow;
    }
  }

  // Pass 5: IC YI0_COPY (tie one layer's full YI0 vector to another layer)
  for (const cp of icCopyList) {
    const copied = [];
    for (let sp = 1; sp <= nsspec; sp++) {
      const v = getKey2D(blocks.ic, 'YI0', cp.srcLayer, sp);
      const safeV = Number.isFinite(v) ? v : 0;
      blocks.ic = setKey2D(blocks.ic, 'YI0', cp.dstLayer, sp, safeV);
      copied.push(safeV);
    }
    appliedValues[cp.geneIdx] = cp.srcLayer;
    icSummary[cp.dstLayer] = copied;
  }

  // Pass 6: BC q(t) & convective heat-transfer optimization (QE, DQE, T, DT, HC, TINF, HM)
  const bcSummary = [];
  for (const { g, idx, val } of bcNodeOps) {
    const t = g.type;
    if (t === 'QE') {
      const eff = (g.i2 > 0 && val < 0) ? Math.abs(val) * getKey1D(blocks.bc, 'QE', g.i2) : val;
      blocks.bc = setKey1D(blocks.bc, 'QE', g.i1, eff);
      appliedValues[idx] = eff;
    } else if (t === 'DQE') {
      if (g.i2 <= 0) throw new Error(`BC gene #${g.id} with type DQE requires Index 2 (reference row IBC) > 0`);
      const refQ = getKey1D(blocks.bc, 'QE', g.i2);
      const eff = refQ + val;
      blocks.bc = setKey1D(blocks.bc, 'QE', g.i1, eff);
      appliedValues[idx] = eff;
    } else if (t === 'T') {
      const eff = (g.i2 > 0 && val < 0) ? Math.abs(val) * getKey1D(blocks.bc, 'T', g.i2) : val;
      blocks.bc = setKey1D(blocks.bc, 'T', g.i1, eff);
      appliedValues[idx] = eff;
    } else if (t === 'DT') {
      if (g.i2 <= 0) throw new Error(`BC gene #${g.id} with type DT requires Index 2 (previous row IBC) > 0`);
      const refT = getKey1D(blocks.bc, 'T', g.i2);
      const eff = refT + Math.max(0.05, val);
      blocks.bc = setKey1D(blocks.bc, 'T', g.i1, eff);
      appliedValues[idx] = eff;
    } else if (t === 'HC') {
      const eff = (g.i2 > 0 && val < 0) ? Math.abs(val) * getKey1D(blocks.bc, 'HC', g.i2) : val;
      blocks.bc = setKey1D(blocks.bc, 'HC', g.i1, eff);
      const oldHcg = getKey1D(blocks.bc, 'HCG', g.i1);
      if (Number.isFinite(oldHcg) && oldHcg > 0) {
        blocks.bc = setKey1D(blocks.bc, 'HCG', g.i1, eff);
      }
      appliedValues[idx] = eff;
    } else if (t === 'TINF' || t === 'HM') {
      blocks.bc = setKey1D(blocks.bc, t, g.i1, val);
      appliedValues[idx] = val;
    } else {
      throw new Error(`Unsupported bc VAR_TYPE "${t}" (supported: QE, DQE, T, DT, HC, TINF, HM)`);
    }
  }

  // Enforce strict time monotonicity within each SURF_IDX group in &GPYRO_ALLBC
  const nSurf = Number(parseScalar(blocks.bc, 'NSURF_IDX', 0));
  const lastTimeBySurf = new Map();
  for (let ibc = 1; ibc <= nSurf; ibc++) {
    const sIdx = Number(getKey1D(blocks.bc, 'SURF_IDX', ibc));
    let tVal = getKey1D(blocks.bc, 'T', ibc);
    const qVal = getKey1D(blocks.bc, 'QE', ibc);
    const hcVal = getKey1D(blocks.bc, 'HC', ibc);
    if (lastTimeBySurf.has(sIdx) && tVal <= lastTimeBySurf.get(sIdx)) {
      tVal = lastTimeBySurf.get(sIdx) + 0.05;
      blocks.bc = setKey1D(blocks.bc, 'T', ibc, tVal);
    }
    lastTimeBySurf.set(sIdx, tVal);
    bcSummary.push({ ibc, surfIdx: sIdx, t: tVal, qe: qVal, hc: hcVal });
  }

  let outDeck = baseDeckText;
  outDeck = replaceNamelist(outDeck, 'GPYRO_SPROPS', blocks.sprops);
  outDeck = replaceNamelist(outDeck, 'GPYRO_RXNS', blocks.rxns);
  outDeck = replaceNamelist(outDeck, 'GPYRO_GPROPS', blocks.gprops);
  outDeck = replaceNamelist(outDeck, 'GPYRO_GYIELDS', blocks.gyields);
  outDeck = replaceNamelist(outDeck, 'GPYRO_HGYIELDS', blocks.hgyields);
  outDeck = replaceNamelist(outDeck, 'GPYRO_HGRXNS', blocks.hgrxns);
  outDeck = replaceNamelist(outDeck, 'GPYRO_IC', blocks.ic);
  outDeck = replaceNamelist(outDeck, 'GPYRO_ALLBC', blocks.bc);

  if (gaSettings.freeze_rxns && extractNamelist(outDeck, 'GPYRO_RXNS') !== origRxns) {
    throw new Error('FREEZE_RXNS violated: &GPYRO_RXNS block changed');
  }

  return { deckText: outDeck, appliedValues, icSummary, bcSummary };
}

function gpyroChannelFitness(obs, sim, phiWeight, epsFrac, fitExp = 2) {
  if (!obs.length || phiWeight <= 0) return 0;
  const maxAbs = Math.max(1e-9, ...obs.map((v) => Math.abs(v)));
  const eps = Math.max(1e-9, epsFrac * maxAbs);
  let acc = 0;
  for (let i = 0; i < obs.length; i++) {
    acc += Math.pow(eps / (eps + Math.abs(sim[i] - obs[i])), fitExp);
  }
  return 100.0 * phiWeight * (acc / obs.length);
}

/**
 * Run GA optimization on an official-style problem loaded from --deck or --excel.
 */
export async function runSheetGaOptimization({
  problem,
  gpyroExeOverride,
  outDir,
  workDir,
  popOverride,
  gensOverride,
  seedOverride,
  concurrencyOverride,
  evalOnly = false,
}) {
  const gs = problem.gaSettings;
  const rawExe = gpyroExeOverride || problem.gpyroExe || 'gpyro.exe';
  const gpyroExe = path.isAbsolute(rawExe) ? rawExe : (fs.existsSync(path.resolve(problem.baseDir, rawExe)) ? path.resolve(problem.baseDir, rawExe) : rawExe);

  const baseDeck = ensureOutputProbes(problem.templateDeck, problem.phiList);
  const casename = readCasename(baseDeck);
  const caseIds = [...new Set(problem.phiList.map((p) => p.icase))].sort((a, b) => a - b);
  if (!caseIds.length) caseIds.push(1);

  const genes = problem.genes;
  const popSize = Number(popOverride || gs.population_size || 24);
  const nGens = Number(gensOverride || gs.generations || 20);
  const eliteCount = Math.max(1, Math.min(popSize - 1, Number(gs.elitism ?? 2)));
  const crossoverRate = Number(gs.crossover_rate ?? 0.85);
  const mutSigma = Number(gs.mutation_sigma ?? 0.12);
  const tournamentK = Math.max(2, Number(gs.tournament_size ?? 3));
  const concurrency = Number(concurrencyOverride || gs.concurrency || 4);
  const timeoutMs = Number(gs.timeout_ms || 180000);
  const fitExp = Number(gs.fit_exponent || 2);
  const rng = createRng(Number(seedOverride ?? gs.seed ?? 42));

  const decodeGene = (g, u) => {
    const uc = clamp(u, 0, 1);
    if (g.use_log) {
      // Official Gpyro convention: when USE_LOG = .TRUE., MINVAL and MAXVAL are log10 bounds!
      return Math.pow(10, g.min + uc * (g.max - g.min));
    }
    return g.min + uc * (g.max - g.min);
  };

  const encodeGene = (g, val) => {
    if (val === undefined || !Number.isFinite(val)) return 0.5;
    if (g.use_log) {
      const lv = Math.log10(Math.max(1e-30, val));
      return clamp((lv - g.min) / Math.max(1e-12, g.max - g.min), 0, 1);
    }
    return clamp((val - g.min) / Math.max(1e-12, g.max - g.min), 0, 1);
  };

  const evaluateChrom = async (chrom, slotId) => {
    const rawVals = genes.map((g, i) => decodeGene(g, chrom[i]));
    try {
      const built = applyGaGenesToDeck(baseDeck, genes, rawVals, gs);
      const caseMap = await runGpyroDeck({
        gpyroExe,
        workDir: path.join(workDir, `slot_${slotId}`),
        deckText: built.deckText,
        casename,
        caseIds,
        timeoutMs,
      });

      let totalFit = 0;
      const phiStats = [];
      for (const p of problem.phiList) {
        const rows = caseMap.get(p.icase);
        const pts = p.expData.filter((d) => d.t >= p.tmin - 1e-9 && d.t <= p.tstop + 1e-9);
        if (!pts.length) {
          phiStats.push({ iphi: p.iphi, icase: p.icase, ctype: p.ctype, fitness: 0, rmse: NaN, r2: NaN });
          continue;
        }
        let obs = pts.map((d) => d.y);
        let sim;
        if (p.ctype === 'TMP') {
          sim = pts.map((d) => rows.interpTempAt(d.t, p.zt * 1000.0));
        } else if (p.ctype === 'CML') {
          const simRaw = pts.map((d) => interpTime(rows, d.t, 'cml'));
          if (p.relativeCml) {
            obs = obs.map((v) => v - obs[0]);
            sim = simRaw.map((v) => v - simRaw[0]);
          } else {
            sim = simRaw;
          }
        } else if (p.ctype === 'MLR') {
          sim = pts.map((d) => interpTime(rows, d.t, 'mlr'));
        } else if (p.ctype === 'DLT') {
          sim = pts.map((d) => interpTime(rows, d.t, 'dlt'));
        } else {
          throw new Error(`Unsupported GA_PHI CTYPE "${p.ctype}"`);
        }

        const err = sim.map((v, k) => v - obs[k]);
        const fit = gpyroChannelFitness(obs, sim, p.phi, p.eps, fitExp);
        totalFit += fit;
        phiStats.push({
          iphi: p.iphi,
          icase: p.icase,
          ctype: p.ctype,
          fitness: fit,
          rmse: rms(err),
          r2: calcR2(err, obs),
          massGap: calcMassGap(rows),
        });
      }

      return {
        chrom,
        rawVals,
        appliedValues: built.appliedValues,
        deckText: built.deckText,
        icSummary: built.icSummary,
        bcSummary: built.bcSummary,
        fitness: totalFit,
        converged: true,
        phiStats,
      };
    } catch {
      return { chrom, rawVals, appliedValues: rawVals, fitness: 0, converged: false, phiStats: [] };
    }
  };

  fs.mkdirSync(outDir, { recursive: true });
  const initChrom = genes.map((g) => encodeGene(g, g.init));

  if (evalOnly || !genes.length) {
    const res = await evaluateChrom(initChrom, 0);
    if (!res.converged) throw new Error('Evaluation run failed to converge');
    exportSheetResults(outDir, problem, res, [{ gen: 0, bestFitness: res.fitness, meanFitness: res.fitness, phiStats: res.phiStats }]);
    return res;
  }

  let pop = [initChrom];
  const localSeeds = Math.min(Math.floor(popSize * 0.3), popSize - 1);
  for (let i = 0; i < localSeeds; i++) {
    pop.push(initChrom.map((u) => clamp(u + randNormal(rng) * 0.15, 0, 1)));
  }
  while (pop.length < popSize) pop.push(genes.map(() => rng()));

  const tournamentPick = (arr) => {
    let best = arr[Math.floor(rng() * arr.length)];
    for (let k = 1; k < tournamentK; k++) {
      const cand = arr[Math.floor(rng() * arr.length)];
      if (cand.fitness > best.fitness) best = cand;
    }
    return best.chrom;
  };

  const t0 = Date.now();
  const history = [];
  let globalBest = null;

  for (let gen = 1; gen <= nGens; gen++) {
    const evaluated = await runPool(pop.map((c) => (slot) => evaluateChrom(c, slot)), concurrency);
    evaluated.sort((a, b) => b.fitness - a.fitness);

    const best = evaluated[0];
    const valid = evaluated.filter((e) => e.converged);
    const meanFit = valid.length ? sum(valid.map((e) => e.fitness)) / valid.length : 0;
    const nFail = evaluated.length - valid.length;
    if (!globalBest || best.fitness > globalBest.fitness) globalBest = best;

    const elapsed = Math.round((Date.now() - t0) / 1000);
    const chStr = best.phiStats.map((s) => (
      `C${s.icase}-${s.ctype}=${Number.isFinite(s.rmse) ? s.rmse.toFixed(2) : 'NA'}`
    )).join(' ');
    console.log(
      `[Gen ${String(gen).padStart(2, '0')}/${nGens}] ${elapsed}s | ` +
      `bestFit=${best.fitness.toFixed(2)} meanFit=${meanFit.toFixed(2)} fail=${nFail} | ${chStr}`
    );

    history.push({
      gen,
      elapsed,
      bestFitness: best.fitness,
      meanFitness: meanFit,
      failedCount: nFail,
      appliedValues: best.appliedValues,
      phiStats: best.phiStats,
    });
    fs.writeFileSync(path.join(outDir, 'ga_history.json'), JSON.stringify(history, null, 2));

    if (gen === nGens) break;

    const nextPop = [];
    for (let e = 0; e < eliteCount; e++) nextPop.push([...evaluated[e].chrom]);
    const sigmaNow = mutSigma * (1.0 - 0.65 * (gen / nGens));

    while (nextPop.length < popSize) {
      const p1 = tournamentPick(evaluated);
      const p2 = tournamentPick(evaluated);
      let child = rng() < crossoverRate
        ? p1.map((u1, i) => {
          const lo = Math.min(u1, p2[i]);
          const hi = Math.max(u1, p2[i]);
          const span = hi - lo;
          return clamp(lo - 0.25 * span + rng() * (1.5 * span), 0, 1);
        })
        : [...p1];
      for (let i = 0; i < child.length; i++) {
        if (rng() < genes[i].pmut) {
          child[i] = clamp(child[i] + randNormal(rng) * sigmaNow * genes[i].vmutmax, 0, 1);
        }
      }
      nextPop.push(child);
    }
    pop = nextPop;
  }

  exportSheetResults(outDir, problem, globalBest, history);
  return globalBest;
}

function exportSheetResults(outDir, problem, best, history) {
  fs.writeFileSync(path.join(outDir, 'gpyro_best.data'), best.deckText, 'ascii');
  fs.writeFileSync(path.join(outDir, 'ga_history.json'), JSON.stringify(history, null, 2));

  const geneHeader = ['GENE', 'Sheet name', 'Index 1', 'Index 2', 'Type', 'Min val', 'Max val', 'Use log', 'Raw Gene', 'Applied Value'];
  const geneRows = problem.genes.map((g, i) => [
    g.id, g.sheet, g.i1, g.i2, g.type, g.min, g.max, g.use_log ? 'TRUE' : 'FALSE',
    Number(best.rawVals[i].toPrecision(8)),
    Number(best.appliedValues[i].toPrecision(8)),
  ]);
  fs.writeFileSync(
    path.join(outDir, 'best_genes.csv'),
    [geneHeader, ...geneRows].map((r) => r.join(',')).join('\n') + '\n'
  );

  const phiHeader = ['IPHI', 'ICASE', 'CTYPE', 'Fitness', 'RMSE', 'R2', 'MassGap'];
  const phiRows = best.phiStats.map((s) => [
    s.iphi, s.icase, s.ctype,
    Number(s.fitness.toFixed(4)),
    Number.isFinite(s.rmse) ? Number(s.rmse.toFixed(4)) : '',
    Number.isFinite(s.r2) ? Number(s.r2.toFixed(5)) : '',
    Number.isFinite(s.massGap) ? Number(s.massGap.toFixed(4)) : '',
  ]);
  fs.writeFileSync(
    path.join(outDir, 'metrics.csv'),
    [phiHeader, ...phiRows].map((r) => r.join(',')).join('\n') + '\n'
  );

  // Also export an Excel (.xlsx) summary workbook so users can inspect optimal genes/IC/BC directly in Excel!
  const icRows = [['ICNUM (Layer)', 'Sum(YI0)', ...Array.from({ length: readNsspec(best.deckText) }, (_, j) => `YI0(*,${j + 1})`)]];
  for (const [layer, vec] of Object.entries(best.icSummary || {})) {
    icRows.push([Number(layer), Number(vec.reduce((a, b) => a + b, 0).toFixed(6)), ...vec.map((v) => Number(v.toFixed(6)))]);
  }
  const bcRows = [['IBC (Row)', 'SURF_IDX', 'T (s)', 'QE (W/m2)', 'HC (W/m2-K)'], ...(best.bcSummary || []).map((b) => [b.ibc, b.surfIdx, b.t, b.qe, b.hc])];

  writeXlsx(path.join(outDir, 'Gpyro_GA_Best.xlsx'), [
    {
      name: 'best_genes',
      rows: [geneHeader, ...geneRows],
      headerRows: [0],
      colWidths: [8, 12, 10, 10, 14, 12, 12, 10, 16, 16],
    },
    {
      name: 'best_ic_YI0',
      rows: icRows,
      headerRows: [0],
      colWidths: [14, 12, 12, 12, 12, 12, 12, 12],
    },
    {
      name: 'best_bc_qt',
      rows: bcRows,
      headerRows: [0],
      colWidths: [12, 10, 12, 14, 14],
    },
    {
      name: 'metrics',
      rows: [phiHeader, ...phiRows],
      headerRows: [0],
      colWidths: [8, 8, 10, 12, 12, 12, 12],
    },
  ]);
}
