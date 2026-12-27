import type { Order } from "shop";

// `Order` is declared by @types/shop, which the app never names: it imports the
// module as `shop`.
export const describeOrder = (order: Order): string => order.id;
