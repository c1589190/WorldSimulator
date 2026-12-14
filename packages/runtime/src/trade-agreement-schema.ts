import { z } from "zod";

const id = z.string().regex(/^[^\s\u0000-\u001f]{1,160}$/u);
const month = z.int().positive();
const clause = { id, text:z.string().trim().min(1).max(1600), secret:z.boolean().optional().describe("只给主持与授权签约方") };
const payment = { ...clause, payer:id.describe("援助国或出借国"), currency:id.describe("付款国本币"),
  amount:z.number().positive(), due_month:month.describe("首次拨付的经济月序") };
const agreementClause = z.discriminatedUnion("kind",[
  z.strictObject({...payment,kind:z.literal("aid")}),
  z.strictObject({...payment,kind:z.literal("loan"),repay_month:month,
    interest:z.number().nonnegative().describe("到期利息总额，与本金同币，一次还清")}),
  z.strictObject({...clause,kind:z.literal("sanction"),corridors:z.array(id).min(1).max(64),from_month:month,
    if_breach:id.optional().describe("引用本约的援助或贷款条款编号。省略则到期直接限制指定通道")}),
]);

export const agreementTermsSchema = z.strictObject({
  countries: z.tuple([id, id]),
  corridors: z.array(id).max(64).describe("授予通行的双边线路。纯资金协议可填空数组"),
  from_month: month,
  through_month: month,
  clearing: z.strictObject({ buyer: id, seller: id, currency: id, goods: z.array(id).min(1).max(64) }).optional(),
  visibility: z.enum(["public","secret"]).optional().describe("批准后是否公开。省略则仅限签约方与主持"),
  clauses: z.array(agreementClause).min(1).max(32).optional(),
  replaces: id.optional().describe("改约时填现行协议编号，保留原约国家顺序、起始月与金融条款，调整未付到期日"),
});
