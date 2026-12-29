import { useState, useEffect } from "react";
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  Modal,
  Share,
  useWindowDimensions,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router } from "expo-router";
import { Printer, Check, RefreshCw, ChefHat, Receipt, Utensils, Pencil, UtensilsCrossed, ShoppingBag, Undo2, QrCode, Bell, BellOff, Combine, MapPin, HandPlatter, Clock, MessageCircle, Footprints } from "lucide-react-native";
import { useOrders } from "../../../context/OrderContext";
import { usePrinter, PrinterRole } from "../../../context/PrinterContext";
import { Order } from "../../../types/order";
import PrinterSelector from "../../../components/PrinterSelector";
import { printReceipt } from "../../../lib/printer";
import {
  latestPrintBatch,
  unprintedEarlierItems,
} from "../../../lib/receiptLayout";
import { useUser } from "@/hooks/useUser";
import { unfinishedPrint, previousTrailText, whenTrailReady } from "../../../lib/printerTrail";
import { itemsSubtotal, orderTotal as orderTotalOf } from "../../../lib/constants";
import { amountCollected, isCorrected, isSplit, unpaidPayers } from "../../../lib/splitBill";
import BatchWarningDialog from "../../../components/BatchWarningDialog";
import { useOrderActions } from "../../../hooks/useOrderActions";
import { formatDayMonth, jakartaDateOf, todayJakarta } from "../../../lib/jakartaDate";
import { useTableRequests } from "../../../context/TableRequestContext";
import { usePushStatus } from "../../../hooks/usePush";
import { useAlarmSwitches } from "../../../hooks/useAlarmSwitches";
import { allowPush } from "../../../lib/push";
import { TABLE_CALL_NAMES } from "../../../types/tables";
import TableRequestQueue from "../../../components/TableRequestQueue";
import { OrderReplySheet } from "../../../components/ReplyBox";
import ServeSheet from "../../../components/ServeSheet";
import MergeOrderDialog from "../../../components/MergeOrderDialog";
import TableStatusSheet from "../../../components/TableStatusSheet";
import TableCheckSheet, { sinceLastOrder } from "../../../components/TableCheckSheet";
import { alarmApplies, lineThresholds, orderKitchenSummary, roundStateLabel } from "../../../lib/kitchenStatus";

function formatRupiah(amount: number): string {
  return "Rp " + Math.round(amount).toLocaleString("id-ID");
}

function orderTotal(order: Order): number {
  return orderTotalOf(itemsSubtotal(order.items), order.discount, order.tax);
}

type OrderCardProps = {
  order: Order;
  onPrintKitchenPress: (order: Order) => void;
  onPrintBillPress: (order: Order) => void;
  onEditPress: (order: Order) => void;
  onCorrectPress: (order: Order) => void;
  onServePress: (order: Order) => void;
  onMergePress: (order: Order) => void;
  /** Which table the order is at: fixes a QR order from the wrong table. */
  onMovePress: (order: Order) => void;
  /** Message the customer. Undefined when no phone is following the order. */
  onReplyPress?: (order: Order) => void;
  onMuteLines: (keys: string[]) => void;
  mutedLines: Set<string>;
  /** The superadmin's kitchen system switch. Off: no served tracking here. */
  kitchenOn: boolean;
};

function useOrderTimer(createdAt: Date) {
  const [elapsedMinutes, setElapsedMinutes] = useState(
    Math.floor((Date.now() - createdAt.getTime()) / 60000)
  );

  useEffect(() => {
    const interval = setInterval(() => {
      setElapsedMinutes(Math.floor((Date.now() - createdAt.getTime()) / 60000));
    }, 60000);
    return () => clearInterval(interval);
  }, [createdAt]);

  return elapsedMinutes;
}

/**
 * Minutes since `since`, coloured by two thresholds. Measures the kitchen wait
 * (oldest printed, unserved line, 10/20) where line timing exists, and the
 * order's age (30/60) on an order with none.
 */
function TimerDot({ since, warnAt, alarmAt }: { since: Date; warnAt: number; alarmAt: number }) {
  const elapsed = useOrderTimer(since);
  const color = elapsed < warnAt ? "#22c55e" : elapsed < alarmAt ? "#eab308" : "#ef4444";
  const label = elapsed >= 60 ? `${Math.floor(elapsed / 60)}j ${elapsed % 60}m` : `${elapsed}m`;

  return (
    <View style={{ flexDirection: "row", alignItems: "center", marginLeft: 6, gap: 4 }}>
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />
      <Text style={{ fontSize: 11, fontWeight: "600", color }}>{label}</Text>
    </View>
  );
}


/**
 * The previous session's print trail, on screen. The trail is written for a
 * tablet at the till with no console attached, so a console.warn is not a way
 * to read it -- this and the share sheet are.
 */
function PrintTrailDialog({
  visible, step, text, onClose,
}: {
  visible: boolean;
  step: string | null;
  text: string;
  onClose: () => void;
}) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View className="flex-1 bg-black/40 items-center justify-center px-8">
        <View className="w-full bg-white rounded-3xl px-6 py-5">
          <Text className="text-base font-extrabold text-gray-700">Rincian cetak terakhir</Text>
          <Text className="text-xs font-bold text-gray-400 mt-2">
            Aplikasi berhenti di langkah &quot;{step}&quot;.
          </Text>

          <ScrollView className="bg-gray-50 border border-gray-100 rounded-2xl px-4 py-3 mt-3 max-h-64">
            <Text className="text-[10px] font-bold text-gray-500">{text || "(kosong)"}</Text>
          </ScrollView>

          <View className="flex-row gap-3 mt-5">
            <TouchableOpacity onPress={onClose} className="flex-1 bg-gray-100 rounded-2xl py-3 items-center">
              <Text className="text-sm font-extrabold text-gray-500">Tutup</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => {
                // Nothing to do if the sheet is dismissed, and a rejection here
                // must not take down the screen reporting the crash.
                Share.share({ message: text }).catch(() => {});
              }}
              className="flex-1 bg-orange-400 rounded-2xl py-3 items-center"
            >
              <Text className="text-sm font-extrabold text-white">Kirim</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

