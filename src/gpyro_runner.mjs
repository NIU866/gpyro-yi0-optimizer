/**
 * gpyro_runner.mjs
 *
 * Cross-platform Gpyro execution engine, parallel worker pool,
 * header-aware *_summary_01_0001.csv parser, and mass-conservation diagnostics.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export function loadExpCsv(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].trim().split(',');
    if (parts.length < 2) continue;
    const t = parseFloat(parts[0]);
    const y = parseFloat(parts[1]);
    if (Number.isFinite(t) && Number.isFinite(y)) out.push({ t, y });
  }
  return out;
}

/**
 * Parse Gpyro's <casename>_summary_01_0001.csv automatically from its header row.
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
    }
  }
  tempCols.sort((a, b) => a.zMm - b.zMm);

  const interpDepth = (vals) => {
    if (!tempCols.length) return NaN;
    if (tempCols.length === 1 || sensorDepthMm <= tempCols[0].zMm) {
      return vals[tempCols[0].colIdx];
    }
    const last = tempCols.length - 1;
    if (sensorDepthMm >= tempCols[last].zMm) {
      return vals[tempCols[last].colIdx];
    }
    for (let i = 0; i < last; i++) {
      const z0 = tempCols[i].zMm;
      const z1 = tempCols[i + 1].zMm;
      if (sensorDepthMm >= z0 && sensorDepthMm <= z1) {
        const w = (sensorDepthMm - z0) / Math.max(1e-12, z1 - z0);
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
      tmp: interpDepth(vals),
      tsurf: tempCols.length ? vals[tempCols[0].colIdx] : NaN,
      mass: totalMassCol >= 0 ? vals[totalMassCol] : NaN,
      mlr: mlrCol >= 0 ? vals[mlrCol] : NaN,
    });
  }

  if (!rows.length) {
    throw new Error(`No numeric rows found in ${csvPath}`);
  }
  const m0 = rows[0].mass;
  for (const r of rows) {
    r.cml = Number.isFinite(m0) && Number.isFinite(r.mass) ? m0 - r.mass : NaN;
  }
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

export function runGpyroCase({
  gpyroExe,
  workDir,
  deckText,
  casename = 'gpyro',
  sensorDepthMm = 0.0,
  timeoutMs = 180000,
}) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'gpyro.data'), deckText, 'ascii');

    const summaryPath = path.join(workDir, `${casename}_summary_01_0001.csv`);
    if (fs.existsSync(summaryPath)) fs.unlinkSync(summaryPath);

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
      if (!fs.existsSync(summaryPath)) {
        return reject(new Error(`Expected summary file not found: ${summaryPath}`));
      }
      try {
        resolve(parseGpyroSummary(summaryPath, sensorDepthMm));
      } catch (err) {
        reject(err);
      }
    });
  });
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
