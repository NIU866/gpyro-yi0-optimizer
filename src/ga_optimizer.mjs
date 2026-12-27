/**
 * ga_optimizer.mjs
 *
 * Real-coded Genetic Algorithm (GA) optimizer coupled with Gpyro forward solver.
 * Brings &GPYRO_IC (YI0), &GPYRO_SPROPS, and &GPYRO_ALLBC under one unified GA framework
 * with Gpyro-compatible fitness evaluation:
 *
 *   phi_k = sum_i [ w_k / ( (eps_k * max|y_exp|) + |y_sim,i - y_exp,i| ) ] / N_k
 *   Fitness = sum_k phi_k   (higher is better)
 *
 * Features:
 *   - Deterministic seeded PRNG for reproducible GA runs
 *   - Elitism + tournament selection + BLX-alpha crossover + adaptive mutation
 *   - Parallel population evaluation via worker pool
 *   - Automatically handles failed/non-converged individuals (fitness = 0)
 *   - Exports best_params.json, ga_history.json, metrics.csv, and decks/<case>_best.data
 */
import fs from 'node:fs';
import path from 'node:path';
import { clamp, buildCaseDeck } from './deck_builder.mjs';
import { loadExpCsv, runGpyroCase, runPool, interpTime, calcMassGap } from './gpyro_runner.mjs';

const sum = (arr) => arr.reduce((s, v) => s + v, 0);
const rms = (arr) => (arr.length ? Math.sqrt(sum(arr.map((v) => v * v)) / arr.length) : NaN);

function calcR2(err, obs) {
  if (!obs.length) return NaN;
  const mean = sum(obs) / obs.length;
  const ssTot = sum(obs.map((v) => (v - mean) ** 2));
  if (ssTot < 1e-12) return NaN;
  return 1.0 - sum(err.map((v) => v * v)) / ssTot;
}

/**
 * Simple reproducible Mulberry32 PRNG.
 */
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

export function loadCases(config, baseDir) {
  return config.cases.map((c) => {
    const exp = {};
    for (const ch of ['TMP', 'CML', 'MLR']) {
      const relPath = c.exp && c.exp[ch];
      if (relPath) {
        exp[ch] = loadExpCsv(path.resolve(baseDir, relPath));
      }
    }
    const maxExpT = Math.max(
      0,
      ...(exp.TMP ? [exp.TMP[exp.TMP.length - 1].t] : []),
      ...(exp.CML ? [exp.CML[exp.CML.length - 1].t] : []),
      ...(exp.MLR ? [exp.MLR[exp.MLR.length - 1].t] : [])
    );
    return {
      ...c,
      t_stop_s: c.t_stop_s ?? (maxExpT + 2.0),
      expData: exp,
    };
  });
}

/**
 * Gpyro-style normalized fitness contribution for one channel (higher is better).
 */
function gpyroChannelFitness(obs, sim, phiWeight, epsFrac) {
  if (!obs.length || phiWeight <= 0) return 0;
  const maxAbs = Math.max(1e-9, ...obs.map((v) => Math.abs(v)));
  const eps = Math.max(1e-9, epsFrac * maxAbs);
  let acc = 0;
  for (let i = 0; i < obs.length; i++) {
    acc += (eps * phiWeight) / (eps + Math.abs(sim[i] - obs[i]));
  }
  return (100.0 * acc) / obs.length;
}