/**
 * Below this the cashier is on a phone: the card's action icons move to a row
 * of their own and the header's chips wrap under the title, since neither fits
 * beside the order name at 390-412 px. A tablet keeps everything on one line.
 */
const PHONE_MAX_WIDTH = 600;

function OrderCard({
  order,
  onPrintKitchenPress,
  onPrintBillPress,
  onEditPress,
  onCorrectPress,
  onServePress,
  onMergePress,
  onMovePress,
  onReplyPress,
  onMuteLines,
  mutedLines,
  kitchenOn,
}: OrderCardProps) {
  const isPaid = order.status === "paid";
  const narrow = useWindowDimensions().width < PHONE_MAX_WIDTH;

  // Kitchen status, counted from the lines (lib/kitchenStatus.ts). The timer
  // hook re-renders the card every minute so the waits move.
  useOrderTimer(order.createdAt);
  const kitchen = orderKitchenSummary(order, Date.now(), kitchenOn);
  const rings = alarmApplies(order);
  const overdue = rings && kitchen.overdue;
  const oldestWaiting = order.items
    .filter((i) => i.isSent && !i.isCancelled && i.quantity > 0 && !i.servedAt && i.sentAt)
    .map((i) => i.sentAt as Date)
    .sort((a, b) => a.getTime() - b.getTime())[0];
  const hasTiming = order.items.some((i) => i.sentAt);
  // Null when the superadmin has turned the waiting timer off: no dot at all.
  const limits = lineThresholds();

  // A split bill stays 'unpaid' until the last payer settles, so an order that
  // is two-thirds paid looks identical to one nobody has touched. The card is
  // where a cashier decides what still needs chasing, so it has to say.
  const split = isSplit(order);
  const settled = order.payments.filter((p) => p.reopenSeq === order.reopenSeq).length;
  const outstanding = split ? unpaidPayers(order).length : 0;

  // A reopened order is back in the unpaid list looking exactly like a fresh
  // one, which it very much is not: money has already changed hands on it and
  // the cashier is part-way through fixing it. Say so, and say how much is
  // already in the till, because that is what the difference is worked out from.
  const correcting = isCorrected(order) && !isPaid;
  const alreadyTaken = amountCollected(order);

  // Answered "Sudah pergi" on the table check alarm, and nothing ordered since.
  const leftAt = order.guestsLeftAt?.getTime();
  const guestsLeft = leftAt != null && !order.items.some((i) => i.sentAt && i.sentAt.getTime() > leftAt);

  // The daily number restarts every morning, so "#12" alone is ambiguous once
  // an order from an earlier day is on the list — a correction of one, or a
  // tab nobody closed.
  const orderDay = jakartaDateOf(order.createdAt);
  const earlierDay = orderDay !== todayJakarta() ? `${formatDayMonth(orderDay)} · ` : "";

  // On a phone the icons get a row of their own under the name, still on the
  // right as on the tablet, with room around each so a thumb lands on the
  // right one. The hitSlop only widens the touch area; it draws nothing.
  const tap = narrow ? "p-2" : undefined;
  const actions = (
    <View className={narrow ? "flex-row items-center justify-end gap-1 mt-1.5 -mr-2" : "flex-row items-center gap-5"}>
      <TouchableOpacity hitSlop={8} className={tap} onPress={() => onPrintKitchenPress(order)}>
        <Utensils size={20} color="#FF6B6B" />
      </TouchableOpacity>

      <TouchableOpacity hitSlop={8} className={tap} onPress={() => onPrintBillPress(order)}>
        <Receipt size={20} color={isPaid ? "green" : "#555"} />
      </TouchableOpacity>

      {isPaid && (
        <TouchableOpacity hitSlop={8} className={tap} onPress={() => onCorrectPress(order)}>
          <Undo2 size={19} color="#ffffff" />
        </TouchableOpacity>
      )}

      {!isPaid && !correcting && onReplyPress && (
        <TouchableOpacity
          hitSlop={8}
          className={tap}
          accessibilityLabel="Balas pelanggan"
          onPress={() => onReplyPress(order)}
        >
          <MessageCircle size={19} color="#2563eb" />
        </TouchableOpacity>
      )}

      {!isPaid && !correcting && !split && (
        <TouchableOpacity hitSlop={8} className={tap} onPress={() => onMergePress(order)}>
          <Combine size={19} color="#8b5cf6" />
        </TouchableOpacity>
      )}

      {!isPaid && order.isDineIn && (
        <TouchableOpacity hitSlop={8} className={tap} onPress={() => onMovePress(order)}>
          <MapPin size={19} color="#0ea5e9" />
        </TouchableOpacity>
      )}

      {!isPaid && (
        <>
          <TouchableOpacity hitSlop={8} className={tap} onPress={() => onEditPress(order)}>
            <Pencil size={18} color="#eab308" />
          </TouchableOpacity>

          <TouchableOpacity hitSlop={8} className={tap} onPress={() => router.push(`/(cashier)/payment/${order.id}`)}>
            <Check size={20} color="#22c55e" />
          </TouchableOpacity>
        </>
      )}
    </View>
  );

  return (
    <View
      className={`rounded-2xl px-4 py-4 mb-3 ${
        isPaid
          ? "bg-green-500 shadow shadow-green-600/30"
          : "bg-yellow-100 shadow shadow-yellow-300/20"
      } ${overdue ? "border-4 border-red-500" : ""}`}
    >
      <View className="flex-row items-center justify-between gap-2">
        <View className={`flex-row items-center shrink rounded-xl px-3 py-1.5 ${isPaid ? "bg-white/20" : "bg-white/80"}`}>
          {/* Titled by table, the way staff call an order; the name follows
              when one was given (an order without one carries the table's). */}
          <Text numberOfLines={1} className={`shrink text-sm font-bold ${isPaid ? "text-white" : "text-gray-800"}`}>
            <Text className="font-black">{order.seat}</Text>
            {order.customerName && order.customerName !== order.seat ? ` · ${order.customerName}` : ""}
          </Text>
          {/* How long the table has been waiting for food: since the oldest
              printed line nobody has marked served. An order with no line
              timing at all (printed before it existed, or nothing printed yet)
              falls back to its age. Not on a correction: the order may be from
              last week, and the customer is not waiting. */}
          {!correcting && rings && oldestWaiting && limits && (
            <TimerDot since={oldestWaiting} warnAt={limits.warn} alarmAt={limits.slow} />
          )}
          {!isPaid && !correcting && !hasTiming && limits && (
            <TimerDot since={order.createdAt} warnAt={30} alarmAt={60} />
          )}
        </View>

        {correcting && (
          <View className="bg-orange-100 rounded-lg px-2 py-0.5">
            <Text className="text-[10px] font-extrabold text-orange-700">Koreksi</Text>
          </View>
        )}

        {!isPaid && !correcting && guestsLeft && (
          <View className="bg-red-100 rounded-lg px-2 py-0.5">
            <Text className="text-[10px] font-extrabold text-red-700">Tamu sudah pergi</Text>
          </View>
        )}

        {!isPaid && !correcting && split && (
          <View className="bg-blue-100 rounded-lg px-2 py-0.5">
            <Text className="text-[10px] font-extrabold text-blue-700">
              {settled}/{settled + outstanding} bayar
            </Text>
          </View>
        )}

        {!narrow && actions}
      </View>

      {narrow && actions}

      {correcting && (
        <View className="mt-2 bg-orange-50 rounded-xl px-3 py-2">
          <Text className="text-[11px] font-bold text-orange-800">
            Sudah diterima {formatRupiah(alreadyTaken)}. Perbaiki pesanan, lalu
            selesaikan selisihnya.
          </Text>
        </View>
      )}

      <View className="flex-row items-center justify-between mt-2 px-1 gap-2">
        <View className="flex-row items-center gap-2 flex-1">
          {/* Dine-in vs takeaway drives how the order is handed over, and the
              card gave no sign of it — the two looked identical right up to
              carrying the plates out. Tinted like the name chip so it reads on
              both the paid and unpaid card. */}
          <View
            className={`flex-row items-center gap-1 rounded-lg px-2 py-0.5 ${
              isPaid ? "bg-white/20" : "bg-white/80"
            }`}
          >
            {order.isDineIn ? (
              <UtensilsCrossed size={11} color={isPaid ? "#ffffff" : "#3a7bd5"} />
            ) : (
              <ShoppingBag size={11} color={isPaid ? "#ffffff" : "#f97316"} />
            )}
            <Text
              className={`text-[10px] font-extrabold ${
                isPaid ? "text-white" : order.isDineIn ? "text-blue-600" : "text-orange-600"
              }`}
            >
              {order.isDineIn ? "Di Tempat" : "Bawa Pulang"}
            </Text>
          </View>

          {/* Came from, or was joined by, a QR order at the table. */}
          {order.tableId != null && (
            <View className={`rounded-lg px-1.5 py-0.5 ${isPaid ? "bg-white/20" : "bg-white/80"}`}>
              <QrCode size={11} color={isPaid ? "#ffffff" : "#f97316"} />
            </View>
          )}

          <Text
            numberOfLines={1}
            className={`text-xs font-bold flex-1 ${isPaid ? "text-white/70" : "text-gray-400"}`}
          >
            {/* The number printed at the top of the kitchen ticket, so an
                order called out by number can be found here. */}
            #{order.dailyNumber ?? order.id} · {earlierDay}
            {order.isDineIn ? "Makan di tempat" : "Bawa pulang"}
          </Text>
        </View>

        <Text className={`text-xs font-bold ${isPaid ? "text-white/70" : "text-gray-400"}`}>
          {formatRupiah(orderTotal(order))}
        </Text>
      </View>

      {/* Kitchen status: the order's chip, then one row per round that is not
          yet all served. The kitchen/bar monitor marks lines served; "Diantar"
          is the cashier's backup when nobody was at it. With the kitchen
          system off (superadmin), as before kitchen status existed: only
          whether each round is printed, and no "Diantar". */}
      {!correcting && kitchen.totalQty > 0 && (kitchenOn ? !isPaid || kitchen.cookingQty > 0 : !isPaid) && (
        <View className="mt-2">
          <View className="flex-row items-center justify-between gap-2">
            <View
              className={`rounded-lg px-2 py-0.5 ${
                kitchen.tone === "served"
                  ? "bg-green-100"
                  : kitchen.tone === "unprinted"
                  ? "bg-gray-200"
                  : kitchen.tone === "paid"
                  ? "bg-white/20"
                  : "bg-blue-100"
              }`}
            >
              <Text
                className={`text-[11px] font-extrabold ${
                  kitchen.tone === "served"
                    ? "text-green-700"
                    : kitchen.tone === "unprinted"
                    ? "text-gray-600"
                    : kitchen.tone === "paid"
                    ? "text-white"
                    : "text-blue-700"
                }`}
              >
                {kitchen.label}
              </Text>
            </View>

            {kitchenOn && kitchen.cookingQty + kitchen.servedQty > 0 && (
              <TouchableOpacity
                onPress={() => onServePress(order)}
                className="bg-green-500 rounded-lg px-3 py-1.5"
              >
                <Text className="text-xs font-extrabold text-white">Diantar…</Text>
              </TouchableOpacity>
            )}
          </View>

          {kitchen.rounds
            .filter((r) => (kitchenOn ? r.state !== "served" : r.state === "unprinted"))
            .map((r) => {
              const overdueKeys = r.lines.filter((l) => l.overdue).map((l) => l.key);
              const roundOverdue = rings && r.overdue;
              const allMuted = overdueKeys.every((k) => mutedLines.has(k));
              return (
                <View
                  key={r.printBatch}
                  className={`flex-row items-center justify-between mt-1.5 rounded-xl px-3 py-2 ${
                    roundOverdue ? "bg-red-50" : "bg-white/70"
                  }`}
                >
                  <Text
                    className={`text-xs font-extrabold flex-1 ${roundOverdue ? "text-red-600" : "text-gray-600"}`}
                  >
                    {r.label} · {roundStateLabel(r, kitchenOn)}
                    {r.waitingMinutes != null ? ` · ${r.waitingMinutes} mnt` : ""}
                  </Text>
                  {roundOverdue && (
                    <TouchableOpacity
                      onPress={() => onMuteLines(overdueKeys)}
                      disabled={allMuted}
                      className="px-2 py-1"
                    >
                      {allMuted ? <BellOff size={16} color="#9ca3af" /> : <Bell size={16} color="#ef4444" />}
                    </TouchableOpacity>
                  )}
                </View>
              );
            })}
        </View>
      )}
    </View>
  );
}

