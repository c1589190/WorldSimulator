// 2024 World Development Indicators, snapshot fetched 2026-12-05.
// Values are billions of current USD rounded to three decimals. Population is in people.
export const economies = [
  { id: "US", name: "美国", currency: "USD", gdp: 29298.013, imports: 4113.828, exports: 3215.368, population: 340003797 },
  { id: "GB", name: "英国", currency: "GBP", gdp: 3695.540, imports: 1174.550, exports: 1147.692, population: 69281000 },
  { id: "DE", name: "德国", currency: "EUR", gdp: 4685.593, imports: 1764.438, exports: 1941.431, population: 83516593 },
  { id: "FR", name: "法国", currency: "EUR", gdp: 3160.443, imports: 1081.454, exports: 1071.066, population: 68551653 },
  { id: "NL", name: "荷兰", currency: "EUR", gdp: 1213.936, imports: 867.462, exports: 1001.469, population: 17993485 },
  { id: "BE", name: "比利时", currency: "EUR", gdp: 670.983, imports: 534.805, exports: 532.216, population: 11858610 },
];
export const usdPerUnit = { USD: 1, GBP: 1.2781, EUR: 1.0820 };
export const sources = {
  indicators: "https://api.worldbank.org/v2/country/USA;GBR;DEU;FRA;NLD;BEL/indicator/",
  fx: "https://www.federalreserve.gov/releases/g5a/20250106/",
  invoices: "https://ec.europa.eu/eurostat/web/products-eurostat-news/w/ddn-20250611-1",
  petroleumInvoices: "https://ec.europa.eu/eurostat/statistics-explained/SEPDF/cache/140047.pdf#page=6",
  funding: "https://www.bis.org/publications/cgfs-paper-65-us-dollar-funding-international-perspective",
};
