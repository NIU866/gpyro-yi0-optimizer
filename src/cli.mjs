#!/usr/bin/env node
/**
 * cli.mjs — Command-line entrypoint for gpyro-yi0-optimizer (GA edition).
 *
 * Supports 3 input workflows:
 *   1. --excel  <Gpyro_GA_Template.xlsx>  Fill official-style ga / ga_phi / ga_settings sheets directly in Excel
 *   2. --deck   <gpyro.data>              Directly run an official Gpyro Excel exported gpyro.data (with ic/bc in &GA_VARS)
 *   3. --config <config.json>             JSON configuration mode for scripted automation
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildCaseDeck } from './deck_builder.mjs';
import { runGeneticOptimization } from './ga_optimizer.mjs';
import {
  loadProblemFromDeck,
  loadProblemFromExcel,
  applyGaGenesToDeck,
  ensureOutputProbes,
  runSheetGaOptimization,
} from './ga_sheet_engine.mjs';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--eval-only') args.evalOnly = true;
    else if (a.startsWith('--')) {
      const key = a.slice(2);
      args[key] = argv[++i];
    }
  }
  return args;
}

function printHelp() {
  console.log(`
gpyro-yi0-optimizer — External Genetic Algorithm (GA) optimizer for Gpyro.
Extends official Gpyro GA sheets (sprops, rxns, gprops, gyields, hgyields, hgrxns)
with native support for "ic" (YI0 initial mass fractions) and "bc" (time-varying q(t)).

Input Modes (pick one):
  --excel <file.xlsx>    Read official-style ga / ga_phi / ga_settings directly from Excel (.xlsx)
  --deck <gpyro.data>    Read official Excel-exported gpyro.data (&GA_GENINPUT, &GA_PHI, &GA_VARS)
  --config <config.json> Read JSON configuration file

Common Options:
  --gpyro <path>         Path to gpyro.exe / gpyro binary (overrides Excel/config setting)
  --dry-run              Preview applied genes, normalized YI0 layers, and BC q(t) without running gpyro
  --eval-only            Evaluate initial/specified parameters once without GA evolution
  --params <file.json>   Override initial parameters (JSON mode)
  --pop <N>              Override GA population size (NINDIV)
  --gens <N>             Override GA generation count (NGEN)
  --seed <N>             Override random seed (ISEED)
  --concurrency <N>      Override parallel worker count
  --out <dir>            Output directory
  --work <dir>           Scratch directory for gpyro worker runs (default: ./work)
  -h, --help             Show this help message
`);
}

async function runExcelOrDeckMode(args) {
  const problem = args.excel
    ? loadProblemFromExcel(args.excel)
    : loadProblemFromDeck(args.deck);

  const outDir = path.resolve(args.out || path.join('results', problem.sourceName));
  const workDir = path.resolve(args.work || 'work');

  if (args.dryRun) {
    const initVals = problem.genes.map((g) => {
      if (g.init !== undefined && Number.isFinite(g.init)) return g.init;
      const mid = 0.5 * (g.min + g.max);
      return g.use_log ? Math.pow(10, mid) : mid;
    });
    const baseDeck = ensureOutputProbes(problem.templateDeck, problem.phiList);
    const built = applyGaGenesToDeck(baseDeck, problem.genes, initVals, problem.gaSettings);

    fs.mkdirSync(outDir, { recursive: true });
    const previewFp = path.join(outDir, 'dry_run_preview.data');
    fs.writeFileSync(previewFp, built.deckText, 'ascii');

    console.log(`=== Dry-Run Preview (${problem.sourceType}: ${problem.sourceName}) ===`);
    console.log(`Loaded ${problem.genes.length} GA genes, ${problem.phiList.length} GA_PHI channels -> ${previewFp}`);
    console.log('\n[Genes Applied]');
    problem.genes.forEach((g, i) => {
      console.log(
        `  #${String(g.id).padStart(2, '0')} ${g.sheet.padEnd(7)} I1=${String(g.i1).padEnd(2)} I2=${String(g.i2).padEnd(2)} ` +
        `Type=${g.type.padEnd(11)} range=[${g.min}, ${g.max}]${g.use_log ? ' (log10)' : ''} -> ${built.appliedValues[i]}`
      );
    });
    if (Object.keys(built.icSummary).length) {
      console.log('\n[Normalized IC YI0 Layers]');
      for (const [layer, vec] of Object.entries(built.icSummary)) {
        const s = vec.reduce((a, b) => a + b, 0);
        console.log(`  IC Layer ${layer} (sum=${s.toFixed(6)}): [${vec.map((v) => v.toFixed(4)).join(', ')}]`);
      }
    }
    if (built.bcSummary.length) {
      console.log('\n[BC q(t) Table (&GPYRO_ALLBC)]');
      for (const b of built.bcSummary) {
        console.log(`  IBC=${String(b.ibc).padEnd(2)} SURF_IDX=${b.surfIdx}  T=${b.t.toFixed(2).padStart(6)} s  QE=${b.qe.toFixed(1).padStart(9)} W/m2  HC=${b.hc}`);
      }
    }
    console.log('\nDry-run completed successfully.');
    return;
  }

  const res = await runSheetGaOptimization({
    problem,
    gpyroExeOverride: args.gpyro,
    outDir,
    workDir,
    popOverride: args.pop,
    gensOverride: args.gens,
    seedOverride: args.seed,
    concurrencyOverride: args.concurrency,
    evalOnly: Boolean(args.evalOnly),
  });

  console.log(`\nFinished! Best GA Fitness = ${res.fitness.toFixed(4)}`);
  console.log(`Saved results (gpyro_best.data, Gpyro_GA_Best.xlsx, best_genes.csv, metrics.csv) to: ${outDir}`);
}

async function runJsonMode(args) {
  const configPath = path.resolve(args.config);
  const configDir = path.dirname(configPath);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
  if (args.gpyro) config.gpyro_exe = args.gpyro;
  const templatePath = path.resolve(configDir, config.template_deck);
  const templateText = fs.readFileSync(templatePath, 'utf8');

  const overrideParams = args.params
    ? JSON.parse(fs.readFileSync(path.resolve(args.params), 'utf8').replace(/^\uFEFF/, ''))
    : null;

  const outDir = path.resolve(args.out || path.join('results', path.basename(configDir)));
  const workDir = path.resolve(args.work || 'work');

  if (args.dryRun) {
    const initParams = { ...(config.fixed_params || {}) };
    for (const sp of config.genes || []) initParams[sp.name] = Number(sp.init);
    if (overrideParams) Object.assign(initParams, overrideParams);

    const previewDir = path.join(outDir, 'dry_run_decks');
    fs.mkdirSync(previewDir, { recursive: true });

    console.log(`=== Dry-Run Deck Generation (${config.name || path.basename(configPath)}) ===`);
    for (const c of config.cases) {
      const { deckText, casename, yiMeta } = buildCaseDeck(templateText, config, c, initParams);
      const fp = path.join(previewDir, `${c.id}.data`);
      fs.writeFileSync(fp, deckText, 'ascii');
      console.log(`\n[Case ${c.id}] role=${c.role || 'calibration'} | casename=${casename} -> ${fp}`);
      if (yiMeta) {
        console.log(`  IC mode: ${yiMeta.mode} | layers: ${yiMeta.yiRows.length}`);
        if (yiMeta.cuts_mm) {
          console.log(`  Depth cuts (mm): [${yiMeta.cuts_mm.map((z) => z.toFixed(3)).join(', ')}]`);
        }
        yiMeta.yiRows.forEach((row, i) => {
          const sumRow = row.reduce((a, b) => a + b, 0);
          console.log(`  Layer ${i + 1} YI0 (sum=${sumRow.toFixed(6)}): [${row.map((v) => v.toFixed(4)).join(', ')}]`);
        });
      }
    }
    console.log('\nDry-run completed successfully. All YI0 normalization & deck integrity checks passed.');
    return;
  }

  const res = await runGeneticOptimization({
    config,
    configDir,
    templateText,
    outDir,
    workDir,
    popOverride: args.pop,
    gensOverride: args.gens,
    seedOverride: args.seed,
    concurrencyOverride: args.concurrency,
    evalOnly: Boolean(args.evalOnly),
    overrideParams,
  });

  console.log(`\nFinished! Best GA Fitness = ${res.fitness.toFixed(4)}`);
  console.log(`Saved results to: ${outDir}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.excel && !args.deck && !args.config)) {
    printHelp();
    process.exit(args.help ? 0 : 1);
  }
  if (args.excel || args.deck) await runExcelOrDeckMode(args);
  else await runJsonMode(args);
}

main().catch((err) => {
  console.error(`\n[ERROR] ${err.message}`);
  process.exit(1);
});
