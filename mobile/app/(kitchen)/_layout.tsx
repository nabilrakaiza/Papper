import { Slot } from "expo-router";
import { OrderProvider } from "../../context/OrderContext";

// The kitchen/bar monitor reads the same order list as the cashier, live over
// realtime. Its only write is mark_items_served; the database refuses
// anything else from a `kitchen` account (docs/security.md#role-model).
export default function KitchenLayout() {
  return (
    <OrderProvider>
      <Slot />
    </OrderProvider>
  );
}
