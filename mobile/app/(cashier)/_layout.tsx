import { Slot } from "expo-router";
import { OrderProvider } from "../../context/OrderContext";
import { PrinterProvider } from "../../context/PrinterContext";
import { TableRequestProvider } from "../../context/TableRequestContext";

export default function CashierLayout() {
  return (
    <PrinterProvider>
      <OrderProvider>
        <TableRequestProvider>
          <Slot />
        </TableRequestProvider>
      </OrderProvider>
    </PrinterProvider>
  );
}