/** DEV HARNESS ONLY — base44 stand-in. Isolated test rows; no network. */
export const created = [];
const PRODUCTS = [
  // is_active matters: the catalogue filters on it.
  { id: "TEST-P-1", name: "מוצר בדיקה — כוסות", sku: "TST-1", category: "בדיקה",
    sell_price: 60, buy_price: 2, quantity: 100, unit: "יחידה", is_active: true },
];
const CUSTOMERS = [
  { id: "TEST-C-1", name: "לקוח בדיקה", discount_percent: 0, customer_type: "עסקי" },
];
const list = (rows) => async () => rows;
export const base44 = {
  entities: {
    Product:  { list: list(PRODUCTS),  filter: list(PRODUCTS) },
    Customer: { list: list(CUSTOMERS), filter: list(CUSTOMERS) },
    Order: {
      list: list([]),
      create: async (p) => { created.push(p); return { id: "TEST-ORDER-1", ...p }; },
    },
    Setting: { list: list([]) },
    Category: { list: list([{ id: "TEST-CAT", name: "בדיקה" }]) },
    Invoice: { list: list([]) },
    BusinessSettings: { list: list([]) },
  },
};
