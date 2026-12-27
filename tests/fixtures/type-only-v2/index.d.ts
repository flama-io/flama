export interface Order {
  readonly id: string;
}

export interface OrderLine {
  readonly sku: string;
  readonly quantity: number;
}