function evaluateCaseMetrics(caseObj, simRows, config) {
  const chCfg = config.channels || {};
  const caseWeight = Number(caseObj.weight ?? 1.0);
  const stats = { id: caseObj.id, role: caseObj.role || 'calibration' };
  let fitness = 0;

  if (caseObj.expData.TMP && caseObj.expData.TMP.length) {
    const cTmp = chCfg.TMP || {};
    const tMin = Number(caseObj.t_min_tmp ?? cTmp.t_min ?? 0);
    const pts = caseObj.expData.TMP.filter((p) => p.t >= tMin - 1e-9);
    const obs = pts.map((p) => p.y);
    const sim = pts.map((p) => interpTime(simRows, p.t, 'tmp'));
    const err = sim.map((v, i) => v - obs[i]);
    fitness += caseWeight * gpyroChannelFitness(obs, sim, Number(cTmp.phi ?? 1.0), Number(cTmp.eps ?? 0.05));
    stats.TMP_RMSE = rms(err);
  }

  if (caseObj.expData.CML && caseObj.expData.CML.length) {
    const cCml = chCfg.CML || {};
    const tMin = Number(caseObj.t_min_cml ?? cCml.t_min ?? 0);
    const relative = Boolean(cCml.relative_from_tmin);
    const pts = caseObj.expData.CML.filter((p) => p.t >= tMin - 1e-9);
    const simRaw = pts.map((p) => interpTime(simRows, p.t, 'cml'));
    const obs = relative && pts.length ? pts.map((p) => p.y - pts[0].y) : pts.map((p) => p.y);
    const sim = relative && simRaw.length ? simRaw.map((v) => v - simRaw[0]) : simRaw;
    const err = sim.map((v, i) => v - obs[i]);
    fitness += caseWeight * gpyroChannelFitness(obs, sim, Number(cCml.phi ?? 1.0), Number(cCml.eps ?? 0.05));
    stats.CML_RMSE = rms(err);
    stats.CML_R2 = calcR2(err, obs);
  }

  if (caseObj.expData.MLR && caseObj.expData.MLR.length) {
    const cMlr = chCfg.MLR || {};
    const tMin = Number(caseObj.t_min_mlr ?? cMlr.t_min ?? 0);
    const pts = caseObj.expData.MLR.filter((p) => p.t >= tMin - 1e-9);
    const obs = pts.map((p) => p.y);
    const sim = pts.map((p) => interpTime(simRows, p.t, 'mlr'));
    const err = sim.map((v, i) => v - obs[i]);
    fitness += caseWeight * gpyroChannelFitness(obs, sim, Number(cMlr.phi ?? 1.0), Number(cMlr.eps ?? 0.05));
    stats.MLR_RMSE = rms(err);
    stats.MLR_R2 = calcR2(err, obs);
  }

  stats.MassGap = calcMassGap(simRows, 0, caseObj.t_stop_s);
  return { fitness, stats };
}

