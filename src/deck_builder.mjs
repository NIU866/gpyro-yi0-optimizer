/**
 * deck_builder.mjs
 *
 * Generic Gpyro 0.8200 input deck builder & patcher.
 * Extends genetic-algorithm parameter estimation beyond native gpyro_propest by
 * allowing GA genes to directly control:
 *   1. &GPYRO_IC (YI0) + &GPYRO_GEOM — single-layer or multi-layer initial species mass fractions
 *      with automatic normalization (YI0 >= 0, sum(YI0) == 1 per layer)
 *   2. &GPYRO_SPROPS — condensed-phase thermophysical properties with species linking & transforms
 *   3. &GPYRO_ALLBC — constant or piecewise-linear time-varying surface heat flux QE(t)
 *   4. Optional byte-level freeze guard on &GPYRO_RXNS
 */

export function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export function fmtVal(v) {
  if (!Number.isFinite(v)) {
    throw new Error(`Non-finite value encountered while formatting Gpyro deck: ${v}`);
  }
  if (Math.abs(v) === 0) return '0';
  if (Math.abs(v) < 1e-4 || Math.abs(v) >= 1e7) return v.toExponential(8);
  return Number(v.toPrecision(10)).toString();
}

export function extractNamelist(text, blockName) {
  const re = new RegExp(`(&${blockName}\\b[\\s\\S]*?\\/)`, 'i');
  const m = text.match(re);
  if (!m) throw new Error(`Missing namelist block &${blockName} in template deck`);
  return m[1];
}

export function replaceNamelist(text, blockName, replacement) {
  const re = new RegExp(`&${blockName}\\b[\\s\\S]*?\\/`, 'i');
  if (!re.test(text)) {
    throw new Error(`Cannot replace missing namelist block &${blockName}`);
  }
  return text.replace(re, replacement.trim());
}

export function readNsspec(text) {
  const blk = extractNamelist(text, 'GPYRO_SPROPS');
  const m = blk.match(/\bNSSPEC\s*=\s*(\d+)/i);
  if (!m) throw new Error('Could not parse NSSPEC in &GPYRO_SPROPS');
  return Number(m[1]);
}

export function readCasename(text) {
  const blk = extractNamelist(text, 'GPYRO_OUTPUT');
  const m = blk.match(/\bCASENAME\s*=\s*'([^']+)'/i);
  return m ? m[1] : 'gpyro';
}

