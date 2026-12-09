// The HPP arithmetic for "bahan non-stok" — ingredients costed per portion
// rather than counted out of stock. See docs/database.md#bahan-non-stok.
//
// sales_report_data (supabase/migrations/20261209141737_non_stock_items.sql)
// computes the same figure in SQL, in the same order — portions × price ÷
// portions per unit — so the HPP screens and the owner's reports agree to the
// rupiah. Change one and change the other.

/** What one portion of the item costs, in Rupiah (unrounded). */
export function nonStockCostPerPortion(pricePerUnit: number, portionsPerUnit: number): number {
  return pricePerUnit / portionsPerUnit;
}

/** What a menu's link to the item adds to its raw HPP, in Rupiah (unrounded). */
export function nonStockLineCost(
  portions: number,
  pricePerUnit: number,
  portionsPerUnit: number
): number {
  return (portions * pricePerUnit) / portionsPerUnit;
}
