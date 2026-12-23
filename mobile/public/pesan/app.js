// The customer's QR ordering page.
//
// Reads the table token from ?t=, shows that table's menu, and sends the cart
// to the cashier's queue. Everything goes through four Supabase RPCs as the
// anonymous role — qr_menu, submit_table_order, table_request_status,
// table_bill — which
// check the token themselves and take prices from the menu, never from here.
// Nothing this page sends is trusted; see docs/security.md#table-qr-ordering.
//
// Every value from the server is put on the page with textContent, never
// innerHTML: a menu name or a cashier's rejection reason is text, not markup.
(function () {
  "use strict";

  var config = window.PAPPER_CONFIG || {};
  var token = new URLSearchParams(window.location.search).get("t") || "";
  var storageKey = "papper_pesan_" + token;
  var POLL_MS = 5000;
  var BILL_POLL_MS = 15000;

  var state = {
    menu: [],
    cart: {}, // menu id -> { qty, note }
    canOrder: false,
    tableLabel: "",
    pollTimer: null,
    billTimer: null,
    billAt: 0,
    view: "loading",
    query: "",
  };

  var $ = function (id) { return document.getElementById(id); };

  function tableName(label, area) {
    return area ? area + " · " + label : label;
  }

  function rupiah(n) {
    return "Rp " + Math.round(n).toLocaleString("id-ID");
  }

  function el(tag, props, children) {
    var node = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      if (props[k] == null) return;
      if (k === "text") node.textContent = props[k];
      else if (k === "className") node.className = props[k];
      else if (k.slice(0, 2) === "on") node.addEventListener(k.slice(2), props[k]);
      else node.setAttribute(k, props[k]);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  function show(view) {
    ["loading", "message", "menu", "cart", "status"].forEach(function (v) {
      $("view-" + v).hidden = v !== view;
    });
    $("cart-bar").hidden = view !== "menu" || cartCount() === 0 || !state.canOrder;
    state.view = view;
    // The status view re-renders on every poll; ask for the bill at most every
    // few seconds, not each time.
    if (view !== "menu" && view !== "status") $("table-bill").hidden = true;
    else if (Date.now() - state.billAt > 4000) refreshBill();
    window.scrollTo(0, 0);
  }

  function message(title, body) {
    $("message-title").textContent = title;
    $("message-body").textContent = body;
    show("message");
  }

  function rpc(name, body) {
    return fetch(config.supabaseUrl + "/rest/v1/rpc/" + name, {
      method: "POST",
      headers: {
        apikey: config.anonKey,
        Authorization: "Bearer " + config.anonKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }).then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json();
    });
  }

  // --- menu ----------------------------------------------------------------

  function cartCount() {
    return Object.keys(state.cart).reduce(function (n, id) { return n + state.cart[id].qty; }, 0);
  }

  function cartTotal() {
    return Object.keys(state.cart).reduce(function (sum, id) {
      var item = findMenu(id);
      return sum + (item ? item.price * state.cart[id].qty : 0);
    }, 0);
  }

  function findMenu(id) {
    for (var i = 0; i < state.menu.length; i++) if (String(state.menu[i].id) === String(id)) return state.menu[i];
    return null;
  }

  function setQty(id, qty) {
    if (qty <= 0) delete state.cart[id];
    else state.cart[id] = { qty: Math.min(qty, 20), note: (state.cart[id] && state.cart[id].note) || "" };
    if (!$("view-cart").hidden) renderCart();
    else renderMenu();
  }

  function stepper(item) {
    var line = state.cart[item.id];
    if (!line) {
      return el("div", { className: "stepper" }, [
        el("button", {
          className: "add-only", text: "Tambah", disabled: state.canOrder ? null : "disabled",
          onclick: function () { setQty(item.id, 1); },
        }),
      ]);
    }
    var plus = el("button", { text: "+", "aria-label": "Tambah satu", onclick: function () { setQty(item.id, line.qty + 1); } });
    if (line.qty >= 20) plus.disabled = true;
    return el("div", { className: "stepper" }, [
      el("button", { text: "−", "aria-label": "Kurangi satu", onclick: function () { setQty(item.id, line.qty - 1); } }),
      el("span", { className: "qty", text: String(line.qty) }),
      plus,
    ]);
  }

  // Main dishes, then drinks, then the extras. The names are the app's own
  // (data/menu.ts), but the order is the customer's: the app sorts by station.
  // A category missing here still shows, after these.
  var CATEGORY_ORDER = [
    "Nasi", "Ayam", "Sapi", "Udang", "Ikan", "Steak", "Burger", "Pasta", "Paketan",
    "Coffee", "Drinks", "Milkshake", "Juice",
    "Snacks", "Pastry", "Dessert", "Additions", "Lain Lain",
  ];

  function categoryRank(cat) {
    var i = CATEGORY_ORDER.indexOf(cat);
    return i < 0 ? CATEGORY_ORDER.length : i;
  }

  // --- search ---------------------------------------------------------------

  // Many menu names are in English; customers type Indonesian. Each word here
  // also finds names with a word starting like one of these.
  var ALSO = {
    es: ["ice", "iced"], dingin: ["iced"], panas: ["hot"], hangat: ["hot"],
    kopi: ["coffee"], teh: ["tea"], jus: ["juice"], susu: ["milk"], air: ["water"], krim: ["cream"],
    minuman: ["drinks", "coffee", "juice", "milkshake"],
    ayam: ["chicken"], sapi: ["beef"], daging: ["beef"], nasi: ["rice"], telur: ["egg"], telor: ["telur", "egg"],
    keju: ["cheese"], bawang: ["onion"], kentang: ["fries"], sambal: ["sambel"], sambel: ["sambal"], roti: ["pastry"],
    coklat: ["choco"], cokelat: ["choco", "coklat"], stroberi: ["strawberry"], alpukat: ["avocado"], alpokat: ["avocado"],
    mangga: ["mango"], jeruk: ["orange"], pisang: ["banana"], leci: ["lychee"], jahe: ["ginger"], naga: ["dragon"],
  };

  function words(text) {
    return String(text || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  }

  function startsAny(list, start) {
    return list.some(function (w) { return w.indexOf(start) === 0; });
  }

  // Every typed word must be found in the item's name or category. Short words
  // match only the start of a word, so "es" does not find every "cheese".
  function matches(item, typed) {
    var own = words(item.name).concat(words(item.category));
    return typed.every(function (w) {
      // "es" is a whole word ("Es Coklat") or "iced", not the start of "espresso".
      if (w === "es" ? own.indexOf(w) >= 0 : startsAny(own, w)) return true;
      if (w.length >= 4 && own.some(function (o) { return o.indexOf(w) > 0; })) return true;
      return Object.keys(ALSO).some(function (key) {
        // Also while still typing the word: "mangg" already finds Mango.
        var hit = key === w || (w.length >= 3 && key.indexOf(w) === 0);
        return hit && ALSO[key].some(function (other) { return startsAny(own, other); });
      });
    });
  }

  function setSearch(text) {
    state.query = text;
    if ($("search").value !== text) $("search").value = text;
    $("search-clear").hidden = !text;
  }

  // Bring the results up under the search box when it is typed in from
  // further down the menu.
  function searchChanged() {
    setSearch($("search").value);
    renderMenu();
    var tools = $("menu-tools");
    var top = $("search-info").hidden ? $("menu-list").offsetTop : $("search-info").offsetTop;
    var start = Math.max(0, top - tools.offsetHeight - document.querySelector(".top").offsetHeight - 10);
    if (window.scrollY > start) window.scrollTo(0, start);
  }

  function renderMenu() {
    var list = $("menu-list");
    var nav = $("categories");
    list.textContent = "";
    nav.textContent = "";

    var groups = {};
    var order = [];
    var typed = words(state.query);
    var shown = typed.length ? state.menu.filter(function (m) { return matches(m, typed); }) : state.menu;
    shown.forEach(function (m) {
      if (!groups[m.category]) { groups[m.category] = []; order.push(m.category); }
      groups[m.category].push(m);
    });
    // qr_menu sends them A to Z, which unknown categories keep among themselves.
    order.sort(function (a, b) { return categoryRank(a) - categoryRank(b); });

    order.forEach(function (cat, idx) {
      var anchor = "cat-" + idx;
      nav.appendChild(el("button", {
        text: cat,
        onclick: function (e) {
          Array.prototype.forEach.call(nav.children, function (b) { b.classList.remove("active"); });
          e.currentTarget.classList.add("active");
          var target = document.getElementById(anchor);
          var covered = document.querySelector(".top").offsetHeight + $("menu-tools").offsetHeight;
          if (target) window.scrollTo({ top: target.offsetTop - covered - 6, behavior: "smooth" });
        },
      }));
      var section = el("div", { className: "category", id: anchor }, [el("h3", { text: cat })]);
      groups[cat].forEach(function (item) {
        section.appendChild(el("div", { className: "item" }, [
          el("div", {}, [
            el("div", { className: "name", text: item.name }),
            el("div", { className: "price", text: rupiah(item.price) }),
          ]),
          stepper(item),
        ]));
      });
      list.appendChild(section);
    });

    nav.hidden = typed.length > 0;
    var info = $("search-info");
    info.hidden = typed.length === 0;
    info.textContent = shown.length
      ? shown.length + " menu ditemukan"
      : "Menu \"" + state.query.trim() + "\" tidak ditemukan. Coba kata lain, atau tanya pelayan kami.";

    if (state.menu.length === 0) {
      list.appendChild(el("p", { className: "fineprint", text: "Belum ada menu yang tersedia." }));
    }

    var count = cartCount();
    $("cart-count").textContent = count + " item";
    $("cart-bar-total").textContent = rupiah(cartTotal());
    $("cart-bar").hidden = $("view-menu").hidden || count === 0 || !state.canOrder;
  }

  // --- cart ----------------------------------------------------------------

  function renderCart() {
    var box = $("cart-lines");
    box.textContent = "";
    Object.keys(state.cart).forEach(function (id) {
      var item = findMenu(id);
      if (!item) return;
      var line = state.cart[id];
      var note = el("input", { maxlength: "120", placeholder: "Catatan (mis. tidak pedas)" });
      note.value = line.note;
      note.addEventListener("input", function () { line.note = note.value; });
      box.appendChild(el("div", { className: "line" }, [
        el("div", { className: "row" }, [
          el("div", {}, [
            el("div", { className: "name", text: item.name }),
            el("div", { className: "price", text: rupiah(item.price * line.qty) }),
          ]),
          stepper(item),
        ]),
        note,
      ]));
    });
    $("cart-total").textContent = rupiah(cartTotal());
    if (cartCount() === 0) { showMenu(); }
  }

  function showMenu() {
    setSearch("");
    show("menu");
    renderMenu();
  }

  function showCart() {
    $("submit-error").hidden = true;
    $("confirm-table").hidden = true;
    $("submit").hidden = false;
    $("cart-table").textContent = state.tableLabel;
    show("cart");
    renderCart();
  }

  var REASONS = {
    invalid_table: "QR meja ini sudah tidak berlaku. Silakan pesan ke kasir.",
    paused: "Pesan lewat QR sedang dijeda. Silakan pesan ke kasir.",
    closed: "Pesan lewat QR sedang tutup.",
    too_many_pending: "Masih ada pesanan meja ini yang menunggu kasir. Tunggu sebentar, ya.",
    rate_limited: "Terlalu banyak pesanan dari meja ini dalam waktu singkat. Silakan pesan ke kasir.",
    busy: "Kasir sedang sangat sibuk. Silakan coba lagi sebentar lagi.",
    invalid_items: "Pesanan tidak valid. Periksa jumlahnya (maksimal 20 per menu).",
    too_many_items: "Maksimal 50 item per pesanan.",
    unavailable: "Ada menu yang baru saja habis. Menu sudah diperbarui, periksa lagi pesanan Anda.",
    table_closed: "Meja belum dibuka. Silakan panggil pelayan untuk membuka meja ini, lalu kirim lagi.",
  };

  // First tap on "Kirim": show which table this goes to and ask. The order
  // only leaves on "Ya, kirim".
  function askTable() {
    $("submit-error").hidden = true;
    $("confirm-table-label").textContent = state.tableLabel;
    $("submit").hidden = true;
    $("confirm-table").hidden = false;
  }

  function notMyTable() {
    $("confirm-table").hidden = true;
    $("submit").hidden = false;
    $("submit-error").textContent = "Pindai QR yang ada di meja tempat Anda duduk. Pesanan belum dikirim.";
    $("submit-error").hidden = false;
  }

  function submit() {
    var button = $("confirm-yes");
    button.disabled = true;
    $("submit-error").hidden = true;

    var items = Object.keys(state.cart).map(function (id) {
      var note = state.cart[id].note.trim();
      return { menu_id: Number(id), quantity: state.cart[id].qty, note: note || null };
    });

    rpc("submit_table_order", {
      p_token: token,
      p_items: items,
      p_customer_name: $("customer-name").value.trim() || null,
    }).then(function (res) {
      button.disabled = false;
      $("confirm-table").hidden = true;
      $("submit").hidden = false;
      if (!res || !res.ok) {
        var text = REASONS[res && res.reason] || "Pesanan gagal dikirim. Silakan coba lagi.";
        if (res && res.reason === "closed" && res.opens_at) text += " Buka pukul " + res.opens_at + "–" + res.closes_at + ".";
        $("submit-error").textContent = text;
        $("submit-error").hidden = false;
        if (res && res.reason === "unavailable") {
          if (res.menu_id != null) delete state.cart[res.menu_id];
          loadMenu(true);
        }
        return;
      }
      state.cart = {};
      try { localStorage.setItem(storageKey, res.request_id); } catch (e) { /* private mode */ }
      watchStatus(res.request_id);
    }).catch(function () {
      button.disabled = false;
      $("confirm-table").hidden = true;
      $("submit").hidden = false;
      $("submit-error").textContent = "Tidak ada koneksi. Periksa internet Anda lalu coba lagi.";
      $("submit-error").hidden = false;
    });
  }

  // --- status --------------------------------------------------------------

  var STATUS = {
    pending: ["⏳", "Menunggu kasir", "Pesanan Anda sudah terkirim. Kasir akan memeriksanya sebentar lagi."],
    accepted: ["✅", "Pesanan diterima", "Pesanan Anda sedang disiapkan. Bayar di kasir setelah selesai makan."],
    rejected: ["❌", "Pesanan tidak dapat diproses", "Silakan hubungi pelayan atau kasir."],
    expired: ["⌛", "Belum sempat diproses", "Kasir belum memeriksa pesanan Anda. Silakan panggil pelayan atau pesan ke kasir."],
  };

  // Each accepted item's kitchen state, from table_request_status. Only this
  // request's own items are ever returned. "received" is every line while the
  // superadmin has the kitchen system off: nothing would ever move on from
  // "Sedang dibuat", so the page only says the order is in.
  var KITCHEN = {
    received: ["Diterima", "k-received"],
    waiting: ["Belum diproses", "k-waiting"],
    cooking: ["Sedang dibuat", "k-cooking"],
    served: ["Sudah diantar", "k-served"],
    changed: ["Diubah kasir", "k-changed"],
  };

  // Portions served out of portions still on the order (a line the cashier
  // removed counts for neither).
  function kitchenProgress(items) {
    var total = 0, served = 0, cooking = 0, received = 0;
    items.forEach(function (i) {
      if (!i.kitchen || i.kitchen === "changed") return;
      total += i.quantity;
      if (i.kitchen === "served") served += i.quantity;
      if (i.kitchen === "cooking") cooking += i.quantity;
      if (i.kitchen === "received") received += i.quantity;
    });
    return { total: total, served: served, cooking: cooking, received: received };
  }

  function renderStatus(res) {
    var s = STATUS[res.status] || STATUS.pending;
    var items = res.items || [];
    // The cashier moved this order to another table (or off tables). Only the
    // phone that sent the request sees this; the server gives the new table's
    // name, never its QR. Moved back, it shows as before.
    var moved = res.status === "accepted" && res.moved && !res.paid;
    if (moved) {
      var where = res.moved_to_label && tableName(res.moved_to_label, res.moved_to_area);
      s = where
        ? ["📍", "Pesanan dipindah", "Pesanan Anda sudah dipindah ke " + where + ". Silakan scan QR di " + where + "."]
        : ["📍", "Pesanan dipindah", "Pesanan Anda sudah dipindah oleh kasir. Silakan tanya kasir."];
      items = [];
    }

    if (res.status === "accepted" && !moved) {
      var p = kitchenProgress(items);
      if (res.paid) {
        s = ["💚", "Lunas, terima kasih!", "Pesanan ini sudah dibayar. Sampai jumpa lagi."];
      } else if (p.total > 0 && p.served === p.total) {
        s = ["🍽️", "Semua sudah diantar", "Selamat menikmati. Bayar di kasir setelah selesai makan."];
      } else if (p.cooking > 0 || p.served > 0) {
        s = ["👨‍🍳", "Sedang dibuat", p.served + " dari " + p.total + " sudah diantar."];
      }
    }

    $("status-icon").textContent = s[0];
    $("status-title").textContent = s[1];
    $("status-body").textContent =
      res.status === "rejected" && res.reject_reason ? "Alasan: " + res.reject_reason + ". " + s[2] : s[2];

    var lines = $("status-lines");
    lines.textContent = "";
    items.forEach(function (i) {
      var kids = [];
      if (i.note) kids.push(el("small", { text: "Catatan: " + i.note }));
      var k = i.kitchen && KITCHEN[i.kitchen];
      if (k) kids.push(el("span", { className: "k-badge " + k[1], text: k[0] }));
      var left = el("div", { text: i.quantity + "× " + i.name }, kids);
      lines.appendChild(el("div", { className: "status-line" }, [left, el("div", { text: rupiah(i.price * i.quantity) })]));
    });

    $("order-again").hidden = res.status === "pending" || moved;
    $("moved-close").hidden = !moved;
    show("status");
  }

  // How soon to ask again, or 0 to stop. Pending and cooking change by the
  // minute; once everything is on the table only payment is left, so slow
  // down; once paid, or three hours on, there is nothing more to show.
  var SLOW_POLL_MS = 30000;
  var MAX_WATCH_MS = 3 * 60 * 60 * 1000;
  function nextPoll(res) {
    if (res.status === "pending") return POLL_MS;
    if (res.status !== "accepted" || res.paid) return 0;
    if (res.created_at && Date.now() - new Date(res.created_at).getTime() > MAX_WATCH_MS) return 0;
    var p = kitchenProgress(res.items || []);
    // All on the table, or the kitchen system off: only payment can change.
    return p.total > 0 && p.served + p.received === p.total ? SLOW_POLL_MS : POLL_MS;
  }

  function stopPolling() {
    if (state.pollTimer) { clearTimeout(state.pollTimer); state.pollTimer = null; }
  }

  function watchStatus(requestId) {
    stopPolling();
    var tick = function () {
      rpc("table_request_status", { p_token: token, p_request_id: requestId })
        .then(function (res) {
          if (!res || !res.ok) {
            try { localStorage.removeItem(storageKey); } catch (e) { /* ignore */ }
            showMenu();
            return;
          }
          renderStatus(res);
          var next = nextPoll(res);
          if (next) state.pollTimer = setTimeout(tick, next);
        })
        .catch(function () {
          // Keep trying through a dropped connection; the status is on the server.
          state.pollTimer = setTimeout(tick, POLL_MS * 2);
        });
    };
    tick();
  }

  // --- the table's bill ------------------------------------------------------

  // table_bill answers only while the table is open, and only with this
  // visit's orders. A line partly out reads "1/2 diantar".
  function renderBill(res) {
    var box = $("table-bill");
    var orders = (res && res.ok && res.open && res.orders) || [];
    if (!orders.length || (state.view !== "menu" && state.view !== "status")) {
      box.hidden = true;
      $("bill-jump").hidden = true;
      return;
    }
    var list = $("bill-orders");
    list.textContent = "";
    var total = 0;
    orders.forEach(function (o) {
      var due = o.status === "paid" ? 0 : Math.max(0, (o.total || 0) - (o.paid_amount || 0));
      total += due;
      var head = (o.number ? "#" + o.number + " · " : "") + (o.customer_name || "");
      var kids = [el("div", { className: "bill-order-head" }, [
        el("span", { text: head }),
        el("span", { text: o.status === "paid" ? "Lunas" : rupiah(o.total || 0) }),
      ])];
      (o.lines || []).forEach(function (l) {
        var k = KITCHEN[l.state];
        var badge = k ? k[0] : "";
        if (l.state === "cooking" && l.served_qty > 0) badge = l.served_qty + "/" + l.quantity + " diantar";
        var sub = [];
        if (l.note) sub.push(el("small", { text: "Catatan: " + l.note }));
        if (k) sub.push(el("span", { className: "k-badge " + k[1], text: badge }));
        kids.push(el("div", { className: "status-line" }, [
          el("div", { text: l.quantity + "× " + l.name }, sub),
          el("div", { text: rupiah(l.amount) }),
        ]));
      });
      list.appendChild(el("div", { className: "bill-order" }, kids));
    });
    $("bill-total").textContent = rupiah(total);
    box.hidden = false;
    $("bill-jump").textContent = "Pesanan meja ini · " + rupiah(total) + " ↓";
    $("bill-jump").hidden = state.view !== "menu";
  }

  function refreshBill() {
    if (state.billTimer) { clearTimeout(state.billTimer); state.billTimer = null; }
    if (state.view !== "menu" && state.view !== "status") return;
    state.billAt = Date.now();
    rpc("table_bill", { p_token: token })
      .then(function (res) {
        renderBill(res);
        // Keep it current while the table is open; a closed table has
        // nothing to show until someone orders again.
        if (res && res.ok && res.open && !document.hidden) state.billTimer = setTimeout(refreshBill, BILL_POLL_MS);
      })
      .catch(function () {
        state.billTimer = setTimeout(refreshBill, BILL_POLL_MS * 2);
      });
  }

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) refreshBill();
  });

  // --- start ---------------------------------------------------------------

  function loadMenu(keepView) {
    return rpc("qr_menu", { p_token: token }).then(function (res) {
      if (!res || !res.ok) {
        message("QR tidak berlaku", REASONS.invalid_table);
        return false;
      }
      // "Area Jurang · J3-02": the area helps the customer, and the waiter,
      // find the table. A table with no area shows its label alone.
      state.tableLabel = tableName(res.table_label, res.table_area);
      var head = $("table-label");
      head.textContent = "";
      if (res.table_area) head.appendChild(el("span", { className: "table-area", text: res.table_area + " · " }));
      head.appendChild(document.createTextNode(res.table_label));
      document.title = "Pesan · " + state.tableLabel;
      state.menu = res.menu || [];
      state.canOrder = !!(res.enabled && res.open);

      // Drop anything in the cart that is no longer on the menu.
      Object.keys(state.cart).forEach(function (id) { if (!findMenu(id)) delete state.cart[id]; });

      var notice = $("notice");
      if (!res.enabled) {
        notice.textContent = REASONS.paused;
        notice.hidden = false;
      } else if (!res.open) {
        notice.textContent = "Pesan lewat QR buka pukul " + res.opens_at + "–" + res.closes_at + ". Menu tetap bisa dilihat.";
        notice.hidden = false;
      } else if (res.table_open === false) {
        // Ordering still works: the request reaches the cashier marked as
        // from an unopened table, and is checked before it is accepted.
        notice.textContent = "Meja ini belum dibuka pelayan. Anda tetap bisa memesan. Kasir akan mengecek dulu sebelum pesanan diproses.";
        notice.hidden = false;
      } else {
        notice.hidden = true;
      }
      if (!keepView) showMenu(); else renderMenu();
      return true;
    });
  }

  $("search").addEventListener("input", searchChanged);
  // The results are already there; Cari on the keyboard just puts it away.
  $("search").addEventListener("keydown", function (e) { if (e.key === "Enter") $("search").blur(); });
  $("search-clear").addEventListener("click", function () {
    setSearch("");
    renderMenu();
    $("search").focus();
  });
  $("open-cart").addEventListener("click", showCart);
  $("bill-jump").addEventListener("click", function () {
    $("table-bill").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  $("cart-back").addEventListener("click", showMenu);
  $("submit").addEventListener("click", askTable);
  $("confirm-yes").addEventListener("click", submit);
  $("confirm-no").addEventListener("click", notMyTable);
  $("order-again").addEventListener("click", function () {
    stopPolling();
    try { localStorage.removeItem(storageKey); } catch (e) { /* ignore */ }
    loadMenu();
  });
  // Forget the moved order and show this table's page as anyone would see it.
  $("moved-close").addEventListener("click", function () {
    stopPolling();
    try { localStorage.removeItem(storageKey); } catch (e) { /* ignore */ }
    loadMenu();
  });

  if (!config.supabaseUrl || !config.anonKey) {
    message("Halaman belum siap", "Konfigurasi belum terpasang. Silakan pesan ke kasir.");
    return;
  }
  if (!token) {
    message("QR tidak lengkap", "Pindai ulang QR di meja Anda.");
    return;
  }

  loadMenu(true)
    .then(function (ok) {
      if (!ok) return;
      var saved = null;
      try { saved = localStorage.getItem(storageKey); } catch (e) { /* ignore */ }
      if (saved) watchStatus(saved);
      else showMenu();
    })
    .catch(function () {
      message("Tidak ada koneksi", "Periksa internet Anda, lalu muat ulang halaman ini.");
    });
})();