function readDefaultGasPairs(text, blockName, keyName) {
  const blk = extractNamelist(text, blockName);
  const pairs = [];
  const re = new RegExp(`\\b${keyName}\\(\\s*1\\s*,\\s*(\\d+)\\s*\\)\\s*=\\s*([^,\\r\\n/]+)`, 'gi');
  let m;
  while ((m = re.exec(blk)) !== null) {
    pairs.push([Number(m[1]), Number(m[2].trim())]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  return pairs;
}

/**
 * Compute per-layer initial species mass fractions YI0 from GA gene values.
 *
 * Each layer defines:
 *   - fixed: { "<speciesIdx>": fixedMassFraction, ... }
 *   - genes: [ { species: idx, param: "geneName" }, ... ]
 *   - optional copy_from_layer: <1-based layer index> (tie identical composition to another layer)
 *
 * Normalization guarantees YI0(layer, j) >= 0 and sum_j YI0(layer, j) === 1.0 for every layer.
 */
export function computeLayerYI0(nsspec, icConfig, caseCfg, params) {
  const layersCfg = caseCfg.ic_layers || icConfig.layers;
  if (!Array.isArray(layersCfg) || !layersCfg.length) {
    throw new Error('ic.layers must be a non-empty array when ic.mode is "ic_genes"');
  }
  const useSoftmax = Boolean(icConfig.use_softmax);
  const rows = [];

  for (let li = 0; li < layersCfg.length; li++) {
    const lcfg = layersCfg[li];
    if (lcfg.copy_from_layer !== undefined) {
      const refIdx = Number(lcfg.copy_from_layer) - 1;
      if (refIdx < 0 || refIdx >= rows.length) {
        throw new Error(`Layer ${li + 1} copy_from_layer=${lcfg.copy_from_layer} must reference an earlier layer`);
      }
      rows.push([...rows[refIdx]]);
      continue;
    }

    const yi = new Array(nsspec).fill(0);
    let fixedSum = 0;
    const fixedSet = new Set();

    for (const [spStr, val] of Object.entries(lcfg.fixed || {})) {
      const idx = Number(spStr);
      if (idx < 1 || idx > nsspec) throw new Error(`Invalid fixed species index ${idx} in layer ${li + 1}`);
      const numVal = Number(val);
      if (numVal < -1e-12) throw new Error(`Negative fixed YI0 (${numVal}) in layer ${li + 1}`);
      yi[idx - 1] = Math.max(0, numVal);
      fixedSum += yi[idx - 1];
      fixedSet.add(idx);
    }
    if (fixedSum > 1.0 + 1e-9) {
      throw new Error(`Layer ${li + 1} fixed YI0 sum exceeds 1.0 (got ${fixedSum})`);
    }

    const geneList = lcfg.genes || [];
    const remain = Math.max(0, 1.0 - fixedSum);

    if (geneList.length > 0) {
      const raw = geneList.map((item) => {
        if (item.species < 1 || item.species > nsspec) {
          throw new Error(`Invalid gene species index ${item.species} in layer ${li + 1}`);
        }
        if (fixedSet.has(item.species)) {
          throw new Error(`Species ${item.species} cannot appear in both fixed and genes (layer ${li + 1})`);
        }
        const v = Number(params[item.param]);
        if (!Number.isFinite(v)) {
          throw new Error(`Missing GA parameter "${item.param}" for YI0(${li + 1},${item.species})`);
        }
        return v;
      });

      let weights;
      if (useSoftmax) {
        const mx = Math.max(...raw);
        const exps = raw.map((v) => Math.exp(v - mx));
        const s = exps.reduce((a, b) => a + b, 0);
        weights = exps.map((e) => e / s);
      } else {
        const pos = raw.map((v) => Math.max(1e-12, v));
        const s = pos.reduce((a, b) => a + b, 0);
        weights = pos.map((v) => v / s);
      }

      geneList.forEach((item, k) => {
        yi[item.species - 1] = remain * weights[k];
      });
    }

    const total = yi.reduce((a, b) => a + b, 0);
    if (Math.abs(total - 1.0) > 1e-6) {
      throw new Error(`Layer ${li + 1} YI0 sum must equal 1.0 (got ${total})`);
    }
    // Compensate floating-point rounding on the dominant species
    let maxIdx = 0;
    for (let j = 1; j < nsspec; j++) if (yi[j] > yi[maxIdx]) maxIdx = j;
    yi[maxIdx] += 1.0 - total;
    rows.push(yi);
  }

  return rows;
}

/**
 * Patch &GPYRO_SPROPS according to config.sprops_rules.
 */
export function patchSprops(text, spropsRules, params) {
  if (!spropsRules || !spropsRules.length) return text;
  let blk = extractNamelist(text, 'GPYRO_SPROPS');

  for (const rule of spropsRules) {
    let val;
    if (rule.value !== undefined) {
      val = Number(rule.value);
    } else {
      const raw = Number(params[rule.param]);
      if (!Number.isFinite(raw)) {
        const label = Array.isArray(rule.keys) ? rule.keys.join('/') : rule.key;
        throw new Error(`Missing GA parameter "${rule.param}" for SPROPS rule ${label}`);
      }
      if (rule.transform === 'inv_mm_to_m') {
        val = 1000.0 / raw;
      } else if (rule.transform === 'pow10') {
        val = Math.pow(10, raw);
      } else {
        val = raw * Number(rule.scale ?? 1.0) + Number(rule.offset ?? 0.0);
      }
    }

    const keys = Array.isArray(rule.keys) ? rule.keys : [rule.key];
    for (const key of keys) {
      for (const sp of rule.species) {
        const re = new RegExp(`\\b(${key})\\(\\s*${sp}\\s*\\)\\s*=\\s*[^,\\r\\n/]+`, 'gi');
        if (re.test(blk)) {
          blk = blk.replace(re, `${key.toUpperCase()}(${sp}) = ${fmtVal(val)}`);
        } else {
          blk = blk.replace(/\s*\/\s*$/, `\n${key.toUpperCase()}(${sp}) = ${fmtVal(val)},\n /`);
        }
      }
    }
  }
  return replaceNamelist(text, 'GPYRO_SPROPS', blk);
}

/**
 * Rebuild &GPYRO_IC and &GPYRO_GEOM for single-layer or multi-layer YI0.
 */
export function patchIcAndGeom(text, { yiRows, cuts_mm, T0_K, ncellz, P0 = 101300 }) {
  const nLayers = yiRows.length;
  let gasYj0 = readDefaultGasPairs(text, 'GPYRO_IC', 'YJ0');
  if (!gasYj0.length) gasYj0 = [[1, 0], [2, 0.23], [3, 0.77]];
  const yjTemplate = gasYj0.map(([j, v]) => `YJ0(__ID__,${j}) = ${fmtVal(v)}`).join(', ');

  const icLines = ['&GPYRO_IC', `NIC = ${nLayers},`];
  yiRows.forEach((yi, idx) => {
    const id = idx + 1;
    icLines.push(`TMP_INITIAL(${id}) = ${fmtVal(T0_K)}, TMPG_INITIAL(${id}) = ${fmtVal(T0_K)}, P_INITIAL(${id}) = ${fmtVal(P0)},`);
    const yiStr = yi.map((v, sIdx) => `YI0(${id},${sIdx + 1}) = ${fmtVal(v)}`).join(', ');
    icLines.push(`${yiStr},`);
    icLines.push(`${yjTemplate.replaceAll('__ID__', String(id))},`);
  });
  icLines.push(' /');
  let out = replaceNamelist(text, 'GPYRO_IC', icLines.join('\n'));

  if (cuts_mm && cuts_mm.length === nLayers + 1) {
    const zDimM = (cuts_mm[nLayers] - cuts_mm[0]) / 1000.0;
    const oldGeom = extractNamelist(text, 'GPYRO_GEOM');
    const nzMatch = oldGeom.match(/\bNCELLZ\(\s*1\s*\)\s*=\s*(\d+)/i);
    const nz = Number(ncellz || (nzMatch ? nzMatch[1] : 51));

    const gm = [
      '&GPYRO_GEOM',
      'NMESH = 1,',
      `NOBST = ${nLayers > 1 ? nLayers : 0},`,
      `ZDIM(1) = ${fmtVal(zDimM)}, NCELLZ(1) = ${nz}, XDIM(1) = 1, NCELLX(1) = 1, YDIM(1) = 1, NCELLY(1) = 1, GEOMETRY_FILE(1) = 'null',`,
      `DEFAULT_SURF_IDX(1,1) = 0, DEFAULT_SURF_IDX(1,2) = 0, DEFAULT_SURF_IDX(1,3) = 0, DEFAULT_SURF_IDX(1,4) = 0, DEFAULT_SURF_IDX(1,5) = 1, DEFAULT_SURF_IDX(1,6) = 2, DEFAULT_IC(1) = ${nLayers}, OFFSETZ(1) = 0, OFFSETX(1) = 0, OFFSETY(1) = 0,`,
    ];
    if (nLayers > 1) {
      for (let i = 0; i < nLayers; i++) {
        const id = i + 1;
        const z1 = cuts_mm[i] / 1000.0;
        const z2 = cuts_mm[i + 1] / 1000.0;
        gm.push(
          `IMESH(${id}) = 1, Z1(${id}) = ${fmtVal(z1)}, Z2(${id}) = ${fmtVal(z2)}, X1(${id}) = 0, X2(${id}) = 1, Y1(${id}) = 0, Y2(${id}) = 1, ICNUM(${id}) = ${id},`,
          `SURF_IDX2D(${id},1) = 0, SURF_IDX2D(${id},2) = 0, SURF_IDX2D(${id},3) = 0, SURF_IDX2D(${id},4) = 0, SURF_IDX2D(${id},5) = 1, SURF_IDX2D(${id},6) = 2,`,
          `HCR(${id},1) = 9d9, HCR(${id},2) = 9d9, HCR(${id},3) = 9d9, HCR(${id},4) = 9d9, HCR(${id},5) = 9d9, HCR(${id},6) = 9d9,`
        );
      }
    }
    gm.push(' /');
    out = replaceNamelist(out, 'GPYRO_GEOM', gm.join('\n'));
  }

  return out;
}

/**
 * Rebuild &GPYRO_ALLBC with constant or piecewise-linear time-varying surface heat flux QE(t).
 */
export function patchAllBc(text, bcConfig, caseCfg, params) {
  if (!bcConfig || bcConfig.mode === 'keep_template') return text;

  const qBaseW = Number(caseCfg.q_ext_kw) * 1000.0;
  const hcFront = Number(caseCfg.hc_front ?? bcConfig.hc_front ?? 10.0);
  const hcBack = Number(caseCfg.hc_back ?? bcConfig.hc_back ?? 4.0);
  const tInf = Number(bcConfig.t_inf_k ?? 300.0);
  const ramp = bcConfig.ramp_param
    ? clamp(Number(params[bcConfig.ramp_param]), 0.05, 10.0)
    : Number(bcConfig.ramp_s ?? 0.5);

  let pts = [];
  if (bcConfig.mode === 'constant_flux' || !caseCfg.bc_nodes) {
    pts = ramp > 0 ? [[0, 0], [ramp, qBaseW]] : [[0, qBaseW]];
  } else if (bcConfig.mode === 'piecewise_flux') {
    const tStart = Number(caseCfg.bc_start_s ?? ramp);
    if (ramp > 0 && tStart > ramp + 0.1) {
      pts = [[0, 0], [ramp, qBaseW], [tStart - 0.1, qBaseW]];
    } else if (ramp > 0) {
      pts = [[0, 0], [ramp, qBaseW]];
    } else {
      pts = [[0, qBaseW]];
    }

    let tCur = tStart;
    for (let i = 0; i < caseCfg.bc_nodes.length; i++) {
      const node = caseCfg.bc_nodes[i];
      if (node.t_s !== undefined) {
        tCur = Number(node.t_s);
      } else if (i > 0) {
        const dt = node.dt_param ? Number(params[node.dt_param]) : Number(node.dt_s ?? 1.0);
        tCur += Math.max(0.1, dt);
      }
      const dqKw = node.dq_param ? Number(params[node.dq_param]) : Number(node.dq_kw ?? 0);
      if (bcConfig.enforce_nonnegative !== false && dqKw < -1e-9) {
        throw new Error(`Negative excess heat flux (${dqKw} kW/m2) rejected`);
      }
      const qValW = qBaseW + Math.max(0, dqKw) * 1000.0;
      if (pts.length && tCur <= pts[pts.length - 1][0]) {
        pts[pts.length - 1][1] = qValW;
      } else {
        pts.push([tCur, qValW]);
      }
    }
  } else {
    throw new Error(`Unsupported bc.mode: ${bcConfig.mode}`);
  }

  let gasYjInf = readDefaultGasPairs(text, 'GPYRO_ALLBC', 'YJINF');
  if (!gasYjInf.length) gasYjInf = readDefaultGasPairs(text, 'GPYRO_IC', 'YJ0');
  if (!gasYjInf.length) gasYjInf = [[1, 0], [2, 0.23], [3, 0.77]];
  const yjInfStr = (id) => gasYjInf.map(([j, v]) => `YJINF(${id},${j}) = ${fmtVal(v)}`).join(', ');

  const lines = ['&GPYRO_ALLBC', `NSURF_IDX = ${pts.length + 1},`];
  pts.forEach(([tt, qq], i) => {
    const id = i + 1;
    lines.push(
      `SURF_IDX(${id}) = 1, T(${id}) = ${fmtVal(tt)}, QE(${id}) = ${fmtVal(qq)}, ` +
      `HC(${id}) = ${fmtVal(hcFront)}, NHC(${id}) = 0, TINF(${id}) = ${fmtVal(tInf)}, ` +
      `RERADIATION(${id}) = .TRUE., TFIXED(${id}) = -1, MDOTPP(${id}) = 0, PRES(${id}) = 101300, ` +
      `QEG(${id}) = 0, HCG(${id}) = ${fmtVal(hcFront)}, TINFG(${id}) = ${fmtVal(tInf)}, TFIXEDG(${id}) = -1000, ` +
      `HM(${id}) = 0.012, ${yjInfStr(id)},`
    );
  });
  const bid = pts.length + 1;
  lines.push(
    `SURF_IDX(${bid}) = 2, T(${bid}) = 0, QE(${bid}) = 0, ` +
    `HC(${bid}) = ${fmtVal(hcBack)}, NHC(${bid}) = 0, TINF(${bid}) = ${fmtVal(tInf)}, ` +
    `RERADIATION(${bid}) = .FALSE., TFIXED(${bid}) = -1, MDOTPP(${bid}) = 0, PRES(${bid}) = -1000, ` +
    `QEG(${bid}) = 0, HCG(${bid}) = 0, TINFG(${bid}) = ${fmtVal(tInf)}, TFIXEDG(${bid}) = -1000, ` +
    `HM(${bid}) = 0, ${yjInfStr(bid)},`,
    ' /'
  );
  return replaceNamelist(text, 'GPYRO_ALLBC', lines.join('\n'));
}

export function patchTstop(text, tStop) {
  if (!Number.isFinite(tStop)) return text;
  const blk = extractNamelist(text, 'GPYRO_CASES')
    .replace(/\bTSTOP\(\s*1\s*\)\s*=\s*[^,\r\n/]+/i, `TSTOP(1) = ${fmtVal(tStop)}`);
  return replaceNamelist(text, 'GPYRO_CASES', blk);
}

/**
 * Build a complete Gpyro input deck from template, config, case metadata, and GA gene dictionary.
 */
export function buildCaseDeck(templateText, config, caseCfg, params) {
  const nsspec = readNsspec(templateText);
  const origRxns = extractNamelist(templateText, 'GPYRO_RXNS');
  let text = templateText;

  text = patchSprops(text, config.sprops_rules, params);

  let yiMeta = null;
  if (config.ic && config.ic.mode && config.ic.mode !== 'keep_template') {
    if (config.ic.mode === 'ic_genes') {
      const yiRows = computeLayerYI0(nsspec, config.ic, caseCfg, params);
      const cuts = caseCfg.cuts_mm || config.ic.cuts_mm || null;
      text = patchIcAndGeom(text, {
        yiRows,
        cuts_mm: cuts,
        T0_K: Number(caseCfg.T0_K ?? 300.0),
        ncellz: config.ic.ncellz,
      });
      yiMeta = { mode: 'ic_genes', yiRows, cuts_mm: cuts };
    } else {
      throw new Error(`Unsupported ic.mode: ${config.ic.mode}`);
    }
  }

  text = patchAllBc(text, config.bc, caseCfg, params);

  if (caseCfg.t_stop_s !== undefined) {
    text = patchTstop(text, Number(caseCfg.t_stop_s));
  }

  if (config.freeze_rxns !== false) {
    const newRxns = extractNamelist(text, 'GPYRO_RXNS');
    if (newRxns !== origRxns) {
      throw new Error('Frozen &GPYRO_RXNS guard triggered: kinetics block was modified unexpectedly');
    }
  }

  return { deckText: text, casename: readCasename(text), yiMeta };
}