export async function runGeneticOptimization({
  config,
  configDir,
  templateText,
  outDir,
  workDir,
  popOverride,
  gensOverride,
  seedOverride,
  concurrencyOverride,
  evalOnly = false,
  overrideParams = null,
}) {
  const gpyroExe = path.isAbsolute(config.gpyro_exe)
    ? config.gpyro_exe
    : path.resolve(configDir, config.gpyro_exe);

  const allCases = loadCases(config, configDir);
  const calCases = allCases.filter((c) => (c.role || 'calibration') === 'calibration');
  const activeCases = evalOnly ? allCases : calCases;
  if (!activeCases.length) {
    throw new Error('No cases available for evaluation/optimization');
  }

  const genes = config.genes || [];
  const gaCfg = config.ga || {};
  const popSize = Number(popOverride || gaCfg.population_size || 24);
  const nGens = Number(gensOverride || gaCfg.generations || 20);
  const eliteCount = Math.max(1, Math.min(popSize - 1, Number(gaCfg.elitism ?? 2)));
  const crossoverRate = Number(gaCfg.crossover_rate ?? 0.85);
  const baseMutRate = Number(gaCfg.mutation_rate ?? 0.15);
  const mutSigma = Number(gaCfg.mutation_sigma ?? 0.12);
  const tournamentK = Math.max(2, Number(gaCfg.tournament_size ?? 3));
  const concurrency = Number(concurrencyOverride || gaCfg.concurrency || 4);
  const timeoutMs = Number(gaCfg.timeout_ms || 180000);
  const seed = Number(seedOverride ?? gaCfg.seed ?? 42);
  const rng = createRng(seed);

  const decodeGene = (spec, u) => {
    const uc = clamp(u, 0, 1);
    if (spec.use_log) {
      const logLo = Math.log10(spec.min);
      const logHi = Math.log10(spec.max);
      return Math.pow(10, logLo + uc * (logHi - logLo));
    }
    return spec.min + uc * (spec.max - spec.min);
  };

  const encodeGene = (spec, val) => {
    if (spec.use_log) {
      const logLo = Math.log10(spec.min);
      const logHi = Math.log10(spec.max);
      return clamp((Math.log10(Math.max(1e-30, val)) - logLo) / Math.max(1e-12, logHi - logLo), 0, 1);
    }
    return clamp((val - spec.min) / Math.max(1e-12, spec.max - spec.min), 0, 1);
  };

  const decodeChromosome = (chrom) => {
    const p = { ...(config.fixed_params || {}) };
    genes.forEach((spec, i) => {
      p[spec.name] = decodeGene(spec, chrom[i]);
    });
    if (overrideParams) Object.assign(p, overrideParams);
    return p;
  };

  const evalIndividual = async (cases, chrom, slotId) => {
    const params = decodeChromosome(chrom);
    let totalFitness = 0;
    const items = [];
    try {
      for (const c of cases) {
        const { deckText, casename, yiMeta } = buildCaseDeck(templateText, config, c, params);
        const depthMm = Number(c.sensor_depth_mm ?? config.sensor_depth_mm ?? 0);
        const rows = await runGpyroCase({
          gpyroExe,
          workDir: path.join(workDir, `slot_${slotId}`),
          deckText,
          casename,
          sensorDepthMm: depthMm,
          timeoutMs,
        });
        const { fitness, stats } = evaluateCaseMetrics(c, rows, config);
        totalFitness += fitness;
        items.push({ caseObj: c, fitness, stats, deckText, yiMeta });
      }
      return { chrom, params, fitness: totalFitness, converged: true, items };
    } catch {
      return { chrom, params, fitness: 0, converged: false, items: [] };
    }
  };

  fs.mkdirSync(outDir, { recursive: true });
  const decksDir = path.join(outDir, 'decks');
  fs.mkdirSync(decksDir, { recursive: true });

  const initChrom = genes.map((spec) => {
    const v = overrideParams && spec.name in overrideParams ? Number(overrideParams[spec.name]) : Number(spec.init);
    return encodeGene(spec, v);
  });

  if (evalOnly || !genes.length) {
    const res = await evalIndividual(allCases, initChrom, 0);
    if (!res.converged) throw new Error('Evaluation run failed to converge');
    exportResults(outDir, decksDir, res, [{ gen: 0, bestFitness: res.fitness, meanFitness: res.fitness, params: res.params, stats: res.items.map((o) => o.stats) }]);
    return res;
  }

  // Initialize population: individual 0 is exact user init, rest are spread across [0, 1]^D
  let pop = [initChrom];
  const localSeedCount = Math.min(Math.floor(popSize * 0.3), popSize - 1);
  for (let i = 0; i < localSeedCount; i++) {
    pop.push(initChrom.map((u) => clamp(u + randNormal(rng) * 0.15, 0, 1)));
  }
  while (pop.length < popSize) {
    pop.push(genes.map(() => rng()));
  }

  const tournamentPick = (evaluated) => {
    let best = evaluated[Math.floor(rng() * evaluated.length)];
    for (let k = 1; k < tournamentK; k++) {
      const cand = evaluated[Math.floor(rng() * evaluated.length)];
      if (cand.fitness > best.fitness) best = cand;
    }
    return best.chrom;
  };

  const t0 = Date.now();
  const history = [];
  let globalBest = null;

  for (let gen = 1; gen <= nGens; gen++) {
    const evaluated = await runPool(
      pop.map((chrom) => (slot) => evalIndividual(activeCases, chrom, slot)),
      concurrency
    );
    evaluated.sort((a, b) => b.fitness - a.fitness);

    const best = evaluated[0];
    const valid = evaluated.filter((e) => e.converged);
    const meanFit = valid.length ? sum(valid.map((e) => e.fitness)) / valid.length : 0;
    const nFail = evaluated.length - valid.length;

    if (!globalBest || best.fitness > globalBest.fitness) {
      globalBest = best;
    }

    const elapsed = Math.round((Date.now() - t0) / 1000);
    const caseSummary = best.items.map((o) => {
      const s = o.stats;
      const parts = [];
      if (Number.isFinite(s.TMP_RMSE)) parts.push(`T=${s.TMP_RMSE.toFixed(1)}`);
      if (Number.isFinite(s.CML_RMSE)) parts.push(`CML=${s.CML_RMSE.toFixed(2)}`);
      if (Number.isFinite(s.MLR_RMSE)) parts.push(`MLR=${s.MLR_RMSE.toFixed(2)}(R2=${s.MLR_R2.toFixed(3)})`);
      return `${s.id}[${parts.join(', ')}]`;
    }).join(' ');

    console.log(
      `[Gen ${String(gen).padStart(2, '0')}/${nGens}] ${elapsed}s | ` +
      `bestFit=${best.fitness.toFixed(2)} meanFit=${meanFit.toFixed(2)} fail=${nFail} | ${caseSummary}`
    );

    history.push({
      gen,
      elapsed,
      bestFitness: best.fitness,
      meanFitness: meanFit,
      failedCount: nFail,
      params: best.params,
      stats: best.items.map((o) => o.stats),
    });
    fs.writeFileSync(path.join(outDir, 'ga_history.json'), JSON.stringify(history, null, 2));

    if (gen === nGens) break;

    // Build next generation: elitism + BLX-alpha crossover + adaptive mutation
    const nextPop = [];
    for (let e = 0; e < eliteCount; e++) {
      nextPop.push([...evaluated[e].chrom]);
    }
    const sigmaNow = mutSigma * (1.0 - 0.65 * (gen / nGens));

    while (nextPop.length < popSize) {
      const p1 = tournamentPick(evaluated);
      const p2 = tournamentPick(evaluated);
      let child;
      if (rng() < crossoverRate) {
        child = p1.map((u1, i) => {
          const u2 = p2[i];
          const lo = Math.min(u1, u2);
          const hi = Math.max(u1, u2);
          const span = hi - lo;
          return clamp(lo - 0.25 * span + rng() * (1.5 * span), 0, 1);
        });
      } else {
        child = [...p1];
      }
      for (let i = 0; i < child.length; i++) {
        const pMut = Number(genes[i].pmut ?? baseMutRate);
        if (rng() < pMut) {
          child[i] = clamp(child[i] + randNormal(rng) * sigmaNow, 0, 1);
        }
      }
      nextPop.push(child);
    }
    pop = nextPop;
  }

  // Final evaluation across all cases (calibration + validation)
  const finalRes = await evalIndividual(allCases, globalBest.chrom, 0);
  if (!finalRes.converged) throw new Error('Final best individual failed verification');
  exportResults(outDir, decksDir, finalRes, history);
  return finalRes;
}

