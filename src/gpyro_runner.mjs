/**
 * gpyro_runner.mjs
 *
 * Cross-platform Gpyro execution engine, parallel worker pool,
 * header-aware *_summary_01_XXXX.csv parser (single-case & multi-case),
 * official exp_XX_YY.csv + standard CSV loader, and mass-conservation diagnostics.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

/**
 * Load experimental data from either:
 *   - Standard 2-column CSV with header (e.g. "t,TMP_C\n0,26.85\n...")
 *   - Official Gpyro exp_XX_YY.csv (line 1 = point count integer, followed by "t,val" rows)
 */
export function loadExpCsv(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i].trim().split(',');
    if (parts.length < 2) continue;
    const t = parseFloat(parts[0]);
    const y = parseFloat(parts[1]);
    if (Number.isFinite(t) && Number.isFinite(y)) out.push({ t, y });
  }
  return out;
}

/**
 * Parse Gpyro's <casename>_summary_01_<000k>.csv automatically from its header row.
 * Exposes time-series rows with:
 *   - t, tmp (interpolated at sensorDepthMm), tsurf, mass, cml, mlr, dlt (thickness), tempAt(zMm)
 */
export function parseGpyroSummary(csvPath, sensorDepthMm = 0.0) {
  const lines = fs.readFileSync(csvPath, 'utf8').trim().split(/\r?\n/);
  if (lines.length < 2) {
    throw new Error(`Empty Gpyro summary file: ${csvPath}`);
  }

  const headers = lines[0].split(',').map((h) => h.trim()).filter((h) => h.length > 0);
  const tempCols = [];
  let totalMassCol = -1;
  let mlrCol = -1;
  let thicknessCol = -1;

  for (let c = 1; c < headers.length; c++) {
    const h = headers[c];
    const mTemp = h.match(/TEMPERATURE\(\s*([+-]?\d*\.?\d+(?:[eEdD][+-]?\d+)?)/i);
    if (mTemp) {
      const zMeters = parseFloat(mTemp[1].replace(/[dD]/g, 'e'));
      tempCols.push({ colIdx: c, zMm: zMeters * 1000.0 });
      continue;
    }
    if (totalMassCol === -1 && /TOTAL_MASS\(/i.test(h)) {
      totalMassCol = c;
      continue;
    }
    if (mlrCol === -1 && /MLR\(/i.test(h)) {
      mlrCol = c;
      continue;
    }
    if (thicknessCol === -1 && /THICKNESS\(/i.test(h)) {
      thicknessCol = c;
    }
  }
  tempCols.sort((a, b) => a.zMm - b.zMm);

  const interpDepthFromVals = (vals, depthMm) => {
    if (!tempCols.length) return NaN;
    if (tempCols.length === 1 || depthMm <= tempCols[0].zMm) {
      return vals[tempCols[0].colIdx];
    }
    const last = tempCols.length - 1;
    if (depthMm >= tempCols[last].zMm) {
      return vals[tempCols[last].colIdx];
    }
    for (let i = 0; i < last; i++) {
      const z0 = tempCols[i].zMm;
      const z1 = tempCols[i + 1].zMm;
      if (depthMm >= z0 && depthMm <= z1) {
        const w = (depthMm - z0) / Math.max(1e-12, z1 - z0);
        return vals[tempCols[i].colIdx] + w * (vals[tempCols[i + 1].colIdx] - vals[tempCols[i].colIdx]);
      }
    }
    return vals[tempCols[0].colIdx];
  };

  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = lines[i].trim().split(',').map((s) => parseFloat(s.trim()));
    if (!Number.isFinite(vals[0])) continue;
    rows.push({
      t: vals[0],
      tmp: interpDepthFromVals(vals, sensorDepthMm),
      tsurf: tempCols.length ? vals[tempCols[0].colIdx] : NaN,
      mass: totalMassCol >= 0 ? vals[totalMassCol] : NaN,
      mlr: mlrCol >= 0 ? vals[mlrCol] : NaN,
      dlt: thicknessCol >= 0 ? vals[thicknessCol] : NaN,
      _vals: vals,
    });
  }

  if (!rows.length) {
    throw new Error(`No numeric rows found in ${csvPath}`);
  }
  const m0 = rows[0].mass;
  for (const r of rows) {
    r.cml = Number.isFinite(m0) && Number.isFinite(r.mass) ? m0 - r.mass : NaN;
  }
  rows.interpTempAt = (t, depthMm) => {
    const valAtRow = (r) => interpDepthFromVals(r._vals, depthMm);
    if (t <= rows[0].t) return valAtRow(rows[0]);
    const last = rows[rows.length - 1];
    if (t >= last.t) return valAtRow(last);
    let lo = 0;
    let hi = rows.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (rows[mid].t <= t) lo = mid;
      else hi = mid;
    }
    const dt = rows[hi].t - rows[lo].t;
    const w = dt > 1e-12 ? (t - rows[lo].t) / dt : 0;
    return valAtRow(rows[lo]) + w * (valAtRow(rows[hi]) - valAtRow(rows[lo]));
  };
  return rows;
}

export function interpTime(rows, t, field) {
  if (t <= rows[0].t) return rows[0][field];
  const last = rows[rows.length - 1];
  if (t >= last.t) return last[field];
  let lo = 0;
  let hi = rows.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const dt = rows[hi].t - rows[lo].t;
  const w = dt > 1e-12 ? (t - rows[lo].t) / dt : 0;
  return rows[lo][field] + w * (rows[hi][field] - rows[lo][field]);
}

export function calcMassGap(rows, tStart = 0, tEnd = Infinity) {
  const pts = rows.filter((r) => r.t >= tStart - 1e-6 && r.t <= tEnd + 1e-6);
  if (pts.length < 2) return NaN;
  let integ = 0;
  for (let i = 1; i < pts.length; i++) {
    integ += 0.5 * (pts[i - 1].mlr + pts[i].mlr) * (pts[i].t - pts[i - 1].t);
  }
  const dCml = pts[pts.length - 1].cml - pts[0].cml;
  return integ - dCml;
}

/**
 * Run Gpyro on a single-case or multi-case deck and return a Map<caseNum (1-based), rows>.
 */
export function runGpyroDeck({
  gpyroExe,
  workDir,
  deckText,
  casename = 'gpyro',
  caseIds = [1],
  sensorDepthMm = 0.0,
  timeoutMs = 180000,
}) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'gpyro.data'), deckText, 'ascii');

    for (const cid of caseIds) {
      const fp = path.join(workDir, `${casename}_summary_01_${String(cid).padStart(4, '0')}.csv`);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }

    const child = spawn(gpyroExe, ['gpyro.data'], {
      cwd: workDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let logBuf = '';
    child.stdout.on('data', (d) => { logBuf += d.toString(); });
    child.stderr.on('data', (d) => { logBuf += d.toString(); });

    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`Gpyro timeout (${timeoutMs} ms) in ${workDir}`));
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Failed to launch "${gpyroExe}": ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || !logBuf.includes('End of simulation reached successfully')) {
        const tail = logBuf.trim().split(/\r?\n/).slice(-6).join(' | ');
        return reject(new Error(`Gpyro failed (exit=${code}) in ${workDir}: ${tail}`));
      }
      try {
        const resultMap = new Map();
        for (const cid of caseIds) {
          const fp = path.join(workDir, `${casename}_summary_01_${String(cid).padStart(4, '0')}.csv`);
          if (!fs.existsSync(fp)) {
            return reject(new Error(`Expected summary file not found: ${fp}`));
          }
          resultMap.set(cid, parseGpyroSummary(fp, sensorDepthMm));
        }
        resolve(resultMap);
      } catch (err) {
        reject(err);
      }
    });
  });
}

export async function runGpyroCase(opts) {
  const map = await runGpyroDeck({ ...opts, caseIds: [1] });
  return map.get(1);
}

export async function runPool(tasks, concurrency = 4) {
  const results = new Array(tasks.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, tasks.length));

  async function worker(slotId) {
    while (cursor < tasks.length) {
      const idx = cursor++;
      results[idx] = await tasks[idx](slotId);
    }
  }
  await Promise.all(Array.from({ length: workerCount }, (_, slotId) => worker(slotId)));
  return results;
}
