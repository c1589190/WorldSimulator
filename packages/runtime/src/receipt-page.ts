import type { SeatReceipt } from "./contracts.js";
import { digest } from "./store.js";
import { RuntimeError } from "./visibility.js";

export const receiptSections = ["summary", "facts", "decisions", "settlements"] as const;

export interface ReceiptQuery {
  readonly section?: typeof receiptSections[number] | undefined;
  readonly item_id?: string | undefined;
  readonly batch_id?: string | undefined;
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
}

export function receiptHead(receipt: SeatReceipt) {
  const { node_hash, turn, submission_status, period, submission_failure } = receipt;
  return { node_hash, turn, submission_status,
    ...(period ? { period } : {}), ...(submission_failure ? { submission_failure } : {}) };
}

export function receiptPage(receipt: SeatReceipt, source: string, scope: string, query: ReceiptQuery) {
  const section = query.section ?? "summary";
  if ((query.batch_id && section !== "settlements") || (query.item_id && !["facts", "decisions"].includes(section))) {
    throw new RuntimeError("ERR_INVALID_INPUT");
  }
  const anchor = digest([scope, source, receipt.node_hash, section, query.item_id ?? null, query.batch_id ?? null]);
  // Flatten large nested arrays so one unusually large batch cannot block subsequent batches.
  const commands = new Set((receipt.decisions ?? []).find(item => item.intent.item_id === query.item_id)?.facts.map(fact => fact.cmd_id));
  const records = section === "facts" ? receipt.facts.filter(fact => !query.item_id || fact.cmd_id === query.item_id || commands.has(fact.cmd_id))
    : section === "decisions" ? (receipt.decisions ?? []).filter(item => !query.item_id || item.intent.item_id === query.item_id)
    : section === "settlements" ? (receipt.settlements ?? []).filter(batch => !query.batch_id || batch.batch_id === query.batch_id)
      .flatMap(({ payments, ...batch }) => payments.length ? payments.map(payment => ({ ...batch, payment })) : [batch])
    : Object.entries(receipt.summary ?? {}).flatMap(([key, values]) => (values as readonly unknown[]).map(value => ({ section: key, value })));
  const header = { ...receiptHead(receipt), source_message_id: source, section,
    summary_available: receipt.summary !== undefined };
  const maxBytes = 6500;
  const rows = (records as readonly unknown[]).flatMap((value, index) => {
    const encoded = JSON.stringify(value);
    if (Buffer.byteLength(encoded) < maxBytes) return [value];
    const characters = Array.from(encoded);
    const parts: unknown[] = [];
    for (let start = 0; start < characters.length; start += 750) {
      parts.push({ index, encoding: "json-fragment", part: parts.length + 1,
        more_parts: start + 750 < characters.length, text: characters.slice(start, start + 750).join("") });
    }
    return parts;
  });
  const offset = query.cursor === undefined ? 0 : Number(query.cursor.slice(anchor.length + 1));
  if (query.cursor !== undefined && (!query.cursor.startsWith(anchor + "/") ||
      query.cursor !== anchor + "/" + offset || !Number.isSafeInteger(offset) || offset < 0 || offset >= rows.length)) {
    throw new RuntimeError("ERR_SCOPE");
  }
  let bytes = 0;
  const items: unknown[] = [];
  for (const row of rows.slice(offset, offset + (query.limit ?? 25))) {
    const size = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (items.length && bytes + size > maxBytes) break;
    items.push(row);
    bytes += size;
  }
  const next = offset + items.length;
  return { ...header, items, next_cursor: next < rows.length ? anchor + "/" + next : null };
}
