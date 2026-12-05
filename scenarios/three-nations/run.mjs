import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { canonicalizeJson, simulateTurn, strategicCapacity } from "@worldsim/core";
import { loadThreeNations, threeNationsTurn } from "./scenario.mjs";

const { values } = parseArgs({
  options: {
    out: { type: "string" },
    quarters: { type: "string", default: "12" },
  },
});
const count = Number(values.quarters);
if (!Number.isSafeInteger(count) || count < 1 || count > 12) throw new RangeError("季度数须在 1 至 12 之间");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const destination = values.out ? resolve(values.out) : join(root, ".local", "three-nations");

function csv(rows, fields = [...new Set(rows.flatMap(row => Object.keys(row)))].sort()) {
  const cell = value => {
    let text = value === undefined || value === null ? "" : typeof value === "object"
      ? canonicalizeJson(value) : String(value);
    if (typeof value === "string" && /^[=+@-]/.test(text)) text = "'" + text;
    return /[,"\n\r]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  };
  return fields.map(cell).join(",") + "\n" + rows.map(row => fields.map(field => cell(row[field])).join(",")).join("\n") + "\n";
}

const tables = {
  conservation: [], market: [], logistics: [], l1: [], sna_actors: [], sna_units: [], strategic_capacity: [], sam: [],
};
const archive = [];
const snapshots = new Map();
let state = await loadThreeNations();
for (let i = 0; i < count; i++) {
  const input = threeNationsTurn(state);
  const turn = await simulateTurn(state, input);
  const tick = turn.snapshot.tick;
  tables.conservation.push(turn.conservation);
  tables.market.push(...turn.markets.map(pool => ({
    tick, zone_id: pool.zone_id, good_id: pool.good_id, price: pool.price, supply: pool.supply,
    volume: pool.volume, payments: pool.payments,
  })));
  tables.logistics.push(...turn.logistics.diagnostics.map(row => ({ tick, ...row })));
  tables.l1.push(...turn.snapshot.l1_breakdown_logs.slice(state.l1_breakdown_logs.length));
  tables.sna_actors.push(...turn.accounts.actors);
  tables.sna_units.push(...turn.accounts.units);
  for (const category of Object.keys(turn.accounts.sam).sort()) {
    for (const account of Object.keys(turn.accounts.sam[category]).sort()) {
      const [payer_id, payee_id] = JSON.parse(account);
      tables.sam.push({ tick, category, payer_id, payee_id, qty: turn.accounts.sam[category][account] });
    }
  }
  for (const good of ["aircraft", "infantry_equipment", "shipbuilding_work"]) {
    for (const country of ["A", "B", "C"]) {
      const measure = strategicCapacity(turn.snapshot, country, good);
      const { mobilization, ...base } = measure;
      tables.strategic_capacity.push({ tick, ...base, ...mobilization });
    }
  }
  archive.push({ tick, input, state_hash: turn.state_hash, preview_digest: turn.preview_digest, receipts: turn.receipts });
  if (tick === 4 || i === count - 1) snapshots.set(tick, turn.snapshot);
  state = turn.snapshot;
}

await mkdir(destination, { recursive: true });
for (const [name, rows] of Object.entries(tables)) await writeFile(join(destination, name + ".csv"), csv(rows));
await writeFile(join(destination, "replay.json"), canonicalizeJson(archive) + "\n");
for (const [tick, snapshot] of snapshots) {
  await writeFile(join(destination, `T${tick}.json`), canonicalizeJson(snapshot) + "\n");
}
const error = Math.max(...tables.conservation.flatMap(({ tick, ...errors }) => Object.values(errors)));
console.log(JSON.stringify({ quarters: count, maximum_error: error, state_hash: archive.at(-1).state_hash, directory: destination }, null, 2));