export default function CashierHomeScreen() {
  const { orders, loading, error, refetch, markItemsSent, markItemsServed, setServedUnits, mergeOrders } = useOrders();
  const { requests, missed, calls, queueOpen, setQueueOpen, mutedLines, muteLines, settings, tables, kitchenEnabled, orderReplies, replyToOrder, checks } =
    useTableRequests();
  const push = usePushStatus();
  const { anyOff: alarmsOff } = useAlarmSwitches("cashier");

  // The Meja sheet: open/close tables for QR ordering, or (with an order)
  // move that order to another table.
  const [tablesOpen, setTablesOpen] = useState(false);
  const [moveOrder, setMoveOrder] = useState<Order | null>(null);
  const [checksOpen, setChecksOpen] = useState(false);
  const pendingCalls = calls.filter((c) => c.status === "pending");
  const acceptedCalls = calls.filter((c) => c.status === "accepted");
  const openTableCount = tables.filter((t) => t.openReason != null).length;

  // The order a just-accepted table request went into, waiting for the order
  // list to catch up so its kitchen ticket can print. A closure over `orders`
  // would still hold the list from before the accept.
  const [printAfterAccept, setPrintAfterAccept] = useState<number | null>(null);

  // The order whose "Diantar…" sheet is open, by id so the sheet follows the
  // live order as the monitor marks lines on another tablet.
  const [serveOrderId, setServeOrderId] = useState<number | null>(null);
  const [mergeSource, setMergeSource] = useState<Order | null>(null);
  const [replyOrder, setReplyOrder] = useState<Order | null>(null);
  const { cashierPrinter, kitchenPrinter, setPrinter } = usePrinter();

  const [printerSelectorVisible, setPrinterSelectorVisible] = useState(false);
  const [printerSelectorRole, setPrinterSelectorRole] = useState<PrinterRole>("cashier");
  
  // Keep track of which order AND which type of print is pending
  const [pendingPrintOrder, setPendingPrintOrder] = useState<Order | null>(null);
  const [pendingPrintType, setPendingPrintType] = useState<"kitchen" | "bill" | null>(null);
  
  const [printing, setPrinting] = useState(false);
  const [printError, setPrintError] = useState<string | null>(null);

  // The previous session's unfinished print: the step it stopped on, and the
  // whole trail behind it.
  const [trailStep, setTrailStep] = useState<string | null>(null);
  const [trailText, setTrailText] = useState("");
  const [trailOpen, setTrailOpen] = useState(false);
  const [trailSeen, setTrailSeen] = useState(false);

  // Set when a kitchen print would silently leave an earlier batch unprinted.
  const [skippedBatchOrder, setSkippedBatchOrder] = useState<Order | null>(null);

  // "order id:batch" for warnings the cashier has already accepted. The ticket
  // is normally printed three times in a row, for the bar, the kitchen and one
  // more station, and asking again on the second and third copy would train
  // people to dismiss it without reading. Adding a new batch produces a new key
  // and the warning comes back.
  const [acknowledgedSkips, setAcknowledgedSkips] = useState<Set<string>>(new Set());

  // Edit and Koreksi, shared with the order detail screen.
  const { edit: handleEdit, correct: handleCorrect, dialogs: orderActionDialogs } = useOrderActions();

  const narrow = useWindowDimensions().width < PHONE_MAX_WIDTH;

  const unpaid = orders.filter((o) => o.status === "unpaid");
  const paid = orders.filter((o) => o.status === "paid");
  
  const { user, loading: userLoading } = useUser();

  // A print that never reached an end state means the previous session stopped
  // in the middle of one — the app was killed while printing. Say so on the
  // next start, because otherwise the only witness is whoever was standing at
  // the till, and "it closed by itself" is all we ever get back.
  useEffect(() => {
    let active = true;

    whenTrailReady().then(() => {
      if (!active) return;

      const step = unfinishedPrint();
      if (!step) return;

      // Still to the console, which is the easier copy on the rare occasion
      // metro is attached.
      console.warn("Previous print trail:\n" + previousTrailText());
      setTrailText(previousTrailText());
      setTrailStep(step);
    });

    return () => {
      active = false;
    };
  }, []);

  // Unified handler to route to the correct printer logic
  const handlePrint = async (order: Order, type: "kitchen" | "bill") => {
    // The "Sedang mencetak" indicator is an inline banner, not a blocking
    // overlay, so nothing stopped a second tap from opening a second connection
    // to the same device mid-print — two tickets out of the printer, and
    // markItemsSent running twice.
    if (printing) return;

    setPrintError(null);

    // A kitchen ticket only ever covers the newest batch, so items added in a
    // batch that was never printed would just disappear. Ask before that
    // happens, ahead of the printer prompt so cancelling costs nothing.
    const skipKey = `${order.id}:${latestPrintBatch(order)}`;
    if (
      type === "kitchen" &&
      !acknowledgedSkips.has(skipKey) &&
      unprintedEarlierItems(order).length > 0
    ) {
      setSkippedBatchOrder(order);
      return;
    }

    await continuePrint(order, type);
  };

  const continuePrint = async (order: Order, type: "kitchen" | "bill") => {
    if (type === "kitchen" && !kitchenPrinter) {
      setPendingPrintOrder(order);
      setPendingPrintType("kitchen");
      setPrinterSelectorRole("kitchen");
      setPrinterSelectorVisible(true);
      return;
    }

    if (type === "bill" && !cashierPrinter) {
      setPendingPrintOrder(order);
      setPendingPrintType("bill");
      setPrinterSelectorRole("cashier");
      setPrinterSelectorVisible(true);
      return;
    }

    await doPrint(order, type);
  };

  const doPrint = async (order: Order, type: "kitchen" | "bill", specificPrinter?: { name: string; address: string }) => {
    // A receipt carries the cashier's name, so there is nothing to print
    // without one. This used to be expressed as `if (type === "kitchen" && user)
    // ... else if (user)`, which meant a null user matched neither branch and
    // fell out of the function having done nothing: no receipt, no error, just
    // the "Sedang mencetak" flash. Say what happened instead.
    if (!user) {
      setPrintError(
        userLoading
          ? "Memuat data pengguna, coba lagi sebentar lagi."
          : "Tidak bisa mencetak: data pengguna tidak tersedia. Coba masuk ulang."
      );
      return;
    }

    setPrinting(true);
    setPrintError(null);

    let printErr = null;

    // Every exit from here has to clear `printing`, including the ones nobody
    // planned for: handlePrint refuses to start while it is set, so a single
    // throw on the way out left the print buttons dead for the rest of the
    // session — no spinner, no error, nothing happening on any tap. The only
    // way back was force-closing the app.
    try {
      if (type === "kitchen") {
        const targetPrinter = specificPrinter || kitchenPrinter;
        const { error } = await printReceipt(order, null, targetPrinter, user); // Passing null to cashier to prevent dual-printing
        printErr = error;

        // Mark the lines as sent once the ticket is physically printed.
        if (!error) {
          const { error: updateError } = await markItemsSent(order.id, latestPrintBatch(order));

          if (updateError) {
            // The ticket is already out of the printer, so surface the mismatch
            // rather than letting the two states diverge silently.
            printErr = "Berhasil dicetak, tetapi gagal memperbarui status 'terkirim' di sistem.";
          }
        }

      } else {
        const targetPrinter = specificPrinter || cashierPrinter;
        const { error } = await printReceipt(order, targetPrinter, null, user); // Passing null to kitchen to prevent dual-printing
        printErr = error;
      }
    } catch (e) {
      printErr = `Gagal mencetak: ${e instanceof Error && e.message ? e.message : "kesalahan tidak diketahui"}.`;
    } finally {
      setPrinting(false);
    }

    if (printErr) {
      // If it's our custom string error, show that. Otherwise show the default connection error.
      setPrintError(typeof printErr === "string" ? printErr : `Gagal mencetak ${type === "kitchen" ? "dapur" : "bon"}. Pastikan printer menyala dan terhubung.`);
    }
  };

  // Print the accepted request's kitchen ticket once its lines are in the list.
  // Goes through handlePrint, so the stranded-batch warning and the printer
  // picker apply exactly as for a tap on the card.
  useEffect(() => {
    if (printAfterAccept == null) return;
    const order = orders.find((o) => o.id === printAfterAccept);
    if (!order) return;
    const batch = latestPrintBatch(order);
    if (!order.items.some((i) => i.printBatch === batch && !i.isSent)) return;
    setPrintAfterAccept(null);
    handlePrint(order, "kitchen");
    // handlePrint is recreated every render; the guard above is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orders, printAfterAccept]);

  // If the list never shows the order (a failed refetch), stop waiting; the
  // cashier can still print from the card.
  useEffect(() => {
    if (printAfterAccept == null) return;
    const t = setTimeout(() => setPrintAfterAccept(null), 20000);
    return () => clearTimeout(t);
  }, [printAfterAccept]);

  const handlePrinterConnected = async (role: PrinterRole, device: { name: string; address: string }) => {
    setPrinter(role, device);

    // If there is a pending print, and the newly connected printer matches what we were waiting for
    if (pendingPrintOrder && pendingPrintType) {
      if (
        (pendingPrintType === "kitchen" && role === "kitchen") ||
        (pendingPrintType === "bill" && role === "cashier")
      ) {
        await doPrint(pendingPrintOrder, pendingPrintType, device);
      }
      
      setPendingPrintOrder(null);
      setPendingPrintType(null);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-gray-100">
      {/* Header. On a phone the chips go on their own line under the title. */}
      <View className={narrow ? "px-5 pt-4 pb-3 gap-2" : "flex-row items-center justify-between px-5 pt-4 pb-3"}>
        <View className="flex-row items-center gap-2">
          <Text className="text-blue-500 text-xl font-black">✛</Text>
          <Text className="text-2xl font-black text-gray-900">Pesanan</Text>
        </View>

        {/* Saved printers — NOT a connection status.
            
            These come from AsyncStorage and only record which printer each role
            should print to. Nothing here is connected: the Bluetooth link is
            opened at print time, in printReceipt. Styling them as a lit-up
            accent with a bare device name read as "connected to TP-806", so a
            pairing from days earlier looked live even with the printer switched
            off. Naming the role and keeping the chip neutral makes it a setting
            again, which is all it ever was.
            
            The module cannot honestly do better: isDeviceConnected() never
            settles its Promise when mService is null (the state on every cold
            start), and getConnectedDeviceAddress() returns the last address
            connected rather than a live one.

            Closed while a print is running: the picker opens its own connection,
            and doing that on top of an in-flight print is exactly the overlap
            the native module mishandles. It is also what a cashier reaches for
            when a print seems stuck, which is the worst possible moment. */}
        <View className={narrow ? "flex-row flex-wrap gap-2" : "flex-row gap-2"}>
          {/* Something is silent on this tablet: say so where the cashier looks
              all day, not only on Profil where it was switched off. */}
          {alarmsOff && (
            <TouchableOpacity
              onPress={() => router.push("/(cashier)/(tabs)/profile")}
              accessibilityLabel="Ada bunyi alarm yang dimatikan"
              className="items-center justify-center px-2.5 py-1.5 rounded-xl bg-amber-100"
            >
              <BellOff size={14} color="#b45309" />
            </TouchableOpacity>
          )}

          {/* Only once tables exist: a cafe not using QR ordering never sees it. */}
          {tables.length > 0 && (
            <TouchableOpacity
              onPress={() => setTablesOpen(true)}
              className="flex-row items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-green-100"
            >
              <QrCode size={13} color="#16a34a" />
              <Text className="text-xs font-extrabold text-green-700">
                Meja · {openTableCount} buka
              </Text>
            </TouchableOpacity>
          )}

          <TouchableOpacity
            onPress={() => { setPrinterSelectorRole("cashier"); setPrinterSelectorVisible(true); }}
            disabled={printing}
            className={`flex-row items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-gray-100 ${printing ? "opacity-40" : ""}`}
          >
            <Printer size={13} color={cashierPrinter ? "#555" : "#bbb"} />
            <Text numberOfLines={1} className="text-xs font-extrabold text-gray-400 max-w-[104px]">
              Kasir ·{" "}
              <Text className={cashierPrinter ? "text-gray-700" : "text-gray-400"}>
                {cashierPrinter ? cashierPrinter.name : "-"}
              </Text>
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => { setPrinterSelectorRole("kitchen"); setPrinterSelectorVisible(true); }}
            disabled={printing}
            className={`flex-row items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-gray-100 ${printing ? "opacity-40" : ""}`}
          >
            <ChefHat size={13} color={kitchenPrinter ? "#555" : "#bbb"} />
            <Text numberOfLines={1} className="text-xs font-extrabold text-gray-400 max-w-[104px]">
              Dapur ·{" "}
              <Text className={kitchenPrinter ? "text-gray-700" : "text-gray-400"}>
                {kitchenPrinter ? kitchenPrinter.name : "-"}
              </Text>
            </Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Error banners */}
      {(error || printError) && (
        <View className="mx-4 mb-2 bg-red-50 border border-red-100 rounded-2xl px-4 py-3 flex-row items-center justify-between">
          <Text className="text-xs font-bold text-red-500 flex-1">
            {error || printError}
          </Text>
          <TouchableOpacity onPress={() => { refetch(); setPrintError(null); }}>
            <RefreshCw size={16} color="#ef4444" />
          </TouchableOpacity>
        </View>
      )}

      {/* Customer requests: named, so the cashier can send someone without
          opening the queue. Accepted ones stay until marked Selesai. */}
      {calls.length > 0 && (
        <TouchableOpacity
          onPress={() => setQueueOpen(true)}
          className={`mx-4 mb-2 rounded-2xl px-4 py-3 flex-row items-center justify-between gap-3 ${
            pendingCalls.length > 0 ? "bg-violet-600" : "bg-violet-100"
          }`}
        >
          <View className="flex-row items-center gap-2 flex-1">
            <HandPlatter size={18} color={pendingCalls.length > 0 ? "#ffffff" : "#6d28d9"} />
            <Text
              numberOfLines={2}
              className={`text-sm font-extrabold flex-1 ${pendingCalls.length > 0 ? "text-white" : "text-violet-700"}`}
            >
              {pendingCalls.length > 0
                ? pendingCalls
                    .slice(0, 3)
                    .map((c) => `${c.tableLabel}: ${TABLE_CALL_NAMES[c.kind] ?? "Lainnya"}`)
                    .join(" · ") + (pendingCalls.length > 3 ? ` · +${pendingCalls.length - 3} lagi` : "")
                : `${acceptedCalls.length} permintaan sedang ditangani`}
            </Text>
          </View>
          <Text className={`text-sm font-extrabold ${pendingCalls.length > 0 ? "text-white" : "text-violet-700"}`}>
            Lihat
          </Text>
        </TouchableOpacity>
      )}

      {/* QR table orders waiting for the cashier. The alarm keeps ringing
          until this is opened. */}
      {requests.length > 0 && (
        <TouchableOpacity
          onPress={() => setQueueOpen(true)}
          className="mx-4 mb-2 bg-orange-500 rounded-2xl px-4 py-3 flex-row items-center justify-between gap-3"
        >
          <View className="flex-row items-center gap-2 flex-1">
            <Bell size={18} color="#ffffff" />
            <Text className="text-sm font-extrabold text-white">
              {requests.length} pesanan meja menunggu
            </Text>
          </View>
          <Text className="text-sm font-extrabold text-white">Lihat</Text>
        </TouchableOpacity>
      )}

      {/* Orders that expired with nobody accepting them. No sound of its own:
          it stays until each one is ticked off in the queue. */}
      {missed.length > 0 && (
        <TouchableOpacity
          onPress={() => setQueueOpen(true)}
          className="mx-4 mb-2 bg-red-600 rounded-2xl px-4 py-3 flex-row items-center justify-between gap-3"
        >
          <View className="flex-row items-center gap-2 flex-1">
            <Clock size={18} color="#ffffff" />
            <Text numberOfLines={2} className="text-sm font-extrabold text-white flex-1">
              {missed.length} pesanan meja terlewat:{" "}
              {missed.slice(0, 3).map((r) => r.tableLabel).join(", ")}
              {missed.length > 3 ? `, +${missed.length - 3} lagi` : ""}
            </Text>
          </View>
          <Text className="text-sm font-extrabold text-white">Lihat</Text>
        </TouchableOpacity>
      )}

      {/* Tables with an unpaid bill and no new order for a while. Stays until
          someone answers for each one. */}
      {checks.length > 0 && (
        <TouchableOpacity
          onPress={() => setChecksOpen(true)}
          className="mx-4 mb-2 bg-teal-600 rounded-2xl px-4 py-3 flex-row items-center justify-between gap-3"
        >
          <View className="flex-row items-center gap-2 flex-1">
            <Footprints size={18} color="#ffffff" />
            <Text numberOfLines={2} className="text-sm font-extrabold text-white flex-1">
              {checks.length === 1
                ? `${checks[0].label}: ${sinceLastOrder(checks[0])} tanpa pesanan baru. Cek mejanya.`
                : `Cek ${checks.length} meja: ${checks
                    .slice(0, 3)
                    .map((c) => `${c.label} (${sinceLastOrder(c)})`)
                    .join(", ")}${checks.length > 3 ? `, +${checks.length - 3} lagi` : ""}`}
            </Text>
          </View>
          <Text className="text-sm font-extrabold text-white">Lihat</Text>
        </TouchableOpacity>
      )}

      {/* Only when someone said no to Android's question: the tablet then looks
          fine and stays silent the moment its screen locks. */}
      {push === "denied" && (
        <TouchableOpacity
          onPress={allowPush}
          className="mx-4 mb-2 bg-amber-100 rounded-2xl px-4 py-2.5 flex-row items-center gap-2"
        >
          <BellOff size={14} color="#b45309" />
          <Text className="text-xs font-bold text-amber-800 flex-1">
            Tablet ini tidak berbunyi saat layarnya terkunci
          </Text>
          <Text className="text-xs font-extrabold text-amber-800">Izinkan</Text>
        </TouchableOpacity>
      )}

      {requests.length === 0 && settings && !settings.enabled && (
        <TouchableOpacity
          onPress={() => setQueueOpen(true)}
          className="mx-4 mb-2 bg-gray-200 rounded-2xl px-4 py-2.5 flex-row items-center gap-2"
        >
          <QrCode size={14} color="#6b7280" />
          <Text className="text-xs font-bold text-gray-500 flex-1">Pesan lewat QR sedang dijeda</Text>
          <Text className="text-xs font-extrabold text-gray-500">Atur</Text>
        </TouchableOpacity>
      )}

      {/* An unfinished print from the previous session. Tappable, because the
          trail is the only witness we get and it has to be readable from the
          device itself. */}
      {trailStep && !trailSeen && (
        <TouchableOpacity
          onPress={() => setTrailOpen(true)}
          className="mx-4 mb-2 bg-amber-50 border border-amber-100 rounded-2xl px-4 py-3 flex-row items-center justify-between gap-3"
        >
          <View className="flex-1">
            <Text className="text-xs font-bold text-amber-700">
              Cetak sebelumnya tidak selesai. Aplikasi mungkin tertutup saat mencetak.
            </Text>
            <Text className="text-[10px] font-bold text-amber-500 mt-1">
              Ketuk untuk lihat dan kirim rinciannya
            </Text>
          </View>
          <Text className="text-xs font-extrabold text-amber-400">Lihat</Text>
        </TouchableOpacity>
      )}

      {/* Printing indicator */}
      {printing && (
        <View className="mx-4 mb-2 bg-blue-50 border border-blue-100 rounded-2xl px-4 py-3 flex-row items-center gap-2">
          <ActivityIndicator size="small" color="#3a7bd5" />
          <Text className="text-xs font-bold text-blue-500">Sedang mencetak...</Text>
        </View>
      )}

      {/* Loading */}
      {loading ? (
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator size="large" color="#3a7bd5" />
          <Text className="text-gray-400 font-bold text-sm mt-3">Memuat pesanan...</Text>
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 100 }}
          showsVerticalScrollIndicator={false}
        >
          {orders.length === 0 && (
            <View className="items-center mt-24">
              <Text className="text-gray-300 font-bold text-sm">Belum ada pesanan.</Text>
            </View>
          )}
          {unpaid.map((o) => (
            <OrderCard 
              key={o.id} 
              order={o} 
              onPrintKitchenPress={(order) => handlePrint(order, "kitchen")}
              onPrintBillPress={(order) => handlePrint(order, "bill")}
              onEditPress={handleEdit}
              onCorrectPress={handleCorrect}
              onServePress={(order) => setServeOrderId(order.id)}
              kitchenOn={kitchenEnabled}
              onMergePress={setMergeSource}
              onMovePress={setMoveOrder}
              onReplyPress={orderReplies.has(o.id) ? setReplyOrder : undefined}
              onMuteLines={muteLines}
              mutedLines={mutedLines}
            />
          ))}
          {paid.map((o) => (
            <OrderCard 
              key={o.id} 
              order={o} 
              onPrintKitchenPress={(order) => handlePrint(order, "kitchen")}
              onPrintBillPress={(order) => handlePrint(order, "bill")}
              onEditPress={handleEdit}
              onCorrectPress={handleCorrect}
              onServePress={(order) => setServeOrderId(order.id)}
              kitchenOn={kitchenEnabled}
              onMergePress={setMergeSource}
              onMovePress={setMoveOrder}
              onMuteLines={muteLines}
              mutedLines={mutedLines}
            />
          ))}
        </ScrollView>
      )}

      {/* Add New Order */}
      {!loading && (
        <View className="absolute bottom-6 left-4 right-4">
          <TouchableOpacity
            onPress={() => router.push("/(cashier)/new-order")}
            className="w-full bg-cyan-200 rounded-2xl py-4 items-center shadow shadow-cyan-400/20"
          >
            <Text className="text-sm font-extrabold text-gray-600">Tambah order baru</Text>
          </TouchableOpacity>
        </View>
      )}

      {orderActionDialogs}

      <ServeSheet
        order={orders.find((o) => o.id === serveOrderId) ?? null}
        muted={mutedLines}
        onMute={muteLines}
        onToggle={(order, line, served) => markItemsServed(order.id, line.itemIds, served)}
        onServeUnits={(order, line, units) => setServedUnits(order.id, line.itemIds, units)}
        onClose={() => setServeOrderId(null)}
      />

      <MergeOrderDialog
        source={mergeSource}
        orders={orders}
        onMerge={(source, target) => mergeOrders(source.id, target.id)}
        onClose={() => setMergeSource(null)}
      />

      <OrderReplySheet
        order={replyOrder}
        reply={(replyOrder && orderReplies.get(replyOrder.id)) ?? null}
        onSend={replyToOrder}
        onClose={() => setReplyOrder(null)}
      />

      <TableStatusSheet
        visible={tablesOpen || moveOrder != null}
        moveOrder={moveOrder}
        onOpenQueue={() => {
          setTablesOpen(false);
          setQueueOpen(true);
        }}
        onClose={() => {
          setTablesOpen(false);
          if (moveOrder) refetch();
          setMoveOrder(null);
        }}
      />

      <TableCheckSheet visible={checksOpen} onClose={() => setChecksOpen(false)} />

      <TableRequestQueue
        visible={queueOpen}
        onClose={() => setQueueOpen(false)}
        onAccepted={(orderId) => {
          // Close first: the printer picker is a modal of its own and must not
          // open underneath this one.
          setQueueOpen(false);
          setPrintAfterAccept(orderId);
          refetch();
        }}
      />

      {/* An earlier batch was already stranded — report it before printing. */}
      <BatchWarningDialog
        order={skippedBatchOrder}
        title="Ada tambahan yang belum dicetak"
        body="Struk dapur hanya memuat tambahan terakhir. Item berikut sudah masuk pesanan tapi tidak akan ikut tercetak:"
        items={skippedBatchOrder ? unprintedEarlierItems(skippedBatchOrder) : []}
        hint="Cetak struk dapur setiap kali menambah pesanan agar ini tidak terjadi."
        confirmLabel="Cetak saja"
        onCancel={() => setSkippedBatchOrder(null)}
        onConfirm={(order) => {
          setSkippedBatchOrder(null);
          setAcknowledgedSkips((prev) =>
            new Set(prev).add(`${order.id}:${latestPrintBatch(order)}`)
          );
          continuePrint(order, "kitchen");
        }}
      />

      <PrintTrailDialog
        visible={trailOpen}
        step={trailStep}
        text={trailText}
        onClose={() => {
          setTrailOpen(false);
          // Dismisses the banner without discarding the trail, which would
          // otherwise blank the step name through the modal's fade-out.
          setTrailSeen(true);
        }}
      />

      {/* Printer selector */}
      <PrinterSelector
        visible={printerSelectorVisible}
        initialRole={printerSelectorRole}
        onClose={() => { 
          setPrinterSelectorVisible(false); 
          setPendingPrintOrder(null); 
          setPendingPrintType(null);
        }}
        onConnected={handlePrinterConnected}
      />

    </SafeAreaView>
  );
}