function exportResults(outDir, decksDir, result, history) {
  fs.writeFileSync(path.join(outDir, 'best_params.json'), JSON.stringify(result.params, null, 2));
  fs.writeFileSync(path.join(outDir, 'ga_history.json'), JSON.stringify(history, null, 2));

  const csvRows = ['id,role,Fitness,TMP_RMSE,CML_RMSE,CML_R2,MLR_RMSE,MLR_R2,MassGap'];
  for (const itObj of result.items) {
    const s = itObj.stats;
    csvRows.push([
      s.id,
      s.role,
      itObj.fitness.toFixed(4),
      Number.isFinite(s.TMP_RMSE) ? s.TMP_RMSE.toFixed(4) : '',
      Number.isFinite(s.CML_RMSE) ? s.CML_RMSE.toFixed(4) : '',
      Number.isFinite(s.CML_R2) ? s.CML_R2.toFixed(5) : '',
      Number.isFinite(s.MLR_RMSE) ? s.MLR_RMSE.toFixed(4) : '',
      Number.isFinite(s.MLR_R2) ? s.MLR_R2.toFixed(5) : '',
      Number.isFinite(s.MassGap) ? s.MassGap.toFixed(4) : '',
    ].join(','));
    fs.writeFileSync(path.join(decksDir, `${s.id}_best.data`), itObj.deckText, 'ascii');
  }
  fs.writeFileSync(path.join(outDir, 'metrics.csv'), csvRows.join('\n') + '\n');
}
