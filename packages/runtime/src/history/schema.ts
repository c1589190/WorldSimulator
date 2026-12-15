import { z } from "zod";
const id = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((x) => !["__proto__", "constructor", "prototype"].includes(x));
export const instant = z
  .string()
  .regex(/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?)?$/)
  .refine((x) => {
    const t = new Date(x + (x.includes("T") ? "Z" : "T00:00Z"));
    return Number.isFinite(+t) && t.toISOString().startsWith(x);
  });
export const time = (x: string) => new Date(x + (x.includes("T") ? "Z" : "T00:00Z")).toISOString().slice(0, -1);
const tile = z.int().positive();
const effect = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("relation"),
    a: id,
    b: id,
    type: id,
    directional: z.boolean(),
    active: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("terminate"), country: id }),
  z.strictObject({ kind: z.literal("stock_loss"), account: id, good: id, amount: z.number().positive() }),
  z.strictObject({ kind: z.literal("damage"), fund: id, amount: z.number().positive() }),
  z.strictObject({ kind: z.literal("withdraw"), force: id, count: z.int().positive() }),
  z.strictObject({ kind: z.literal("control"), tile, from: id, to: id }),
  z.strictObject({ kind: z.literal("capital"), region: id, tile, basis: id }),
  z.strictObject({
    kind: z.literal("allocate"),
    region: id,
    metric: id,
    total: z.number().nonnegative(),
    exceptions: z.record(id, z.number().nonnegative()),
  }),
  z.strictObject({ kind: z.literal("claim"), country: id, tile, active: z.boolean() }),
  z.strictObject({
    kind: z.literal("payment"),
    from: id,
    to: id,
    currency: id,
    amount: z.number().positive(),
    due: instant,
  }),
]);
export const eventSchema = z.strictObject({
  orders: z.array(z.string().regex(/^sha256:[a-f0-9]{64}$/)).optional(),
  agreement: z.string().trim().min(1).optional(),
  id,
  at: instant,
  title: id,
  description: z.string().trim().min(1).max(16000),
  participants: z.array(id),
  locations: z.array(tile),
  delivery: z.array(z.strictObject({ country: id, at: instant })).optional(),
  changes: z.array(effect),
});
export const historyPlan = z.strictObject({ branch: id, base: id, until: instant, events: z.array(eventSchema) });
export type Plan = z.output<typeof historyPlan>;
export type RecordInput = {
  version?: 2;
  signatures?: readonly (readonly { country: string; office?: string }[])[];
  plan: Plan;
  start: string;
  day: number;
  date: string;
};
export function check(test: unknown, msg: string): asserts test {
  if (!test) throw new Error(msg);
}
export type Event = Plan["events"][number];
export type Change<K extends Event["changes"][number]["kind"]> = Extract<Event["changes"][number], { kind: K }>;
