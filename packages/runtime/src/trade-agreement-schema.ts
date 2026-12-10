import { z } from "zod";

const id = z.string().min(1).max(160);
const month = z.number().int().positive();
export const agreementTermsSchema = z.strictObject({
  countries: z.tuple([id, id]),
  corridors: z.array(id).min(1).max(64),
  from_month: month,
  through_month: month,
  clearing: z.strictObject({ buyer: id, seller: id, currency: id, goods: z.array(id).min(1).max(64) }).optional(),
});
