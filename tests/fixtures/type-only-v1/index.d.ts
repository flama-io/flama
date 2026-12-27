export interface Order {
  readonly id: string;
  total: number;
}

export type OrderStatus = "open" | "paid";

export interface OrderLine {
  readonly sku: string;
  readonly quantity: number;
}
