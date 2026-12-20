/* ==========================
   Outletmu - pay.js
   Pembayaran sisi pelanggan (mode "bayar di awal"):
     Transfer : QRIS / rekening kedai + unggah bukti (maks 3 kali, batas 15 menit) -> admin memverifikasi
     Tunai    : kartu "Bayar di Kasir" (batas 30 menit) -> kasir menekan "Terima tunai"
   Status pesanan:
     menunggu_bayar -> (transfer) verifikasi -> baru (Pesanan Terkirim) | menunggu_bayar (bukti ditolak) | gagal
                    -> (tunai)    baru
                    -> kedaluwarsa bila waktu habis
   Dimuat setelah app.js & live.js.
   ========================== */

   const Pay = (() => {
    const KEY = "outletmu_pay";
    const TRANSFER_MS = 15 * 60 * 1000;
    const CASH_MS = 30 * 60 * 1000;
    const MAX_PROOF = 3; // 1 kiriman awal + 2 kirim ulang
    const hasDb = typeof db !== "undefined";
  
    let rec = null;       // { id, code, total, method, meja }
    let order = null;     // data pesanan terbaru
    let unsub = null;
    let viewing = false;
    let picked = null;    // berkas bukti yang dipilih
    let pickedUrl = "";
    let busy = false;
    let lastSig = "";
  
    // Catatan pembayaran disimpan di localStorage DAN sessionStorage: browser dalam-aplikasi (Google Lens/Google app)
    // kadang mengosongkan salah satunya saat pengguna berpindah ke aplikasi e-wallet lalu kembali.
    const read = () => {
      for (const st of [localStorage, sessionStorage]) {
        try { const v = JSON.parse(st.getItem(KEY)); if (v) return v; } catch (e) { /* coba berikutnya */ }
      }
      return null;
    };
    const write = () => {
      for (const st of [localStorage, sessionStorage]) {
        try { rec ? st.setItem(KEY, JSON.stringify(rec)) : st.removeItem(KEY); } catch (e) { /* diabaikan */ }
      }
    };
    const ms = (v) => (v && v.toMillis ? v.toMillis() : typeof v === "number" ? v : 0);
    const mmss = (n) => { n = Math.max(0, Math.ceil(n / 1000)); return String(Math.floor(n / 60)).padStart(2, "0") + ":" + String(n % 60).padStart(2, "0"); };
    const WAITING = ["menunggu_bayar", "verifikasi"];
  
    function deadline() {
      if (!order || !rec) return 0;
      const created = ms(order.createdAt) || Date.now();
      return created + (rec.method === "cash" ? CASH_MS : TRANSFER_MS);
    }
    const expired = () => order && order.status === "menunggu_bayar" && Date.now() > deadline();
    const attemptsLeft = () => MAX_PROOF - ((order && order.proofs) || []).length;
  
    /* Ada pesanan yang masih harus diselesaikan pembayarannya? */
    function active() {
      return !!(rec && order && WAITING.includes(order.status) && !expired());
    }
  
    /* ---------- Siklus ---------- */
    function begin(info) {
      rec = { id: info.id, code: info.code, total: info.total, method: info.method, meja: info.meja, coll: info.coll || "orders", ts: Date.now() };
      order = null;
      picked = null; lastSig = "";
      write();
      watch();
    }
  
    function clear() {
      if (unsub) { unsub(); unsub = null; }
      rec = null; order = null; picked = null; viewing = false; lastSig = "";
      write();
      renderBar();
      if (typeof onSession === "function") onSession(); // buka kembali tombol pesan
    }
  
    function watch() {
      if (!hasDb || !rec || unsub) return;
      unsub = db.collection(rec.coll || "orders").doc(rec.id).onSnapshot((snap) => {
        if (!snap.exists) { clear(); return; }
        const prev = order && order.status;
        order = snap.data({ serverTimestamps: "estimate" });
        if (order.payMethod && rec.method !== order.payMethod) { rec.method = order.payMethod; write(); } // metode diganti (di HP ini atau lainnya)
        if (rec.coll === "payments") {
          if (prev && prev !== order.status) notifyPayment(prev, order.status);
          if (order.status === "lunas" && typeof Bill !== "undefined") Bill.remove(order.orderIds || []);
        }
        if (!WAITING.includes(order.status) && !viewing) { clear(); return; }
        renderBar();
        if (viewing) {
          const sig = [order.status, order.payMethod, (order.proofs || []).length, order.payNote || "", expired()].join("|");
          if (sig !== lastSig) renderPay();
        }
        if (typeof onSession === "function") onSession(); // perbarui tombol pesan (active() berubah)
      }, () => { /* diabaikan */ });
    }
  
    const PAY_MSG = {
      verifikasi: ["Bukti transfer sedang diproses", "clock", false, "Bukti transfer pembayaran sedang diperiksa admin."],
      lunas: ["Pembayaran diterima", "check", false, "Terima kasih! Pembayaran tagihan meja sudah diterima."],
      gagal: ["Pembayaran Gagal", "x", true, "Pembayaran tidak dapat diverifikasi. Hubungi admin lewat chat."],
      kedaluwarsa: ["Waktu pembayaran habis", "x", true, "Waktu pembayaran habis. Buka tagihan untuk membayar lagi."]
    };
    function notifyPayment(prev, now) {
      let m = PAY_MSG[now];
      if (now === "menunggu_bayar" && prev === "verifikasi") m = ["Bukti transfer ditolak", "x", true, "Bukti transfer ditolak. Buka pembayaran untuk kirim ulang."];
      if (!m) return;
      toast(m[0], m[2] ? "warn" : "ok", m[1]);
      if (typeof Live !== "undefined" && Live.notify) Live.notify(m[2] ? "batal" : "selesai", m[0], m[3]);
    }
  
    /* ---------- Bar pengingat ---------- */
    function renderBar() {
      const bar = $("#payBar");
      if (!bar) return;
      if (!rec || !order || viewing || !(WAITING.includes(order.status))) { bar.hidden = true; return; }
      let t;
      if (order.status === "verifikasi") t = "Bukti transfer sedang diproses";
      else if (expired()) t = "Waktu pembayaran habis";
      else t = (rec.method === "cash" ? "Bayar di kasir " : "Selesaikan pembayaran ") + rec.code + " · sisa " + mmss(deadline() - Date.now());
      bar.hidden = false;
      bar.innerHTML = `<span>${esc(t)}</span><button type="button" data-pay-act="open">Lihat</button>`;
    }
  
    /* ---------- Salin ---------- */
    async function copy(text) {
      try { await navigator.clipboard.writeText(text); }
      catch (e) {
        const ta = document.createElement("textarea");
        ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select();
        try { document.execCommand("copy"); } catch (x) { /* diabaikan */ }
        ta.remove();
      }
      toast("Disalin", "ok", "check");
    }
  
    /* ---------- Tampilan kartu ---------- */
    function open() {
      if (!rec) return;
      showSheetRaw(); // (menutup panel lain -> memicu onClose, jadi tandai viewing sesudahnya)
      viewing = true; lastSig = "";
      renderBar();
      renderPay();
    }
  
    function onClose() {
      if (!viewing) return;
      viewing = false;
      if (order && !WAITING.includes(order.status)) { clear(); return; }
      renderBar();
    }
  
    const doneCard = (icon_, title, text, extra = "") => `
      <div class="done"><div class="done-ic">${icon(icon_)}</div><h4>${title}</h4><p>${text}</p>${extra}</div>`;
  
    function renderPay() {
      const body = $("#sheetBody"), foot = $("#sheetFoot"), title = $("#sheetTitle");
      if (!order) { title.textContent = "Pembayaran"; body.innerHTML = '<div class="empty" style="grid-column:auto">Memuat...</div>'; foot.innerHTML = ""; return; }
      lastSig = [order.status, order.payMethod, (order.proofs || []).length, order.payNote || "", expired()].join("|");
      const cfg = Session.payConf();
      const st = order.status;
      const isPay = rec.coll === "payments";
      const expiredCard = () => doneCard("x", isPay ? "Waktu pembayaran habis" : "Pesanan dibatalkan otomatis",
        isPay ? `Pembayaran ${esc(rec.code)} tidak diterima tepat waktu. Buka tagihan lagi untuk membayar.`
              : `Pembayaran untuk ${esc(rec.code)} tidak diterima tepat waktu. Silakan pesan ulang.`);
      const closeFoot = `<button class="btn-primary btn-block" id="btnPayClose">Kembali ke Menu</button>`;
  
      if (st === "menunggu_bayar" && expired()) {
        title.textContent = "Waktu Pembayaran Habis";
        body.innerHTML = expiredCard();
        foot.innerHTML = closeFoot; return;
      }
      if (st === "kedaluwarsa") {
        title.textContent = "Waktu Pembayaran Habis";
        body.innerHTML = expiredCard();
        foot.innerHTML = closeFoot; return;
      }
      if (st === "gagal") {
        title.textContent = isPay ? "Pembayaran Gagal" : "Pesanan Gagal";
        body.innerHTML = doneCard("x", isPay ? "Pembayaran Gagal" : "Pesanan Gagal", esc(order.payNote || "Pembayaran tidak dapat diverifikasi.") + "<br>Hubungi admin lewat chat jika ada pertanyaan.", `<span class="code">${esc(rec.code)}</span>`);
        foot.innerHTML = closeFoot; return;
      }
      if (st === "dibatalkan") {
        title.textContent = "Pesanan Dibatalkan";
        const rf = order.refundAmount ? `Refund ${rupiah(order.refundAmount)} akan diproses kasir.` : "";
        body.innerHTML = doneCard("x", "Pesanan dibatalkan", esc(rf), `<span class="code">${esc(rec.code)}</span>`);
        foot.innerHTML = closeFoot; return;
      }
      if (st === "verifikasi") {
        const last = (order.proofs || []).slice(-1)[0];
        title.textContent = "Pembayaran";
        body.innerHTML = `<div class="done"><div class="done-ic spin-ic">${icon("clock")}</div><h4>Bukti transfer sedang diproses</h4>
          <p>Admin sedang memeriksa bukti transfer Anda. Halaman ini akan berubah otomatis.</p>
          ${last ? `<img class="proof-thumb" src="${esc(last.url)}" alt="Bukti transfer">` : ""}
          <span class="code">${esc(rec.code)}</span></div>`;
        foot.innerHTML = `<button class="btn-primary btn-block" id="btnPayClose">Tutup</button>`;
        return;
      }
      if (isPay && st === "lunas") {
        title.textContent = "Pembayaran Diterima";
        body.innerHTML = doneCard("check", "Pembayaran Diterima", "Terima kasih! Tagihan meja sudah lunas.", `<span class="code">${esc(rec.code)}</span>`);
        foot.innerHTML = closeFoot; return;
      }
      if (st !== "menunggu_bayar") { // baru / diproses / siap / selesai
        title.textContent = "Pesanan Terkirim";
        body.innerHTML = doneCard("check", "Pesanan Terkirim", `Pembayaran diterima. Pesanan Anda sedang disiapkan dan akan diantar ke ${esc(rec.meja)}.`, `<span class="code">${esc(rec.code)}</span>`);
        foot.innerHTML = closeFoot; return;
      }
  
      // ---- menunggu_bayar ----
      const warn = order.payNote
        ? `<div class="sheet-block warn">${icon("info")}<span>Bukti sebelumnya ditolak: ${esc(order.payNote)}. Silakan kirim ulang (sisa ${attemptsLeft()} kali).</span></div>` : "";
      const timer = `<div class="pay-timer">${icon("clock")}<span>Selesaikan dalam <b id="payTimer">${mmss(deadline() - Date.now())}</b></span></div>`;
      const amount = `<div class="pay-amount"><small>Total pembayaran</small><b>${rupiah(rec.total)}</b>
        ${rec.method === "transfer" ? `<button type="button" class="copy-btn" data-copy="${rec.total}">${icon("copy")}Salin nominal</button>` : ""}</div>`;
  
      if (rec.method === "cash") {
        title.textContent = "Bayar di Kasir";
        body.innerHTML = `${amount}${timer}
          <div class="cash-card"><small>Tunjukkan kode ini ke kasir</small><b>${esc(rec.code)}</b>
          <p>Pesanan baru masuk ke dapur setelah kasir menerima pembayaran tunai Anda. ${esc(rec.meja)}</p></div>`;
        const canTransfer = cfg.transfer && attemptsLeft() > 0 && Date.now() < (ms(order.createdAt) || Date.now()) + TRANSFER_MS;
        foot.innerHTML = `<button class="btn-primary btn-block" id="btnPayClose">Tutup</button>
          ${canTransfer ? `<button type="button" class="btn-ghost btn-block" data-pay-switch="transfer">Ganti ke Transfer (QRIS / rekening)</button>` : ""}`;
        return;
      }
  
      title.textContent = "Pembayaran Transfer";
      const qris = cfg.qrisUrl
        ? `<div class="pay-block"><div class="pay-label">QRIS</div><img class="qris-img" src="${esc(cfg.qrisUrl)}" alt="QRIS">
            <div class="qris-note">Masukkan nominal sesuai total. QRIS ini tidak membawa nominal otomatis.</div>
            <a class="link-btn" href="${esc(cfg.qrisUrl)}" download="qris.jpg" target="_blank" rel="noopener">${icon("download")}Simpan QR</a></div>` : "";
      const bank = cfg.accNo
        ? `<div class="pay-block"><div class="pay-label">Transfer Bank</div>
            <div class="bank-row"><div><b>${esc(cfg.bankName || "Rekening")}</b><div class="acc">${esc(cfg.accNo)}</div><small>a.n. ${esc(cfg.accName || "-")}</small></div>
            <button type="button" class="copy-btn" data-copy="${esc(cfg.accNo)}">${icon("copy")}Salin</button></div></div>` : "";
      body.innerHTML = `${amount}${timer}${warn}${qris}${bank}
        <div class="pay-block"><div class="pay-label">Unggah bukti transfer</div>
          <label class="upload-box"><input type="file" accept="image/*" id="proofFile" hidden>
            <span id="proofHint">${icon("image")}<span>${picked ? esc(picked.name) : "Pilih foto bukti transfer"}</span></span></label>
          <img class="proof-thumb" id="proofPrev" alt="" ${pickedUrl ? `src="${pickedUrl}"` : "hidden"}>
          <div class="qris-note">Sisa percobaan kirim: ${attemptsLeft()} kali.</div></div>`;
      foot.innerHTML = `<button class="btn-primary btn-block" id="btnSendProof" ${picked ? "" : "disabled"}>Kirim bukti</button>
        ${cfg.cash ? `<button type="button" class="btn-ghost btn-block" data-pay-switch="cash">Ganti ke Tunai (bayar di kasir)</button>` : ""}`;
      hydrateIcons();
    }
  
    /* ---------- Unggah bukti ---------- */
    function shrink(file) {
      return new Promise((res, rej) => {
        const img = new Image(), u = URL.createObjectURL(file);
        img.onload = () => {
          const k = Math.min(1, 1280 / Math.max(img.width, img.height));
          const c = document.createElement("canvas");
          c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
          c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
          URL.revokeObjectURL(u);
          c.toBlob((b) => (b ? res(b) : rej(new Error("Gambar gagal diproses"))), "image/jpeg", 0.82);
        };
        img.onerror = () => { URL.revokeObjectURL(u); rej(new Error("Gambar tidak dapat dibaca")); };
        img.src = u;
      });
    }
  
    async function upload(blob) {
      const fd = new FormData();
      fd.append("file", blob, "bukti.jpg");
      fd.append("upload_preset", CLOUDINARY.proofPreset);
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 60000);
      try {
        const r = await fetch(`https://api.cloudinary.com/v1_1/${CLOUDINARY.cloudName}/image/upload`, { method: "POST", body: fd, signal: ctl.signal });
        let j = {};
        try { j = await r.json(); } catch (e) { /* bukan JSON */ }
        if (!r.ok || !j.secure_url) throw new Error((j.error && j.error.message) || ("HTTP " + r.status));
        return j.secure_url;
      } catch (e) {
        if (e && e.name === "AbortError") throw new Error("koneksi terlalu lambat");
        throw e;
      } finally { clearTimeout(timer); }
    }
  
    function pick(file) {
      if (pickedUrl) { URL.revokeObjectURL(pickedUrl); pickedUrl = ""; }
      picked = null;
      if (file) {
        // file.type bisa kosong di sebagian peramban HP/WebView -> andalkan ekstensi, validasi akhir oleh shrink()
        const looksImage = /^image\//.test(file.type) || (!file.type && /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(file.name || ""));
        if (!looksImage) { toast("Pilih berkas gambar (JPG/PNG).", "warn", "x"); }
        else if (file.size > 12 * 1024 * 1024) { toast("Ukuran gambar maksimal 12 MB.", "warn", "x"); }
        else { picked = file; pickedUrl = URL.createObjectURL(file); }
      }
      renderPay();
    }
  
    let doneFor = null, doneUrl = ""; // URL Cloudinary yang sudah berhasil untuk berkas terpilih (tidak diunggah ulang bila simpan ke Firestore gagal)
  
    async function sendProof() {
      if (!picked || busy || !order) return;
      if (attemptsLeft() <= 0) { toast("Batas kirim bukti tercapai. Hubungi admin lewat chat.", "warn", "x"); return; }
      busy = true;
      const btn = $("#btnSendProof");
      if (btn) { btn.disabled = true; btn.textContent = "Mengunggah..."; }
      let stage = "proses";
      try {
        if (!(doneFor === picked && doneUrl)) {
          let blob;
          try { blob = await shrink(picked); }
          catch (e) { if (picked.size > 10 * 1024 * 1024) throw e; blob = picked; } // gambar tak bisa dikecilkan (mis. HEIC): kirim berkas asli
          stage = "unggah";
          doneUrl = await upload(blob); doneFor = picked;
        }
        stage = "simpan";
        const url = doneUrl;
        await db.collection(rec.coll || "orders").doc(rec.id).update({
          proofs: [...(order.proofs || []), { url, at: Date.now() }],
          status: "verifikasi"
        });
        if (typeof Live !== "undefined" && Live.sendImage) Live.sendImage(url, `Bukti transfer ${rec.code}`); // salinan ke chat admin (upaya terbaik)
        if (pickedUrl) URL.revokeObjectURL(pickedUrl);
        picked = null; pickedUrl = ""; doneFor = null; doneUrl = "";
        toast("Bukti transfer terkirim", "ok", "check");
      } catch (e) {
        console.error(e);
        const why = (e && (e.code || e.message)) || "tidak diketahui";
        toast(e && e.code === "permission-denied"
          ? "Bukti ditolak sistem: waktu bayar habis atau batas kirim tercapai."
          : stage === "proses" ? "Gambar tidak bisa diproses. Coba foto/screenshot lain."
          : stage === "unggah" ? "Unggah gambar gagal (" + why + "). Coba lagi."
          : "Gagal menyimpan bukti (" + why + "). Coba lagi.", "warn", "x");
        if (btn) { btn.disabled = false; btn.textContent = "Kirim bukti"; }
      } finally {
        busy = false;
      }
    }
  
    /* ---------- Ganti metode pembayaran (transfer <-> tunai) ---------- */
    async function switchMethod(to) {
      if (busy || !order || !rec || order.status !== "menunggu_bayar" || to === rec.method) return;
      const label = to === "cash" ? "tunai (bayar di kasir)" : "transfer";
      if (!window.confirm("Ganti metode pembayaran ke " + label + "?")) return;
      busy = true;
      try {
        await db.collection(rec.coll || "orders").doc(rec.id).update({ payMethod: to });
        rec.method = to; write();
        if (pickedUrl) { URL.revokeObjectURL(pickedUrl); pickedUrl = ""; }
        picked = null; doneFor = null; doneUrl = ""; lastSig = "";
        toast(to === "cash" ? "Metode diganti ke tunai. Tunjukkan kode ke kasir." : "Metode diganti ke transfer.", "ok", "check");
        renderBar();
        renderPay();
      } catch (e) {
        console.error(e);
        toast(e && e.code === "permission-denied"
          ? "Tidak bisa mengganti metode: waktu 15 menit habis atau metode itu tidak aktif."
          : "Gagal mengganti metode. Coba lagi.", "warn", "x");
      } finally { busy = false; }
    }

    /* ---------- Event ---------- */
    document.addEventListener("click", (e) => {
      const sw = e.target.closest("[data-pay-switch]");
      if (sw) { switchMethod(sw.dataset.paySwitch); return; }
      const cp = e.target.closest("[data-copy]");
      if (cp) { copy(cp.dataset.copy); return; }
      if (e.target.closest('[data-pay-act="open"]')) { open(); return; }
      const id = e.target.closest("button")?.id;
      if (id === "btnPayClose") { closeSheet(); }
      if (id === "btnSendProof") sendProof();
    });
    document.addEventListener("change", (e) => {
      if (e.target.id === "proofFile") pick(e.target.files && e.target.files[0]);
    });
  
    /* ---------- Detak 1 detik: hitung mundur & kedaluwarsa ---------- */
    setInterval(() => {
      if (!rec || !order) return;
      const t = $("#payTimer");
      if (viewing && t && order.status === "menunggu_bayar") {
        const left = deadline() - Date.now();
        if (left <= 0) renderPay(); else t.textContent = mmss(left);
      }
      renderBar();
      if (expired() && typeof onSession === "function") onSession();
    }, 1000);
  
    /* ---------- Mulai ---------- */
    function init() {
      rec = read();
      // Catatan lama (>1 jam) dibuang. Selain itu catatan dibuang oleh watch() begitu pesanannya selesai / dihapus.
      // JANGAN dibuang hanya karena sessionId meja berganti: sesi tamu hanya 15 menit, jadi reload halaman
      // setelah itu membuka sesi baru dan sebelumnya membuat pembayaran yang sedang berjalan hilang.
      if (rec && rec.ts && Date.now() - rec.ts > 60 * 60 * 1000) { rec = null; write(); }
      if (rec) watch();
      renderBar();
    }
    (window.appReady || Promise.resolve()).then(init);
  
    return { begin, open, onClose, active, hasRec: () => !!rec, recId: () => (rec ? rec.id : ""), leave: () => { viewing = false; renderBar(); } };
  })();