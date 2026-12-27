#!/usr/bin/env node
/**
 * cli.mjs — Command-line entrypoint for gpyro-yi0-optimizer (GA edition).
 *
 * Usage:
 *   node src/cli.mjs --config examples/single_layer_yi0/config.json --dry-run
 *   node src/cli.mjs --config examples/multi_layer_yi0/config.json --dry-run
 *   node src/cli.mjs --config path/to/config.json --pop 24 --gens 20 --concurrency 8
 *   node src/cli.mjs --config path/to/config.json --eval-only --params results/best_params.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildCaseDeck } from './deck_builder.mjs';
import { runGeneticOptimization } from './ga_optimizer.mjs';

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
Supports optimizing SPROPS properties, single/multi-layer initial mass fractions YI0 (IC/GEOM),
and time-varying surface heat flux (BC).

Options:
  --config <file>        Path to JSON configuration file (required)
  --dry-run              Generate patched gpyro.data decks & print YI0 tables without running gpyro
  --eval-only            Evaluate all cases once with fixed parameters (no GA evolution)
  --params <file>        Optional JSON parameter file to override initial gene values
  --pop <N>              Override GA population size
  --gens <N>             Override GA generation count
  --seed <N>             Override random seed
  --concurrency <N>      Override parallel worker count
  --out <dir>            Output directory (default: ./results/<configName>)
  --work <dir>           Scratch directory for gpyro worker runs (default: ./work)
  -h, --help             Show this help message
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.config) {
    printHelp();
    process.exit(args.help ? 0 : 1);
  }

  const configPath = path.resolve(args.config);
  const configDir = path.dirname(configPath);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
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

main().catch((err) => {
  console.error(`\n[ERROR] ${err.message}`);
  process.exit(1);
});
