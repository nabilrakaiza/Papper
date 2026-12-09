export type StockItem = {
  id: number;
  name: string;
  quantity: number;
  unit: string;
  pricePerUnit: number; // in Rupiah (IDR)
  isActive: boolean;
};
/**
 * A "bahan non-stok": an ingredient that counts in HPP but is never counted
 * out per sale (seasoning, sauces, oil). No quantity, no deduction. See
 * docs/database.md#bahan-non-stok.
 */
export type NonStockItem = {
  id: number;
  name: string;
  /** The unit it is bought in: botol, kg, jerigen. */
  unit: string;
  /** Rupiah per unit — the newest purchase's price. */
  pricePerUnit: number;
  /** Roughly how many portions one unit covers. An estimate. */
  portionsPerUnit: number;
  lastPurchaseDate: string | null;
  isActive: boolean;
};
