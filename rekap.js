/* =========================================
   SudutKopi Admin - rekap.js
   Menu "Rekap": ringkasan penjualan per periode + ekspor Excel & PDF.
   Dimuat SETELAH admin.js (memakai S, PAGES, db, ic, esc, rupiah, dst).
   Data diambil langsung dari Firestore per rentang tanggal (tidak dibatasi
   200 pesanan terakhir seperti halaman Pesanan).
   ========================================= */
   (() => {
    const LIMIT = 5000;                 // batas dokumen pesanan per rekap
    const MAX_DAYS = 366;
    const LIBS = {
      exceljs: "https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js",
      jspdf: "https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js",
      autotable: "https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js"
    };
    const PRESETS = [
      ["today", "Hari ini"], ["yesterday", "Kemarin"], ["7d", "7 hari"],
      ["month", "Bulan ini"], ["lastmonth", "Bulan lalu"], ["custom", "Kustom"]
    ];
    const NOT_COUNTED = [
      ["dibatalkan", "dibatalkan"], ["gagal", "gagal"], ["kedaluwarsa", "kedaluwarsa"],
      ["menunggu_bayar", "menunggu bayar"], ["verifikasi", "menunggu verifikasi"]
    ];
  
    const R = { preset: "today", from: "", to: "", state: "idle", err: "", data: null, token: 0, busyExport: "" };
  
    /* ---------- Tanggal (zona waktu perangkat, sama seperti Dashboard) ---------- */
    const pad = (n) => String(n).padStart(2, "0");
    const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const parseYmd = (s) => { const [y, m, d] = String(s).split("-").map(Number); return new Date(y, (m || 1) - 1, d || 1); };
    const addDays = (d, n) => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() + n); return x; };
    const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const fmtDay = (d) => d.toLocaleDateString("id-ID", { weekday: "short", day: "2-digit", month: "short", year: "numeric" });
    const fmtDayShort = (d) => d.toLocaleDateString("id-ID", { day: "2-digit", month: "short", year: "numeric" });
    const fmtStamp = (d) => `${pad(d.getDate())} ${d.toLocaleDateString("id-ID", { month: "short" })} ${d.getFullYear()} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
    const num = (n) => (Number(n) || 0).toLocaleString("id-ID");
  
    function presetRange(k) {
      const t = dayStart(new Date());
      switch (k) {
        case "yesterday": { const y = addDays(t, -1); return [y, y]; }
        case "7d": return [addDays(t, -6), t];
        case "month": return [new Date(t.getFullYear(), t.getMonth(), 1), t];
        case "lastmonth": return [new Date(t.getFullYear(), t.getMonth() - 1, 1), new Date(t.getFullYear(), t.getMonth(), 0)];
        default: return [t, t];
      }
    }
    function currentRange() {
      if (R.preset !== "custom") return presetRange(R.preset);
      return [parseYmd(R.from), parseYmd(R.to)];
    }
  
    /* ---------- Ambil data ---------- */
    async function load() {
      const [a, b] = currentRange();
      if (isNaN(a) || isNaN(b)) { R.state = "error"; R.err = "Isi tanggal mulai dan tanggal akhir."; return draw(); }
      if (a > b) { R.state = "error"; R.err = "Tanggal mulai harus sebelum tanggal akhir."; return draw(); }
      if ((b - a) / 86400000 + 1 > MAX_DAYS) { R.state = "error"; R.err = `Rentang maksimal ${MAX_DAYS} hari.`; return draw(); }
  
      const my = ++R.token;
      R.state = "loading"; R.err = ""; draw();
      try {
        const TSt = firebase.firestore.Timestamp;
        const start = TSt.fromDate(a), endEx = TSt.fromDate(addDays(b, 1));
        const oSnap = await db.collection("orders")
          .where("createdAt", ">=", start).where("createdAt", "<", endEx)
          .orderBy("createdAt", "asc").limit(LIMIT).get();
        const orders = oSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  
        // metode bayar untuk pesanan "bayar di akhir" ada di koleksi payments (opsional, gagal = diabaikan)
        const payMethod = {};
        try {
          const pSnap = await db.collection("payments")
            .where("createdAt", ">=", start).where("createdAt", "<", TSt.fromDate(addDays(b, 3)))
            .orderBy("createdAt", "asc").limit(LIMIT).get();
          pSnap.docs.forEach((d) => {
            const p = d.data();
            if (p.status === "lunas" && p.payMethod) (p.orderIds || []).forEach((id) => { payMethod[id] = p.payMethod; });
          });
        } catch (e) { console.warn("Rekap: metode bayar tagihan tidak terbaca:", e.message); }
  
        if (my !== R.token) return; // ada permintaan yang lebih baru
        R.data = compute(orders, payMethod, a, b, orders.length >= LIMIT);
        R.state = "ready";
      } catch (e) {
        if (my !== R.token) return;
        console.error(e);
        R.state = "error"; R.err = errMsg(e);
      }
      draw();
    }
  
    /* ---------- Hitung rekap ---------- */
    const METHOD = { transfer: "Transfer", cash: "Tunai" };
    function methodOf(o, payMethod) {
      const m = o.payMethod || payMethod[o.id];
      if (m) return METHOD[m] || m;
      return o.payStatus === "lunas" ? "Tagihan meja" : "Belum dibayar";
    }
  
    function compute(orders, payMethod, from, to, truncated) {
      const catOf = {};
      (S.menu || []).forEach((m) => { catOf[String(m.id)] = m.cat || "Lainnya"; });
      const sales = orders.filter((o) => COUNTED.includes(o.status));
  
      const byDay = new Map();
      for (let d = new Date(from); d <= to; d = addDays(d, 1)) byDay.set(ymd(d), { date: new Date(d), orders: 0, items: 0, revenue: 0 });
      const byItem = {}, byCat = {}, byMethod = {};
      let revenue = 0, itemsSold = 0, service = 0, tax = 0;
  
      const rows = sales.map((o) => {
        const dt = toDate(o.createdAt) || new Date();
        const items = o.items || [];
        const qty = items.reduce((a, i) => a + (Number(i.qty) || 0), 0);
        const total = Number(o.total) || 0;
        const method = methodOf(o, payMethod);
  
        revenue += total; itemsSold += qty;
        service += Number(o.fee && o.fee.service) || 0;
        tax += Number(o.fee && o.fee.tax) || 0;
  
        const day = byDay.get(ymd(dt));
        if (day) { day.orders += 1; day.items += qty; day.revenue += total; }
  
        (byMethod[method] = byMethod[method] || { name: method, orders: 0, revenue: 0 });
        byMethod[method].orders += 1; byMethod[method].revenue += total;
  
        items.forEach((i) => {
          const q = Number(i.qty) || 0, rev = (Number(i.price) || 0) * q;
          const cat = catOf[String(i.id)] || "Lainnya";
          const it = (byItem[i.name] = byItem[i.name] || { name: i.name, cat, qty: 0, revenue: 0 });
          it.qty += q; it.revenue += rev;
          const c = (byCat[cat] = byCat[cat] || { name: cat, qty: 0, revenue: 0 });
          c.qty += q; c.revenue += rev;
        });
  
        return {
          code: o.code || o.id, date: dt, meja: o.mejaName || "-", area: o.area || "",
          itemsText: items.map((i) => `${i.qty}x ${i.name}`).join(", "), items, qty, method,
          status: (STATUS[o.status] || {}).label || o.status, total, note: o.note || ""
        };
      });
  
      const skipped = {};
      orders.forEach((o) => { if (!COUNTED.includes(o.status)) skipped[o.status] = (skipped[o.status] || 0) + 1; });
      const byRevenue = (a, b) => b.revenue - a.revenue;
  
      return {
        from, to, days: byDay.size, truncated, totalDocs: orders.length,
        revenue, count: sales.length, itemsSold, avg: sales.length ? Math.round(revenue / sales.length) : 0, service, tax,
        daily: [...byDay.values()],
        topItems: Object.values(byItem).sort((a, b) => b.qty - a.qty || b.revenue - a.revenue),
        cats: Object.values(byCat).sort(byRevenue),
        methods: Object.values(byMethod).sort(byRevenue),
        skipped, rows
      };
    }
  
    /* ---------- Tampilan ---------- */
    function brandName() { const s = S.settings || {}; return s.brandName || s.name || "SudutKopi"; }
  
    function barRows(list, valueOf, labelOf, maxN) {
      const top = list.slice(0, maxN);
      const max = Math.max(1, ...top.map(valueOf));
      return top.map((x) => `<div class="bar-row"><div class="bar-top"><span>${esc(x.name)}</span><b>${labelOf(x)}</b></div>
        <div class="bar"><i style="width:${Math.round((valueOf(x) / max) * 100)}%"></i></div></div>`).join("");
    }
  
    function pgRekap() {
      const [a, b] = currentRange();
      const isCustom = R.preset === "custom";
      const canExport = R.state === "ready" && R.data && R.data.count > 0;
      const head = `
        <div class="pills">${PRESETS.map(([k, l]) => `<button class="pill ${R.preset === k ? "active" : ""}" data-rk="preset" data-key="${k}">${l}</button>`).join("")}</div>
        <div class="toolbar rk-bar">
          ${isCustom ? `<div class="rk-dates">
            <label>Dari<input type="date" id="rkFrom" class="select" value="${esc(R.from || ymd(a))}"></label>
            <label>Sampai<input type="date" id="rkTo" class="select" value="${esc(R.to || ymd(b))}"></label>
            <button class="btn primary" data-rk="apply">Tampilkan</button></div>` : ""}
          <div class="rk-period grow"><b>${a.getTime() === b.getTime() ? fmtDay(a) : `${fmtDay(a)} &ndash; ${fmtDay(b)}`}</b></div>
          <button class="btn ghost" data-rk="xlsx" ${canExport && !R.busyExport ? "" : "disabled"}>${ic("download")}${R.busyExport === "xlsx" ? "Menyiapkan..." : "Excel"}</button>
          <button class="btn ghost" data-rk="pdf" ${canExport && !R.busyExport ? "" : "disabled"}>${ic("download")}${R.busyExport === "pdf" ? "Menyiapkan..." : "PDF"}</button>
        </div>`;
  
      if (R.state === "loading" || R.state === "idle") {
        return head + `<div class="card pad rk-center"><span class="spin"></span><span class="muted">Memuat rekap...</span></div>`;
      }
      if (R.state === "error") {
        return head + `<div class="card pad rk-center"><div class="form-error" style="margin:0">${esc(R.err)}</div><button class="btn ghost sm" data-rk="apply">Coba lagi</button></div>`;
      }
  
      const d = R.data;
      if (!d.count) {
        const sk = skippedText(d);
        return head + `<div class="card">${emptyBox("receipt", "Belum ada penjualan pada periode ini.")}</div>` + (sk ? `<p class="muted sm rk-note">${sk}</p>` : "");
      }
  
      const sk = skippedText(d);
      const stats = `<div class="stats">
        <div class="card stat"><div class="stat-ic g">${ic("wallet")}</div><div><small>Pendapatan</small><b>${rupiah(d.revenue)}</b></div></div>
        <div class="card stat"><div class="stat-ic g">${ic("receipt")}</div><div><small>Jumlah pesanan</small><b>${num(d.count)}</b></div></div>
        <div class="card stat"><div class="stat-ic b">${ic("tag")}</div><div><small>Rata-rata per pesanan</small><b>${rupiah(d.avg)}</b></div></div>
        <div class="card stat"><div class="stat-ic o">${ic("coffee")}</div><div><small>Item terjual</small><b>${num(d.itemsSold)}</b></div></div>
      </div>`;
  
      const dailyTable = d.days > 1 ? `<div class="card pad">
          <div class="section-title">Pendapatan per hari</div>
          <div class="rk-scroll rk-max"><table class="rk-table"><thead><tr><th>Tanggal</th><th class="r">Pesanan</th><th class="r">Item</th><th class="r">Pendapatan</th></tr></thead><tbody>
          ${d.daily.map((x) => `<tr class="${x.orders ? "" : "dim"}"><td>${esc(fmtDay(x.date))}</td><td class="r">${num(x.orders)}</td><td class="r">${num(x.items)}</td><td class="r">${rupiah(x.revenue)}</td></tr>`).join("")}
          </tbody></table></div></div>` : "";
  
      const methodTable = `<div class="card pad">
          <div class="section-title">Metode pembayaran</div>
          <table class="rk-table"><thead><tr><th>Metode</th><th class="r">Pesanan</th><th class="r">Pendapatan</th></tr></thead><tbody>
          ${d.methods.map((x) => `<tr><td>${esc(x.name)}</td><td class="r">${num(x.orders)}</td><td class="r">${rupiah(x.revenue)}</td></tr>`).join("")}
          </tbody></table>
          ${d.service || d.tax ? `<p class="muted sm rk-note">Sudah termasuk${d.service ? ` layanan ${rupiah(d.service)}` : ""}${d.service && d.tax ? " dan" : ""}${d.tax ? ` pajak ${rupiah(d.tax)}` : ""}.</p>` : ""}
        </div>`;
  
      const top = `<div class="card pad">
          <div class="section-title">Menu terlaris</div>
          ${barRows(d.topItems, (x) => x.qty, (x) => `${num(x.qty)} &middot; ${rupiah(x.revenue)}`, 10)}
        </div>`;
      const cats = `<div class="card pad">
          <div class="section-title">Per kategori</div>
          ${barRows(d.cats, (x) => x.revenue, (x) => `${rupiah(x.revenue)} <span class="muted sm">&middot; ${num(x.qty)} item</span>`, 10)}
        </div>`;
  
      const SHOW = 200;
      const orderRows = d.rows.slice().reverse().slice(0, SHOW);
      const list = `<div class="card pad">
          <div class="section-title">Daftar pesanan</div>
          <div class="rk-scroll"><table class="rk-table rk-orders"><thead><tr><th>Kode</th><th>Waktu</th><th>Meja</th><th>Item</th><th>Metode</th><th class="r">Total</th></tr></thead><tbody>
          ${orderRows.map((r) => `<tr><td><b>${esc(r.code)}</b></td><td class="nw">${esc(fmtDT(r.date))}</td><td class="nw">${esc(r.meja)}</td><td>${esc(r.itemsText)}</td><td class="nw">${esc(r.method)}</td><td class="r nw">${rupiah(r.total)}</td></tr>`).join("")}
          </tbody></table></div>
          ${d.rows.length > SHOW ? `<p class="muted sm rk-note">Menampilkan ${SHOW} pesanan terbaru dari ${num(d.rows.length)}. Seluruh pesanan ada di file Excel dan PDF.</p>` : ""}
        </div>`;
  
      return head + stats
        + (d.truncated ? `<div class="order-warn" style="margin-bottom:14px">${ic("info")}Periode ini memuat lebih dari ${num(LIMIT)} pesanan, rekap hanya mencakup ${num(LIMIT)} pesanan pertama. Persempit rentang tanggal.</div>` : "")
        + `<div class="dash-cols rk-cols">${dailyTable || methodTable}${top}</div>`
        + `<div class="dash-cols rk-cols">${dailyTable ? methodTable : cats}${dailyTable ? cats : ""}</div>`
        + (sk ? `<p class="muted sm rk-note">${sk}</p>` : "")
        + list;
    }
  
    function skippedText(d) {
      const parts = NOT_COUNTED.filter(([k]) => d.skipped[k]).map(([k, l]) => `${d.skipped[k]} ${l}`);
      return parts.length ? `Tidak dihitung sebagai penjualan: ${parts.join(", ")}.` : "";
    }
  
    function draw() { if (S.page === "rekap") renderPage(); }
  
    /* ---------- Muat pustaka ekspor saat dibutuhkan ---------- */
    const loaded = {};
    function loadScript(key) {
      if (loaded[key]) return loaded[key];
      loaded[key] = new Promise((res, rej) => {
        const s = document.createElement("script");
        s.src = LIBS[key]; s.async = true;
        s.onload = res;
        s.onerror = () => { delete loaded[key]; rej(new Error("Gagal memuat pustaka ekspor. Periksa koneksi internet.")); };
        document.head.appendChild(s);
      });
      return loaded[key];
    }
  
    const fileBase = (d) => `Rekap-Penjualan_${ymd(d.from)}${ymd(d.from) === ymd(d.to) ? "" : "_sd_" + ymd(d.to)}`;
    function saveBlob(blob, name) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    }
    const periodText = (d) => (ymd(d.from) === ymd(d.to) ? fmtDayShort(d.from) : `${fmtDayShort(d.from)} - ${fmtDayShort(d.to)}`);
  
    /* ---------- Ekspor Excel ---------- */
    // ExcelJS menyimpan Date sebagai UTC; geser agar Excel menampilkan jam setempat yang sama dengan di panel admin
    const xlDate = (x) => new Date(Date.UTC(x.getFullYear(), x.getMonth(), x.getDate(), x.getHours(), x.getMinutes(), x.getSeconds()));
  
    async function buildWorkbook(ExcelJS, d, brand, stamp) {
      const wb = new ExcelJS.Workbook();
      wb.creator = brand; wb.created = new Date();
      const GREEN = "FF127A50", SOFT = "FFE4F3EC", NAVY = "FF14274E", LINE = "FFE8E2DA";
      const MONEY = '"Rp" #,##0', INT = "#,##0";
      const thin = { style: "thin", color: { argb: LINE } };
      const box = { top: thin, left: thin, bottom: thin, right: thin };
  
      const styleHeader = (row) => row.eachCell((c) => {
        c.font = { bold: true, color: { argb: "FFFFFFFF" } };
        c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: GREEN } };
        c.alignment = { vertical: "middle", horizontal: c.col && c._right ? "right" : "left", wrapText: true };
        c.border = box;
      });
      // tabel generik: kolom [{h, key, w, fmt, right}]
      function table(ws, startRow, cols, rows, totalRow) {
        const hr = ws.getRow(startRow);
        cols.forEach((c, i) => { const cell = hr.getCell(i + 1); cell.value = c.h; cell._right = !!c.right; });
        styleHeader(hr);
        hr.eachCell((c, n) => { c.alignment = { vertical: "middle", horizontal: cols[n - 1].right ? "right" : "left", wrapText: true }; });
        hr.height = 22;
        rows.forEach((r, ri) => {
          const row = ws.getRow(startRow + 1 + ri);
          cols.forEach((c, i) => {
            const cell = row.getCell(i + 1);
            cell.value = r[c.key];
            if (c.fmt) cell.numFmt = c.fmt;
            cell.border = box;
            cell.alignment = { vertical: "top", horizontal: c.right ? "right" : "left", wrapText: !!c.wrap };
          });
        });
        let end = startRow + rows.length;
        if (totalRow) {
          const row = ws.getRow(end + 1);
          cols.forEach((c, i) => {
            const cell = row.getCell(i + 1);
            cell.value = totalRow[c.key] === undefined ? null : totalRow[c.key];
            if (c.fmt) cell.numFmt = c.fmt;
            cell.font = { bold: true, color: { argb: NAVY } };
            cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: SOFT } };
            cell.border = box;
            cell.alignment = { horizontal: c.right ? "right" : "left" };
          });
          end += 1;
        }
        cols.forEach((c, i) => { const col = ws.getColumn(i + 1); col.width = Math.max(col.width || 0, c.w); });
        return end;
      }
      const title = (ws, text, sub, span) => {
        ws.mergeCells(1, 1, 1, span); ws.getCell(1, 1).value = text;
        ws.getCell(1, 1).font = { bold: true, size: 15, color: { argb: GREEN } };
        ws.mergeCells(2, 1, 2, span); ws.getCell(2, 1).value = sub;
        ws.getCell(2, 1).font = { color: { argb: "FF667189" } };
        ws.getRow(1).height = 24;
      };
  
      /* --- Ringkasan --- */
      const s1 = wb.addWorksheet("Ringkasan", { views: [{ showGridLines: false }] });
      s1.getColumn(1).width = 30; s1.getColumn(2).width = 20; s1.getColumn(3).width = 18; s1.getColumn(4).width = 16;
      title(s1, `Rekap Penjualan - ${brand}`, `Periode ${periodText(d)}  |  Dibuat ${stamp}`, 4);
      const kv = [
        ["Pendapatan", d.revenue, MONEY], ["Jumlah pesanan", d.count, INT], ["Rata-rata per pesanan", d.avg, MONEY],
        ["Item terjual", d.itemsSold, INT], ["Termasuk layanan", d.service, MONEY], ["Termasuk pajak", d.tax, MONEY]
      ];
      let r = 4;
      kv.forEach(([k, v, f]) => {
        s1.getCell(r, 1).value = k; s1.getCell(r, 1).font = { bold: true, color: { argb: NAVY } };
        const c = s1.getCell(r, 2); c.value = v; c.numFmt = f; c.alignment = { horizontal: "right" };
        s1.getCell(r, 1).border = box; c.border = box; r++;
      });
      r += 1;
      s1.getCell(r, 1).value = "Metode pembayaran"; s1.getCell(r, 1).font = { bold: true, size: 12, color: { argb: NAVY } }; r++;
      r = table(s1, r, [
        { h: "Metode", key: "name", w: 30 }, { h: "Pesanan", key: "orders", w: 20, fmt: INT, right: true }, { h: "Pendapatan", key: "revenue", w: 18, fmt: MONEY, right: true }
      ], d.methods, { name: "Total", orders: d.count, revenue: d.revenue }) + 2;
      s1.getCell(r, 1).value = "Per kategori"; s1.getCell(r, 1).font = { bold: true, size: 12, color: { argb: NAVY } }; r++;
      r = table(s1, r, [
        { h: "Kategori", key: "name", w: 30 }, { h: "Item terjual", key: "qty", w: 20, fmt: INT, right: true }, { h: "Pendapatan", key: "revenue", w: 18, fmt: MONEY, right: true }
      ], d.cats, { name: "Total", qty: d.itemsSold, revenue: d.cats.reduce((a, x) => a + x.revenue, 0) }) + 2;
      const sk = NOT_COUNTED.filter(([k]) => d.skipped[k]);
      if (sk.length) {
        s1.getCell(r, 1).value = "Tidak dihitung sebagai penjualan"; s1.getCell(r, 1).font = { bold: true, size: 12, color: { argb: NAVY } }; r++;
        sk.forEach(([k, l]) => { s1.getCell(r, 1).value = l.charAt(0).toUpperCase() + l.slice(1); const c = s1.getCell(r, 2); c.value = d.skipped[k]; c.numFmt = INT; c.alignment = { horizontal: "right" }; r++; });
      }
  
      /* --- Harian --- */
      const s2 = wb.addWorksheet("Harian", { views: [{ state: "frozen", ySplit: 1 }] });
      const e2 = table(s2, 1, [
        { h: "Tanggal", key: "date", w: 16, fmt: "dd/mm/yyyy" }, { h: "Hari", key: "day", w: 12 },
        { h: "Pesanan", key: "orders", w: 12, fmt: INT, right: true }, { h: "Item", key: "items", w: 12, fmt: INT, right: true },
        { h: "Pendapatan", key: "revenue", w: 18, fmt: MONEY, right: true }
      ], d.daily.map((x) => ({ ...x, day: x.date.toLocaleDateString("id-ID", { weekday: "long" }), date: xlDate(x.date) })),
      { date: "Total", orders: d.count, items: d.itemsSold, revenue: d.revenue });
      s2.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 5 } };
  
      /* --- Menu terlaris --- */
      const s3 = wb.addWorksheet("Menu Terlaris", { views: [{ state: "frozen", ySplit: 1 }] });
      table(s3, 1, [
        { h: "No", key: "no", w: 6, right: true }, { h: "Menu", key: "name", w: 36 }, { h: "Kategori", key: "cat", w: 18 },
        { h: "Terjual", key: "qty", w: 12, fmt: INT, right: true }, { h: "Pendapatan", key: "revenue", w: 18, fmt: MONEY, right: true }
      ], d.topItems.map((x, i) => ({ ...x, no: i + 1 })), { name: "Total", qty: d.itemsSold, revenue: d.topItems.reduce((a, x) => a + x.revenue, 0) });
  
      /* --- Pesanan --- */
      const s4 = wb.addWorksheet("Pesanan", { views: [{ state: "frozen", ySplit: 1 }] });
      table(s4, 1, [
        { h: "No", key: "no", w: 6, right: true }, { h: "Kode", key: "code", w: 14 }, { h: "Waktu", key: "date", w: 18, fmt: "dd/mm/yyyy hh:mm" },
        { h: "Meja", key: "meja", w: 14 }, { h: "Area", key: "area", w: 12 }, { h: "Item", key: "itemsText", w: 48, wrap: true },
        { h: "Jml item", key: "qty", w: 10, fmt: INT, right: true }, { h: "Metode", key: "method", w: 15 }, { h: "Status", key: "status", w: 14 },
        { h: "Catatan", key: "note", w: 28, wrap: true }, { h: "Total", key: "total", w: 16, fmt: MONEY, right: true }
      ], d.rows.map((x, i) => ({ ...x, date: xlDate(x.date), no: i + 1 })), { code: "Total", qty: d.itemsSold, total: d.revenue });
      s4.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 11 } };
  
      /* --- Detail item (satu baris per item per pesanan, siap dipivot) --- */
      const s5 = wb.addWorksheet("Detail Item", { views: [{ state: "frozen", ySplit: 1 }] });
      const det = [];
      d.rows.forEach((x) => x.items.forEach((i) => det.push({
        code: x.code, date: xlDate(x.date), meja: x.meja, name: i.name, qty: Number(i.qty) || 0,
        price: Number(i.price) || 0, sub: (Number(i.price) || 0) * (Number(i.qty) || 0), method: x.method
      })));
      table(s5, 1, [
        { h: "Kode", key: "code", w: 14 }, { h: "Waktu", key: "date", w: 18, fmt: "dd/mm/yyyy hh:mm" }, { h: "Meja", key: "meja", w: 14 },
        { h: "Menu", key: "name", w: 36 }, { h: "Qty", key: "qty", w: 8, fmt: INT, right: true },
        { h: "Harga", key: "price", w: 14, fmt: MONEY, right: true }, { h: "Subtotal", key: "sub", w: 16, fmt: MONEY, right: true }, { h: "Metode", key: "method", w: 15 }
      ], det);
      s5.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 8 } };
      return wb;
    }
  
    async function exportXlsx() {
      const d = R.data;
      await loadScript("exceljs");
      const wb = await buildWorkbook(window.ExcelJS, d, brandName(), fmtStamp(new Date()));
      const buf = await wb.xlsx.writeBuffer();
      saveBlob(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), fileBase(d) + ".xlsx");
    }
  
    /* ---------- Ekspor PDF ---------- */
    function buildPdf(jsPDFCtor, d, brand, stamp) {
      const doc = new jsPDFCtor({ unit: "pt", format: "a4" });
      const W = doc.internal.pageSize.getWidth(), M = 40;
      const GREEN = [18, 122, 80], NAVY = [20, 39, 78], MUTED = [102, 113, 137], SOFT = [228, 243, 236];
      const rp = (n) => "Rp " + num(n);
      const common = {
        theme: "grid", margin: { left: M, right: M },
        styles: { font: "helvetica", fontSize: 8.5, cellPadding: 4, lineColor: [232, 226, 218], lineWidth: 0.5, textColor: NAVY, overflow: "linebreak" },
        headStyles: { fillColor: GREEN, textColor: 255, fontStyle: "bold" },
        footStyles: { fillColor: SOFT, textColor: NAVY, fontStyle: "bold" },
        alternateRowStyles: { fillColor: [251, 249, 246] }
      };
      // judul & baris total kolom angka ikut rata kanan (columnStyles hanya memengaruhi isi tabel)
      const right = (cols) => (h) => { if (h.section !== "body" && cols.includes(h.column.index)) h.cell.styles.halign = "right"; };
      const heading = (text, y) => { doc.setFont("helvetica", "bold"); doc.setFontSize(11); doc.setTextColor(...NAVY); doc.text(text, M, y); return y + 6; };
      const lastY = () => doc.lastAutoTable.finalY;
      const room = (y, need) => { if (y + need > doc.internal.pageSize.getHeight() - 50) { doc.addPage(); return 50; } return y; };
  
      // Judul
      doc.setFont("helvetica", "bold"); doc.setFontSize(18); doc.setTextColor(...GREEN);
      doc.text("Rekap Penjualan", M, 52);
      doc.setFontSize(11); doc.setTextColor(...NAVY); doc.text(brand, M, 70);
      doc.setFont("helvetica", "normal"); doc.setFontSize(9); doc.setTextColor(...MUTED);
      doc.text(`Periode ${periodText(d)}`, M, 85);
      doc.text(`Dibuat ${stamp}`, W - M, 52, { align: "right" });
  
      // Ringkasan (4 kotak)
      const boxes = [["Pendapatan", rp(d.revenue)], ["Pesanan", num(d.count)], ["Rata-rata/pesanan", rp(d.avg)], ["Item terjual", num(d.itemsSold)]];
      const bw = (W - 2 * M - 3 * 8) / 4;
      boxes.forEach(([k, v], i) => {
        const x = M + i * (bw + 8);
        doc.setFillColor(...SOFT); doc.roundedRect(x, 100, bw, 46, 6, 6, "F");
        doc.setFont("helvetica", "normal"); doc.setFontSize(8); doc.setTextColor(...MUTED); doc.text(k, x + 9, 117);
        doc.setFont("helvetica", "bold"); doc.setFontSize(12); doc.setTextColor(...NAVY); doc.text(v, x + 9, 136);
      });
      let y = 164;
      if (d.service || d.tax) {
        doc.setFont("helvetica", "normal"); doc.setFontSize(8.5); doc.setTextColor(...MUTED);
        doc.text(`Sudah termasuk${d.service ? ` layanan ${rp(d.service)}` : ""}${d.service && d.tax ? " dan" : ""}${d.tax ? ` pajak ${rp(d.tax)}` : ""}.`, M, y);
        y += 22;
      }
  
      // Per hari
      if (d.days > 1) {
        y = heading("Pendapatan per hari", y);
        doc.autoTable({ ...common, startY: y,
          head: [["Tanggal", "Pesanan", "Item", "Pendapatan"]],
          body: d.daily.map((x) => [fmtDay(x.date), num(x.orders), num(x.items), rp(x.revenue)]),
          foot: [["Total", num(d.count), num(d.itemsSold), rp(d.revenue)]], showFoot: "lastPage",
          columnStyles: { 1: { halign: "right" }, 2: { halign: "right" }, 3: { halign: "right" } },
          didParseCell: right([1, 2, 3])
        });
        y = lastY() + 22;
      }
  
      // Metode + kategori
      y = room(y, 90);
      y = heading("Metode pembayaran", y);
      doc.autoTable({ ...common, startY: y,
        head: [["Metode", "Pesanan", "Pendapatan"]],
        body: d.methods.map((x) => [x.name, num(x.orders), rp(x.revenue)]),
        foot: [["Total", num(d.count), rp(d.revenue)]],
        columnStyles: { 1: { halign: "right" }, 2: { halign: "right" } },
        didParseCell: right([1, 2])
      });
      y = lastY() + 22;
  
      y = room(y, 90);
      y = heading("Per kategori", y);
      doc.autoTable({ ...common, startY: y,
        head: [["Kategori", "Item terjual", "Pendapatan"]],
        body: d.cats.map((x) => [x.name, num(x.qty), rp(x.revenue)]),
        columnStyles: { 1: { halign: "right" }, 2: { halign: "right" } },
        didParseCell: right([1, 2])
      });
      y = lastY() + 22;
  
      // Menu terlaris
      y = room(y, 90);
      y = heading("Menu terlaris", y);
      doc.autoTable({ ...common, startY: y,
        head: [["No", "Menu", "Kategori", "Terjual", "Pendapatan"]],
        body: d.topItems.slice(0, 20).map((x, i) => [i + 1, x.name, x.cat, num(x.qty), rp(x.revenue)]),
        columnStyles: { 0: { halign: "right", cellWidth: 28 }, 3: { halign: "right" }, 4: { halign: "right" } },
        didParseCell: right([0, 3, 4])
      });
      y = lastY() + 12;
      const sk = NOT_COUNTED.filter(([k]) => d.skipped[k]).map(([k, l]) => `${d.skipped[k]} ${l}`);
      if (sk.length) {
        y = room(y, 20);
        doc.setFont("helvetica", "normal"); doc.setFontSize(8.5); doc.setTextColor(...MUTED);
        doc.text(`Tidak dihitung sebagai penjualan: ${sk.join(", ")}.`, M, y + 4);
      }
  
      // Daftar pesanan (halaman baru)
      doc.addPage();
      y = heading("Daftar pesanan", 50);
      doc.autoTable({ ...common, startY: y,
        head: [["No", "Kode", "Waktu", "Meja", "Item", "Metode", "Total"]],
        body: d.rows.map((x, i) => [i + 1, x.code, fmtDT(x.date), x.meja, x.itemsText, x.method, rp(x.total)]),
        foot: [["", "Total", "", "", "", "", rp(d.revenue)]], showFoot: "lastPage",
        styles: { ...common.styles, fontSize: 8 },
        columnStyles: { 0: { halign: "right", cellWidth: 24 }, 1: { cellWidth: 56 }, 2: { cellWidth: 70 }, 3: { cellWidth: 44 }, 5: { cellWidth: 52 }, 6: { halign: "right", cellWidth: 66 } },
        didParseCell: right([0, 6])
      });
  
      // Nomor halaman
      const n = doc.internal.getNumberOfPages();
      for (let p = 1; p <= n; p++) {
        doc.setPage(p);
        doc.setFont("helvetica", "normal"); doc.setFontSize(8); doc.setTextColor(...MUTED);
        doc.text(`${brand} - Rekap Penjualan`, M, doc.internal.pageSize.getHeight() - 24);
        doc.text(`Halaman ${p} dari ${n}`, W - M, doc.internal.pageSize.getHeight() - 24, { align: "right" });
      }
      return doc;
    }
  
    async function exportPdf() {
      const d = R.data;
      await loadScript("jspdf");
      await loadScript("autotable");
      const doc = buildPdf(window.jspdf.jsPDF, d, brandName(), fmtStamp(new Date()));
      saveBlob(doc.output("blob"), fileBase(d) + ".pdf");
    }
  
    async function runExport(kind) {
      if (R.busyExport || !R.data || !R.data.count) return;
      R.busyExport = kind; draw();
      try {
        await (kind === "xlsx" ? exportXlsx() : exportPdf());
        toast(kind === "xlsx" ? "File Excel diunduh." : "File PDF diunduh.");
      } catch (e) {
        console.error(e);
        toast("Ekspor gagal: " + (e && e.message ? e.message : "terjadi kesalahan"));
      } finally {
        R.busyExport = ""; draw();
      }
    }
  
    /* ---------- Event ---------- */
    document.addEventListener("click", (e) => {
      const el = e.target.closest("[data-rk]");
      if (!el || S.page !== "rekap") return;
      const act = el.dataset.rk;
      if (act === "preset") {
        R.preset = el.dataset.key;
        if (R.preset === "custom") {
          const [a, b] = presetRange("today");
          if (!R.from) R.from = ymd(a);
          if (!R.to) R.to = ymd(b);
          draw(); // tunggu pengguna menekan "Tampilkan"
        } else load();
      }
      if (act === "apply") {
        const f = $("#rkFrom"), t = $("#rkTo");
        if (f) R.from = f.value;
        if (t) R.to = t.value;
        load();
      }
      if (act === "xlsx" || act === "pdf") runExport(act);
    });
    document.addEventListener("change", (e) => {
      if (e.target.id === "rkFrom") R.from = e.target.value;
      if (e.target.id === "rkTo") R.to = e.target.value;
    });
  
    /* ---------- Daftarkan halaman ---------- */
    ICONS.rekap = svg('<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>');
    PAGES.rekap = {
      title: "Rekap Penjualan",
      render: pgRekap,
      mount() { if (R.state === "idle") load(); }
    };
    hydrate(); // ikon menu Rekap (menu sudah ada di admin.html)
  })();