// The customer's QR ordering page.
//
// Reads the table token from ?t=, shows that table's menu, and sends the cart
// to the cashier's queue. Everything goes through seven Supabase RPCs as the
// anonymous role (qr_menu, submit_table_order, table_request_status,
// table_bill, submit_table_call, table_call_status, table_replies), which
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
  var REPLY_POLL_MS = 10000;
  var sentKey = "papper_terkirim_" + token;
  var readKey = "papper_balasan_" + token;
  var callsKey = "papper_panggil_" + token;
  var nameKey = "papper_nama";

  var state = {
    menu: [],
    cart: {}, // line key -> { id: menu id, qty, choice, note, options: [option id] }; see lineKey
    optionsOut: [], // ids of the choices that have run out
    choosing: null, // the open choice sheet: { item, picked: [{ option index: count }], replaces: line key }
    canOrder: false,
    tableLabel: "",
    pollTimer: null,
    billTimer: null,
    billAt: 0,
    billTotal: 0,
    bill: null, // the last table_bill answer
    view: "loading",
    query: "",
    callsAvailable: false,
    calls: [], // what this phone asked for: { id, kind, note, status }
    callKind: null,
    callPrefix: "", // "Jawaban: " while answering the cashier
    callTimer: null,
    replies: [], // the cashier's messages: { kind, id, call_kind, text, at }, newest first
    replyTimer: null,
    watching: null, // the order the status view shows
    lastStatus: null, // and the last answer about it
    badPhotos: {}, // uploaded photos that did not load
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
    renderCalls();
    renderReplies();
    // The status view re-renders on every poll; ask for the bill at most every
    // few seconds, not each time.
    if (view !== "menu" && view !== "status") {
      $("table-bill").hidden = true;
      $("bill-jump").hidden = true;
    } else {
      // Back from the cart: what was there a moment ago, then what is new.
      renderBill(state.bill);
      if (Date.now() - state.billAt > 4000) refreshBill();
    }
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
    return Object.keys(state.cart).reduce(function (sum, key) {
      var item = findMenu(state.cart[key].id);
      return sum + (item ? item.price * state.cart[key].qty : 0);
    }, 0);
  }

  // How many of one menu are in the cart, whatever was chosen for them.
  function menuQty(id) {
    return Object.keys(state.cart).reduce(function (n, key) {
      return n + (String(state.cart[key].id) === String(id) ? state.cart[key].qty : 0);
    }, 0);
  }

  function dropMenu(id) {
    Object.keys(state.cart).forEach(function (key) {
      if (String(state.cart[key].id) === String(id)) delete state.cart[key];
    });
  }

  function findMenu(id) {
    for (var i = 0; i < state.menu.length; i++) if (String(state.menu[i].id) === String(id)) return state.menu[i];
    return null;
  }

  function renderCurrent() {
    if (!$("view-cart").hidden) renderCart();
    else renderMenu();
  }

  function setQty(key, qty) {
    if (qty <= 0) delete state.cart[key];
    else state.cart[key].qty = Math.min(qty, 20);
    renderCurrent();
  }

  function addLine(key, id, choice, note, options, qty) {
    if (!state.cart[key]) state.cart[key] = { id: id, qty: 0, choice: choice, note: note || "", options: options || [] };
    setQty(key, state.cart[key].qty + (qty || 1));
  }

  // One more of a dish from the menu, asking first where the kitchen needs it.
  function addOne(item) {
    if (CHOICES[item.id]) openChoices(item);
    else addLine(String(item.id), item.id, "");
  }

  // In the menu. A dish with choices always asks again: two portions may not
  // be the same.
  // The buffets need 20 people and a day's notice, and Suki & Grill is arranged
  // with the cashier, so the table can read about them but not order one.
  var AT_CASHIER = { 147: true, 148: true, 149: true, 150: true, 151: true };

  function menuStepper(item) {
    if (AT_CASHIER[item.id]) return el("div", { className: "at-cashier", text: "Pesan lewat kasir" });
    if (allOut(item.id)) return el("div", { className: "at-cashier", text: "Habis" });
    var asks = CHOICES[item.id];
    if (!asks && state.cart[item.id]) return lineStepper(String(item.id));
    var qty = asks ? menuQty(item.id) : 0;
    return el("div", { className: "stepper" }, [
      qty ? el("span", { className: "qty", text: qty + "×" }) : null,
      el("button", {
        className: "add-only", text: "Tambah", disabled: state.canOrder ? null : "disabled",
        onclick: function () { addOne(item); },
      }),
    ]);
  }

  function lineStepper(key) {
    var line = state.cart[key];
    var asks = CHOICES[line.id];
    var plus = el("button", {
      text: "+", "aria-label": "Tambah satu",
      onclick: function () {
        // Every package is its own line, so another one is chosen afresh.
        if (asks && asks.separate) openChoices(findMenu(line.id));
        else setQty(key, line.qty + 1);
      },
    });
    if (line.qty >= 20 || lineOut(line).length) plus.disabled = true;
    return el("div", { className: "stepper" }, [
      el("button", { text: "−", "aria-label": "Kurangi satu", onclick: function () { setQty(key, line.qty - 1); } }),
      el("span", { className: "qty", text: String(line.qty) }),
      plus,
    ]);
  }

  // --- photos and descriptions ----------------------------------------------

  // What an admin set in the app comes with the menu (item.description and
  // item.photo, see docs/database.md#menu-details): "" means none on purpose.
  // A dish without them uses this folder's own files.
  var DETAILS = window.PAPPER_DETAILS || {};
  var PHOTO_BASE = config.supabaseUrl + "/storage/v1/object/public/menu-photos/";
  var PHOTO_NAME = /^\d+\/[0-9a-f]{32}\.(webp|jpg)$/;
  var detailItem = null;
  var afterDetail = null; // what to do once the sheet has closed

  // { text, photo: { small, large } or null }
  function detailsOf(item) {
    var own = DETAILS[item.id] || {};
    var photo = own.photo ? { small: "foto/" + item.id + "-s.webp", large: "foto/" + item.id + ".webp" } : null;
    if (item.photo === "") {
      photo = null;
    } else if (PHOTO_NAME.test(item.photo || "") && !state.badPhotos[item.photo]) {
      photo = { small: PHOTO_BASE + item.photo.replace(/\.(webp|jpg)$/, "-s.$1"), large: PHOTO_BASE + item.photo };
    }
    return { text: typeof item.description === "string" ? item.description : own.text || "", photo: photo };
  }

  // The small photo in the list. One that does not load gives way to this
  // folder's own, or to nothing: the dish itself always shows.
  function thumbnail(item, photo) {
    var img = el("img", { loading: "lazy", alt: "", width: "76", height: "76" });
    img.addEventListener("error", function () {
      if (item.photo) state.badPhotos[item.photo] = true;
      var other = detailsOf(item).photo;
      if (other && img.getAttribute("src") !== other.small) img.src = other.small;
      else if (img.parentNode) img.parentNode.removeChild(img);
    });
    img.src = photo.small;
    return img;
  }

  $("detail-photo").firstElementChild.addEventListener("error", function () {
    this.removeAttribute("src"); // the small one behind it stays
  });

  function openDetail(item) {
    var more = detailsOf(item);
    detailItem = item;
    $("detail-photo").hidden = !more.photo;
    if (more.photo) {
      // The small one is already here; show it until the large one is.
      $("detail-photo").style.backgroundImage = "url(" + more.photo.small + ")";
      $("detail-photo").firstElementChild.src = more.photo.large;
    }
    $("detail-title").textContent = item.name;
    $("detail-text").textContent = more.text;
    $("detail-price").textContent = rupiah(item.price);
    $("detail-add").disabled = !state.canOrder;
    var closed = AT_CASHIER[item.id] ? "Pesan lewat kasir" : allOut(item.id) ? "Habis" : "";
    $("detail-add").hidden = !!closed;
    $("detail-cashier").hidden = !closed;
    $("detail-cashier").textContent = closed;
    $("detail-sheet").hidden = false;
    $("detail-sheet").firstElementChild.scrollTop = 0;
    // So the phone's back button closes the sheet, not the page and its cart.
    history.pushState({ detail: true }, "");
  }

  $("detail-close").addEventListener("click", function () { history.back(); });
  $("detail-sheet").addEventListener("click", function (e) { if (e.target === $("detail-sheet")) history.back(); });
  $("detail-add").addEventListener("click", function () {
    var item = detailItem;
    afterDetail = function () { addOne(item); };
    history.back();
  });
  window.addEventListener("popstate", function () {
    hideChoices();
    $("detail-sheet").hidden = true;
    $("detail-photo").firstElementChild.removeAttribute("src");
    var next = afterDetail;
    afterDetail = null;
    if (next) next();
  });

  // --- choices --------------------------------------------------------------
  //
  // Dishes the kitchen cannot make without an answer. The page asks before the
  // dish goes in the cart, and sends the answer at the front of the line's
  // note, so the queue, the kitchen ticket and the kitchen screen show it with
  // no change of their own.
  //
  // By menu id, which a rename does not change. A dish deleted and made again
  // gets a new id and must be changed here. `count` asks for that many in all
  // (one per person); without it, exactly one. `short` is what goes in the
  // note: the server cuts a note at NOTE_MAX characters.
  //
  // `id` is for a choice that can run out: its row in menu_options, which the
  // cashier switches in Ketersediaan. The server refuses a line whose choice
  // is out, even on a page opened before it was.

  var NOTE_MAX = 120;

  function sauce() {
    return { groups: [{ title: "Pilih saus", options: [
      { name: "Mushroom", id: "saus-mushroom" }, { name: "Black Pepper", id: "saus-black-pepper" },
      { name: "Barbeque", id: "saus-barbeque" },
    ] }] };
  }

  function wagyu() {
    var asks = sauce();
    asks.groups.unshift({ title: "Pilih kematangan", options: [{ name: "Medium" }, { name: "Medium Well" }, { name: "Well Done" }] });
    return asks;
  }

  function syrup() {
    return { groups: [{ title: "Pilih rasa", options: [
      { name: "Vanilla", id: "sirup-vanilla" }, { name: "Caramel", id: "sirup-caramel" },
      { name: "Hazelnut", id: "sirup-hazelnut" }, { name: "Banana", id: "sirup-banana" },
      { name: "Cotton Candy", id: "sirup-cotton-candy" }, { name: "Butterscotch", id: "sirup-butterscotch" },
      { name: "Rum", id: "sirup-rum" },
    ] }] };
  }

  function chocoOrCheese() {
    return { groups: [{ title: "Pilih coklat atau keju", options: [
      { name: "Coklat", id: "topping-coklat" }, { name: "Keju", id: "topping-keju" },
    ] }] };
  }

  function sugar() {
    return { groups: [{ title: "Pilih pakai gula atau tidak", options: [{ name: "Pakai gula" }, { name: "Tanpa gula" }] }] };
  }

  var LIWET_CHICKEN = [
    { name: "Ayam Bakar, Paha", short: "Bakar Paha" }, { name: "Ayam Bakar, Dada", short: "Bakar Dada" },
    { name: "Ayam Goreng, Paha", short: "Goreng Paha" }, { name: "Ayam Goreng, Dada", short: "Goreng Dada" },
  ];

  // The longest answer for four people is exactly NOTE_MAX.
  function liwet(people) {
    return {
      separate: true,
      groups: [
        { title: "Pilih " + people + " ayam", noun: "ayam", count: people, options: LIWET_CHICKEN },
        { title: "Pilih " + people + " minuman", noun: "minuman", count: people, options: [
          { name: "Es Teh Manis", short: "Es Teh Manis" }, { name: "Teh Manis Panas", short: "Teh Manis Hot" },
          { name: "Es Teh Tawar", short: "Es Tawar" }, { name: "Teh Tawar Panas", short: "Tawar Hot" },
          { name: "Air Mineral Biasa", short: "Mineral Biasa" }, { name: "Air Mineral Dingin", short: "Mineral Es" },
        ] },
      ],
    };
  }

  var CHOICES = {
    8: { groups: [{ title: "Pilih tingkat pedas", options: [{ name: "Original" }, { name: "Sedang" }, { name: "Pedas" }] }] }, // Nasi Goreng Oriental
    24: wagyu(), // Wagyu Meltique
    25: sauce(), // Crispy Chicken Steak
    4: { groups: [{ title: "Pilih ayam", options: LIWET_CHICKEN }] }, // Paket Nasi Liwet, for one, no drink
    9: liwet(2), // Nasi Liwet 2 PX
    5: liwet(4), // Nasi Liwet Kastrol 4 PX
    103: { groups: [{ title: "Pilih dingin atau biasa", options: [{ name: "Dingin (es)", short: "Dingin" }, { name: "Biasa" }] }] }, // Mineral Bottle
    50: syrup(), // Flavoured Latte (Hot)
    51: syrup(), // Flavoured Latte (Iced)
    64: sugar(), // Coffee Latte (Iced)
    66: sugar(), // Cappuccino (Iced)
    122: chocoOrCheese(), // Almond Croissant (Choco/Cheese)
    123: chocoOrCheese(), // Mini Croffle (Choco/Cheese)
    128: chocoOrCheese(), // Cinnamon Roll (Choco/Cheese)
  };

  function isOut(id) {
    return state.optionsOut.indexOf(id) >= 0;
  }

  // Nothing left to pick for one of its questions, so it cannot be ordered.
  function allOut(id) {
    return !!CHOICES[id] && CHOICES[id].groups.some(function (group) {
      return group.options.every(function (option) { return option.id && isOut(option.id); });
    });
  }

  // The names of this line's choices that have run out since they were picked.
  function lineOut(line) {
    var names = [];
    if (CHOICES[line.id]) CHOICES[line.id].groups.forEach(function (group) {
      group.options.forEach(function (option) {
        if (option.id && line.options.indexOf(option.id) >= 0 && isOut(option.id)) names.push(option.name);
      });
    });
    return names;
  }

  function pickedOptions(groups, picked) {
    var ids = [];
    groups.forEach(function (group, g) {
      group.options.forEach(function (option, i) { if (picked[g][i] && option.id) ids.push(option.id); });
    });
    return ids;
  }

  function pickedCount(picked) {
    return Object.keys(picked).reduce(function (n, i) { return n + picked[i]; }, 0);
  }

  // Two of the same package can differ, so each keeps its own line; the same
  // sauce twice is one line of two, unless the notes differ.
  var packageNumber = 0;
  function lineKey(item, choice, note) {
    return item.id + "|" + (CHOICES[item.id].separate ? ++packageNumber : choice + (note ? "|" + note : ""));
  }

  // What is left of the note after the choice and ". ".
  function noteRoom(choice) {
    return NOTE_MAX - (choice ? choice.length + 2 : 0);
  }

  // "Pedas", or "2 Bakar Paha, 1 Es Teh Manis, 1 Mineral Es".
  function choiceText(groups, picked) {
    var parts = [];
    groups.forEach(function (group, g) {
      group.options.forEach(function (option, i) {
        var n = picked[g][i];
        if (n) parts.push(group.count ? n + " " + option.short : option.short || option.name);
      });
    });
    return parts.join(", ");
  }

  // The choice, then what the customer typed.
  function lineNote(line) {
    return [line.choice, line.note.trim()].filter(Boolean).join(". ").slice(0, NOTE_MAX);
  }

  // `replaces` is the cart line to choose again for, when its choice ran out.
  function openChoices(item, replaces) {
    state.choosing = { item: item, picked: CHOICES[item.id].groups.map(function () { return {}; }), replaces: replaces };
    $("choice-title").textContent = item.name;
    $("choice-price").textContent = rupiah(item.price);
    $("choice-note").value = replaces ? state.cart[replaces].note : "";
    renderChoices();
    $("choice-sheet").hidden = false;
    $("choice-sheet").firstElementChild.scrollTop = 0;
    // So the phone's back button closes the sheet, not the page and its cart.
    history.pushState({ choices: true }, "");
  }

  function hideChoices() {
    $("choice-sheet").hidden = true;
    state.choosing = null;
  }

  function renderChoices() {
    var picked = state.choosing.picked;
    var groups = CHOICES[state.choosing.item.id].groups;
    var box = $("choice-groups");
    var missing = null;
    box.textContent = "";

    groups.forEach(function (group, g) {
      var have = pickedCount(picked[g]);
      var need = group.count || 1;
      if (have < need && !missing) missing = group.count ? "Pilih " + (need - have) + " " + group.noun + " lagi" : group.title;
      box.appendChild(el("div", { className: "choice-head" }, [
        el("h3", { text: group.title }),
        group.count ? el("span", { className: "k-badge " + (have === need ? "k-served" : "k-waiting"), text: have + " dari " + need }) : null,
      ]));
      group.options.forEach(function (option, i) {
        var n = picked[g][i] || 0;
        if (!group.count) {
          if (option.id && isOut(option.id)) {
            box.appendChild(el("button", { className: "choice out", disabled: "disabled" }, [
              el("span", { text: option.name }), el("span", { text: "Habis" }),
            ]));
            return;
          }
          box.appendChild(el("button", {
            className: "choice" + (n ? " chosen" : ""), "aria-pressed": n ? "true" : "false",
            text: (n ? "✓ " : "") + option.name,
            onclick: function () { picked[g] = {}; picked[g][i] = 1; renderChoices(); },
          }));
          return;
        }
        var less = el("button", { text: "−", "aria-label": "Kurangi " + option.name, onclick: function () { picked[g][i] = n - 1; renderChoices(); } });
        var more = el("button", { text: "+", "aria-label": "Tambah " + option.name, onclick: function () { picked[g][i] = n + 1; renderChoices(); } });
        less.disabled = n === 0;
        more.disabled = have >= need;
        box.appendChild(el("div", { className: "choice" + (n ? " chosen" : "") }, [
          el("span", { text: option.name }),
          el("div", { className: "stepper" }, [less, el("span", { className: "qty", text: String(n) }), more]),
        ]));
      });
    });

    // A package with everything different leaves little or no room to type.
    var room = noteRoom(choiceText(groups, picked));
    var note = $("choice-note");
    $("choice-note-field").hidden = room < 10;
    note.maxLength = Math.max(room, 0);
    if (note.value.length > room) note.value = note.value.slice(0, Math.max(room, 0));

    $("choice-add").disabled = !!missing;
    $("choice-add").textContent = missing || "Tambahkan";
  }

  function addChosen() {
    if (!state.choosing) return;
    var item = state.choosing.item;
    var choice = choiceText(CHOICES[item.id].groups, state.choosing.picked);
    var note = $("choice-note-field").hidden ? "" : $("choice-note").value.trim();
    var options = pickedOptions(CHOICES[item.id].groups, state.choosing.picked);
    var old = state.cart[state.choosing.replaces];
    if (old) delete state.cart[state.choosing.replaces];
    hideChoices();
    history.back();
    addLine(lineKey(item, choice, note), item.id, choice, note, options, old && old.qty);
  }

  $("choice-add").addEventListener("click", addChosen);
  $("choice-close").addEventListener("click", function () { history.back(); });
  $("choice-sheet").addEventListener("click", function (e) { if (e.target === $("choice-sheet")) history.back(); });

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

  // Name, price, and what we have of a photo and a description. Tapping it
  // shows both in full.
  function menuRow(item) {
    var more = detailsOf(item);
    var about = el(more.text || more.photo ? "button" : "div", { className: "about" }, [
      more.photo ? thumbnail(item, more.photo) : null,
      el("span", { className: "about-text" }, [
        el("span", { className: "name", text: item.name }),
        more.text ? el("span", { className: "about-line", text: more.text }) : null,
        el("span", { className: "price", text: rupiah(item.price) }),
      ]),
    ]);
    if (more.text || more.photo) about.addEventListener("click", function () { openDetail(item); });
    return el("div", { className: "item" }, [about, menuStepper(item)]);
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
        section.appendChild(menuRow(item));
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
    renderCalls();
  }

  // --- cart ----------------------------------------------------------------

  function renderCart() {
    var box = $("cart-lines");
    box.textContent = "";
    Object.keys(state.cart).forEach(function (key) {
      var line = state.cart[key];
      var item = findMenu(line.id);
      if (!item) return;
      var room = noteRoom(line.choice);
      var note = el("input", { maxlength: String(room), placeholder: line.choice ? "Catatan lain (opsional)" : "Catatan (mis. tidak pedas)" });
      note.value = line.note;
      note.addEventListener("input", function () { line.note = note.value; });
      var out = lineOut(line);
      box.appendChild(el("div", { className: "line" }, [
        el("div", { className: "row" }, [
          el("div", {}, [
            el("div", { className: "name", text: item.name }),
            line.choice ? el("div", { className: "chosen-text", text: line.choice.replace(/(\d) /g, "$1\u00a0") }) : null,
            el("div", { className: "price", text: rupiah(item.price * line.qty) }),
          ]),
          lineStepper(key),
        ]),
        out.length ? el("div", { className: "line-out" }, [
          el("span", { text: out.join(", ") + " habis." + (allOut(item.id) ? " Hapus menu ini dengan tombol −." : "") }),
          allOut(item.id) ? null : el("button", { text: "Pilih lagi", onclick: function () { openChoices(item, key); } }),
        ]) : null,
        // A package with everything different leaves no room to type.
        room >= 10 ? note : null,
      ]));
    });
    $("cart-total").textContent = rupiah(cartTotal());
    // Picked again or removed: the message no longer applies.
    if ($("submit-error").textContent === OPTION_OUT && !cartOut()) $("submit-error").hidden = true;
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

  var OPTION_OUT = "Ada pilihan yang baru saja habis. Pilih lagi atau hapus dulu, lalu kirim.";

  var REASONS = {
    invalid_table: "QR meja ini sudah tidak berlaku. Silakan pesan ke kasir.",
    paused: "Pesan lewat QR sedang dijeda. Silakan pesan ke kasir.",
    closed: "Pesan lewat QR sedang tutup.",
    too_many_pending: "Masih ada pesanan meja ini yang menunggu kasir. Tunggu sebentar, ya.",
    rate_limited: "Terlalu banyak pesanan dari meja ini dalam waktu singkat. Silakan pesan ke kasir.",
    busy: "Kasir sedang sangat sibuk. Silakan coba lagi sebentar lagi.",
    invalid_items: "Pesanan tidak valid. Periksa jumlahnya (maksimal 20 per menu).",
    too_many_items: "Maksimal 50 item per pesanan.",
    option_unavailable: OPTION_OUT,
    unavailable: "Ada menu yang baru saja habis. Menu sudah diperbarui, periksa lagi pesanan Anda.",
    table_closed: "Meja belum dibuka. Silakan panggil pelayan untuk membuka meja ini, lalu kirim lagi.",
  };

  function cartOut() {
    return Object.keys(state.cart).some(function (key) { return lineOut(state.cart[key]).length > 0; });
  }

  // First tap on "Kirim": show which table this goes to and ask. The order
  // only leaves on "Ya, kirim".
  function askTable() {
    $("submit-error").hidden = true;
    // The cashier calls the order by name. At least one letter, so a dot or a
    // space is not a name.
    if (!/\p{L}/u.test($("customer-name").value)) {
      $("submit-error").textContent = "Isi nama Anda dulu, supaya kasir mudah memanggil.";
      $("submit-error").hidden = false;
      $("customer-name").focus();
      return;
    }
    if (cartOut()) {
      $("submit-error").textContent = OPTION_OUT;
      $("submit-error").hidden = false;
      return;
    }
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

    var items = Object.keys(state.cart).map(function (key) {
      var line = state.cart[key];
      var sent = { menu_id: Number(line.id), quantity: line.qty, note: lineNote(line) || null };
      if (line.options.length) sent.options = line.options;
      return sent;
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
          if (res.menu_id != null) dropMenu(res.menu_id);
          loadMenu(true).then(function () {
            if (cartCount()) { renderCurrent(); return; }
            // Nothing left to send: back to the menu, saying why.
            showMenu();
            $("notice").textContent = text;
            $("notice").hidden = false;
          }).catch(function () { /* the message is already showing */ });
        }
        if (res && res.reason === "option_unavailable") {
          // The line stays, marked, until the customer picks again.
          if (!isOut(res.option)) state.optionsOut.push(res.option);
          renderCurrent();
          loadMenu(true).then(renderCurrent).catch(function () { /* already marked above */ });
        }
        return;
      }
      state.cart = {};
      try {
        localStorage.setItem(storageKey, res.request_id);
        // So a second round does not ask again.
        localStorage.setItem(nameKey, $("customer-name").value.trim());
      } catch (e) { /* private mode */ }
      remember("order", res.request_id);
      refreshReplies();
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
    state.lastStatus = res;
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

    // It ran out of time while the cashier was waiting for an answer.
    if (res.status === "expired" && state.replies.some(function (r) { return r.id === state.watching; })) {
      s = ["⌛", "Pesanan ini belum diproses", "Baca pesan dari kasir di atas, lalu kirim pesanan baru atau panggil pelayan."];
    }

    $("status-icon").textContent = s[0];
    $("status-title").textContent = s[1];
    $("status-body").textContent =
      res.status === "rejected" && res.reject_reason
        ? "Alasan: " + res.reject_reason + (/[.!?]$/.test(res.reject_reason) ? " " : ". ") + s[2] : s[2];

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
    state.watching = requestId;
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
    state.billTotal = total;
    $("bill-jump").hidden = false;
    renderBillJump();
  }

  // Down to the bill from anywhere in the menu, and back up once it is on
  // screen.
  function billOnScreen() {
    return $("table-bill").getBoundingClientRect().top < window.innerHeight * 0.6;
  }

  function renderBillJump() {
    if ($("bill-jump").hidden) return;
    // "Tagihan", not "Pesanan": the cart bar just below says "Lihat pesanan".
    var text = billOnScreen() ? "↑ Ke atas" : "🧾 Tagihan · " + (state.billTotal ? rupiah(state.billTotal) : "Lunas");
    if ($("bill-jump").textContent !== text) $("bill-jump").textContent = text;
  }

  function refreshBill() {
    if (state.billTimer) { clearTimeout(state.billTimer); state.billTimer = null; }
    if (state.view !== "menu" && state.view !== "status") return;
    state.billAt = Date.now();
    rpc("table_bill", { p_token: token })
      .then(function (res) {
        state.bill = res;
        renderBill(res);
        // Keep it current while the table is open; a closed table has
        // nothing to show until someone orders again.
        if (res && res.ok && res.open && !document.hidden) state.billTimer = setTimeout(refreshBill, BILL_POLL_MS);
      })
      .catch(function () {
        state.billTimer = setTimeout(refreshBill, BILL_POLL_MS * 2);
      });
  }

  // --- the printed menu ------------------------------------------------------

  var BOOK_PAGES = 10;

  function openBook() {
    var pages = $("book-pages");
    if (!pages.children.length) {
      for (var i = 1; i <= BOOK_PAGES; i++) {
        // width and height hold the page's place, so later ones wait until
        // they are scrolled to.
        pages.appendChild(el("img", {
          loading: "lazy", width: "1240", height: "1754", alt: "Buku menu halaman " + i,
          src: "menu/" + (i < 10 ? "0" : "") + i + ".webp",
        }));
      }
    }
    $("book").hidden = false;
    document.body.classList.add("book-shown");
    // So the phone's back button closes the book, not the page and its cart.
    history.pushState({ book: true }, "");
  }

  function hideBook() {
    $("book").hidden = true;
    document.body.classList.remove("book-shown");
  }

  $("book-open").addEventListener("click", openBook);
  $("book-close").addEventListener("click", function () { history.back(); });
  window.addEventListener("popstate", hideBook);

  // --- requests to the cashier ---------------------------------------------
  //
  // The bill, cutlery, a waiter: not an order. The cashier accepts it, then
  // marks it done. Offered only while staff have it turned on; against a
  // database without table_call_status the button simply never shows.

  var CALLS = [
    { kind: "bill", icon: "🧾", name: "Minta bill", hint: "Catatan (opsional), mis. bayar QRIS" },
    { kind: "cutlery", icon: "🍴", name: "Alat makan", hint: "Catatan (opsional), mis. 2 sendok, 1 piring" },
    { kind: "tissue", icon: "🧻", name: "Tisu", hint: "Catatan (opsional)" },
    { kind: "clean", icon: "🧽", name: "Bersihkan meja", hint: "Catatan (opsional)" },
    { kind: "waiter", icon: "🙋", name: "Panggil pelayan", hint: "Catatan (opsional)" },
    { kind: "other", icon: "💬", name: "Lainnya", hint: "Tulis yang Anda butuhkan" },
  ];

  var CALL_STATUS = {
    pending: ["Menunggu kasir", "k-waiting"],
    accepted: ["Kasir segera datang", "k-received"],
    done: ["Selesai", "k-served"],
    rejected: ["Tidak bisa dipenuhi, silakan ke kasir", "k-off"],
    expired: ["Belum ditanggapi, silakan ke kasir", "k-off"],
  };

  var CALL_REASONS = {
    invalid_table: "QR meja ini sudah tidak berlaku. Silakan ke kasir.",
    disabled: "Permintaan lewat QR sedang dimatikan. Silakan ke kasir.",
    closed: "Permintaan lewat QR sedang tutup. Silakan ke kasir.",
    note_required: "Tulis dulu yang Anda butuhkan.",
    too_many_pending: "Masih ada 3 permintaan dari meja ini yang menunggu kasir. Tunggu sebentar, ya.",
    rate_limited: "Terlalu banyak permintaan dari meja ini. Silakan ke kasir.",
    busy: "Kasir sedang sangat sibuk. Silakan coba lagi sebentar lagi.",
  };

  function callInfo(kind) {
    return CALLS.filter(function (c) { return c.kind === kind; })[0] || CALLS[CALLS.length - 1];
  }

  function callIsOpen(call) {
    return call.status === "pending" || call.status === "accepted";
  }

  // Only the ones still going are remembered: a finished one shows until it is
  // closed or the page is reloaded, and never greets the next visit.
  function saveCalls() {
    var ids = state.calls.filter(callIsOpen).map(function (c) { return c.id; });
    try { localStorage.setItem(callsKey, JSON.stringify(ids)); } catch (e) { /* private mode */ }
  }

  function savedCallIds() {
    try {
      var ids = JSON.parse(localStorage.getItem(callsKey) || "[]");
      return Array.isArray(ids) ? ids : [];
    } catch (e) { return []; }
  }

  function renderCalls() {
    var here = state.view === "menu" || state.view === "status";
    $("call-open").hidden = !here || !state.callsAvailable;
    $("float-bar").classList.toggle("above-cart", !$("cart-bar").hidden);
    var box = $("calls");
    box.textContent = "";
    // One remembered from before a reload has no kind until the server answers.
    var known = state.calls.filter(function (c) { return c.kind; });
    box.hidden = !here || known.length === 0;
    known.forEach(function (call) {
      var info = callInfo(call.kind);
      var s = CALL_STATUS[call.status] || CALL_STATUS.pending;
      box.appendChild(el("div", { className: "call" }, [
        el("div", { className: "call-text" }, [
          el("strong", { text: info.icon + " " + info.name }),
          call.note ? el("small", { text: call.note }) : null,
          el("span", { className: "k-badge " + s[1], text: s[0] }),
        ]),
        callIsOpen(call) ? null : el("button", {
          className: "call-dismiss", text: "×", "aria-label": "Tutup",
          onclick: function () {
            state.calls = state.calls.filter(function (c) { return c.id !== call.id; });
            renderCalls();
          },
        }),
      ]));
    });
  }

  function refreshCalls() {
    if (state.callTimer) { clearTimeout(state.callTimer); state.callTimer = null; }
    var again = function (ms) {
      // A poll already waiting was replaced by a newer one.
      if (state.callTimer) clearTimeout(state.callTimer);
      state.callTimer = document.hidden ? null : setTimeout(refreshCalls, ms);
    };
    var open = state.calls.filter(callIsOpen).map(function (c) { return c.id; });
    return rpc("table_call_status", { p_token: token, p_call_ids: open.slice(-10) })
      .then(function (res) {
        state.callsAvailable = !!(res && res.ok && res.available);
        var byId = {};
        ((res && res.calls) || []).forEach(function (c) { byId[c.id] = c; });
        // One the server no longer knows is dropped; one sent while this
        // question was on its way is kept.
        state.calls = state.calls.filter(function (c) {
          return open.indexOf(c.id) < 0 || byId[c.id];
        }).map(function (c) { return byId[c.id] || c; });
        saveCalls();
        renderCalls();
        renderReplies();
        if (state.calls.some(callIsOpen)) again(POLL_MS);
      })
      .catch(function () {
        if (state.calls.some(callIsOpen)) again(POLL_MS * 2);
      });
  }

  // --- replies from the cashier ---------------------------------------------
  //
  // One short message about an order or a request this phone sent, from
  // table_replies. Asked for on every view, not only the status, since the
  // customer may be back in the menu. A new one stays in sight while scrolling
  // until "Oke"; then it rests at the top until closed, the order is paid, or
  // three hours have passed. The answer is a new order or a request.

  function readSaved(key, otherwise) {
    try { return JSON.parse(localStorage.getItem(key)) || otherwise; } catch (e) { return otherwise; }
  }

  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* private mode */ }
  }

  // Kept here too, for a browser that refuses localStorage.
  var sent = readSaved(sentKey, []); // { kind: "order" | "call", id, at }
  var read = readSaved(readKey, {}); // a reply's time -> "read" or "closed"
  if (!Array.isArray(sent)) sent = [];

  function remember(kind, id) {
    if (sent.some(function (s) { return s.id === id; })) return;
    sent.push({ kind: kind, id: id, at: Date.now() });
    save(sentKey, sent);
  }

  function sentIds(kind) {
    return sent.filter(function (s) { return s.kind === kind; }).map(function (s) { return s.id; }).slice(-10);
  }

  function markReply(reply, how) {
    read[reply.at] = how;
    save(readKey, read);
    renderReplies();
  }

  function replyClock(at) {
    var d = new Date(at);
    return ("0" + d.getHours()).slice(-2) + "." + ("0" + d.getMinutes()).slice(-2);
  }

  function renderReplies() {
    var box = $("replies");
    var here = state.view === "menu" || state.view === "cart" || state.view === "status";
    var shown = state.replies.filter(function (r) { return read[r.at] !== "closed"; });
    box.textContent = "";
    box.hidden = !here || shown.length === 0;
    box.classList.toggle("stay", shown.some(function (r) { return !read[r.at]; }));
    shown.forEach(function (reply) {
      var isNew = !read[reply.at];
      var about = reply.kind !== "call" ? "Pesanan Anda"
        : reply.call_kind === "other" ? "Permintaan Anda" : callInfo(reply.call_kind).name;
      box.appendChild(el("div", { className: "reply" + (isNew ? " reply-new" : "") }, [
        el("div", { className: "reply-head" }, [
          el("span", { text: "💬 Pesan dari kasir · " + replyClock(reply.at) }),
          isNew ? null : el("button", {
            className: "call-dismiss", text: "×", "aria-label": "Tutup pesan",
            onclick: function () { markReply(reply, "closed"); },
          }),
        ]),
        el("p", { text: reply.text }),
        el("small", { text: "Tentang: " + about + (state.callsAvailable ? "" : ". Untuk menjawab, panggil pelayan kami.") }),
        el("div", { className: "reply-actions" }, [
          state.callsAvailable ? el("button", { text: "Jawab", onclick: function () { answer(reply); } }) : null,
          isNew ? el("button", { className: "reply-ok", text: "Oke", onclick: function () { markReply(reply, "read"); } }) : null,
        ]),
      ]));
    });
  }

  // The answer goes to the cashier as a request, marked as one.
  function answer(reply) {
    markReply(reply, "read");
    openCalls();
    pickCall({ kind: "other", icon: "💬", name: "Jawab kasir", hint: "Kasir: " + reply.text, prefix: "Jawaban: " });
  }

  function refreshReplies() {
    if (state.replyTimer) { clearTimeout(state.replyTimer); state.replyTimer = null; }
    var again = function (ms) {
      if (state.replyTimer) clearTimeout(state.replyTimer);
      state.replyTimer = document.hidden ? null : setTimeout(refreshReplies, ms);
    };
    sent = sent.filter(function (s) { return s && Date.now() - s.at < MAX_WATCH_MS; });
    if (!sent.length) return;
    rpc("table_replies", { p_token: token, p_request_ids: sentIds("order"), p_call_ids: sentIds("call") })
      .then(function (res) {
        var had = state.replies.map(function (r) { return r.at; });
        var seen = {};
        // Two rounds on one order carry the same message: show it once.
        state.replies = ((res && res.replies) || []).filter(function (r) {
          if (seen[r.at]) return false;
          return (seen[r.at] = true);
        });
        renderReplies();
        // An expired order is not asked about again, and its text depends on this.
        if (state.view === "status" && state.lastStatus.status === "expired") renderStatus(state.lastStatus);
        var fresh = state.replies.some(function (r) { return !read[r.at] && had.indexOf(r.at) < 0; });
        if (fresh && navigator.vibrate) navigator.vibrate(200);
        if (res && res.more) again(REPLY_POLL_MS);
      })
      .catch(function (e) {
        // 404: a database without replies yet. There is nothing to wait for.
        if (e.message !== "HTTP 404") again(REPLY_POLL_MS * 2);
      });
  }

  function openCalls() {
    $("call-table").textContent = state.tableLabel;
    pickCall(null);
    $("call-sheet").hidden = false;
  }

  function closeCalls() {
    $("call-sheet").hidden = true;
  }

  // Choosing shows the note and the send button: one stray tap on "Minta bill"
  // must not send someone to the table.
  function pickCall(info) {
    state.callKind = info ? info.kind : null;
    state.callPrefix = (info && info.prefix) || "";
    $("call-note").maxLength = NOTE_MAX - state.callPrefix.length;
    $("call-title").textContent = info ? info.icon + " " + info.name : "Butuh apa?";
    $("call-kinds").hidden = !!info;
    $("call-form").hidden = !info;
    $("call-error").hidden = true;
    $("call-note").value = "";
    if (info) $("call-note-label").textContent = info.hint;
    if (info && info.kind === "other") $("call-note").focus();
  }

  function callError(text) {
    $("call-error").textContent = text;
    $("call-error").hidden = false;
  }

  function sendCall() {
    var kind = state.callKind;
    var note = $("call-note").value.trim();
    if (!kind || $("call-send").disabled) return;
    if (kind === "other" && !note) { callError(state.callPrefix ? "Tulis dulu jawaban Anda." : CALL_REASONS.note_required); return; }
    note = note && state.callPrefix + note;
    $("call-send").disabled = true;
    $("call-error").hidden = true;
    rpc("submit_table_call", { p_token: token, p_kind: kind, p_note: note || null })
      .then(function (res) {
        $("call-send").disabled = false;
        if (!res || !res.ok) {
          callError(CALL_REASONS[res && res.reason] || "Permintaan gagal dikirim. Silakan coba lagi.");
          return;
        }
        if (!state.calls.some(function (c) { return c.id === res.call_id; })) {
          state.calls.push({ id: res.call_id, kind: kind, note: note || null, status: res.status });
        }
        saveCalls();
        remember("call", res.call_id);
        refreshReplies();
        closeCalls();
        renderCalls();
        window.scrollTo({ top: 0, behavior: "smooth" });
        refreshCalls();
      })
      .catch(function () {
        $("call-send").disabled = false;
        callError("Tidak ada koneksi. Periksa internet Anda lalu coba lagi.");
      });
  }

  CALLS.forEach(function (info) {
    $("call-kinds").appendChild(el("button", { onclick: function () { pickCall(info); } }, [
      el("span", { className: "call-icon", text: info.icon }),
      el("span", { text: info.name }),
    ]));
  });
  $("call-open").addEventListener("click", openCalls);
  $("call-close").addEventListener("click", closeCalls);
  $("call-back").addEventListener("click", function () { pickCall(null); });
  $("call-send").addEventListener("click", sendCall);
  $("call-note").addEventListener("keydown", function (e) { if (e.key === "Enter") sendCall(); });
  $("call-sheet").addEventListener("click", function (e) { if (e.target === $("call-sheet")) closeCalls(); });

  document.addEventListener("visibilitychange", function () {
    if (document.hidden) return;
    refreshBill();
    refreshCalls();
    refreshReplies();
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
      state.optionsOut = res.options_out || []; // absent before 20261226100000
      state.canOrder = !!(res.enabled && res.open);

      // Drop anything in the cart that is no longer on the menu.
      Object.keys(state.cart).forEach(function (key) { if (!findMenu(state.cart[key].id)) delete state.cart[key]; });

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
    if (billOnScreen()) {
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    var top = $("table-bill").getBoundingClientRect().top + window.scrollY - document.querySelector(".top").offsetHeight - 10;
    window.scrollTo({ top: top, behavior: "smooth" });
  });
  window.addEventListener("scroll", renderBillJump, { passive: true });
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

  try { $("customer-name").value = localStorage.getItem(nameKey) || ""; } catch (e) { /* private mode */ }

  loadMenu(true)
    .then(function (ok) {
      if (!ok) return;
      state.calls = savedCallIds().map(function (id) { return { id: id, kind: null, note: null, status: "pending" }; });
      refreshCalls();
      var saved = null;
      try { saved = localStorage.getItem(storageKey); } catch (e) { /* ignore */ }
      // Sent before this page remembered them, or by an older copy of it.
      if (saved) remember("order", saved);
      state.calls.forEach(function (c) { remember("call", c.id); });
      refreshReplies();
      if (saved) watchStatus(saved);
      else showMenu();
    })
    .catch(function () {
      message("Tidak ada koneksi", "Periksa internet Anda, lalu muat ulang halaman ini.");
    });
})();
