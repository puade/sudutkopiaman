/* Uji aturan Firestore (validasi harga + kunci QR).
   Jalankan dari folder SUDUTKOPI:
     cd tests && npm init -y && npm i @firebase/rules-unit-testing firebase
     cd .. && npx firebase-tools emulators:exec --only firestore "node --test tests/"
*/
const { test, before, after, beforeEach } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { initializeTestEnvironment, assertSucceeds, assertFails } = require("@firebase/rules-unit-testing");
const { doc, setDoc, updateDoc, writeBatch, serverTimestamp, Timestamp } = require("firebase/firestore");

let env;
const SID = "sABCDEF1234567890";

before(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-sudutkopi",
    firestore: { rules: fs.readFileSync(path.join(__dirname, "..", "firestore.rules"), "utf8") }
  });
});
after(async () => { await env.cleanup(); });

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "settings/outlet"), { acceptOrders: true, payMode: "akhir", tzOffset: 420 });
    await setDoc(doc(db, "settings/prices"), { m: { kopi: { p: 22000, n: "Kopi Susu" }, teh: { p: 18000, n: "Teh Tarik" } } });
    await setDoc(doc(db, "tables/meja-01"), { name: "Meja 01", area: "Indoor", order: 1, sessionId: "" });
    await setDoc(doc(db, "tables/meja-02"), { name: "Meja 02", area: "Indoor", order: 2, sessionId: SID, sessionOpenedAt: Timestamp.now() });
    await setDoc(doc(db, "tableKeys/meja-01"), { key: "kunci-benar" });
  });
});

const guest = () => env.unauthenticatedContext().firestore();

async function openSession(db, key) {
  const b = writeBatch(db);
  b.set(doc(db, "sessionTickets/meja-01"), { sid: SID, key, at: serverTimestamp() });
  b.update(doc(db, "tables/meja-01"), { sessionId: SID, sessionOpenedAt: serverTimestamp(), movedFrom: null, movedTo: null });
  return b.commit();
}

/* ---------- Kunci QR ---------- */
test("buka sesi dengan kunci benar: berhasil", async () => { await assertSucceeds(openSession(guest(), "kunci-benar")); });
test("buka sesi dengan kunci salah: ditolak", async () => { await assertFails(openSession(guest(), "kunci-salah")); });
test("buka sesi tanpa tiket: ditolak", async () => {
  await assertFails(updateDoc(doc(guest(), "tables/meja-01"), { sessionId: SID, sessionOpenedAt: serverTimestamp(), movedFrom: null, movedTo: null }));
});
test("tiket lama tidak bisa dipakai ulang", async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "sessionTickets/meja-01"), { sid: SID, key: "kunci-benar", at: Timestamp.fromMillis(Date.now() - 60000) });
  });
  await assertFails(updateDoc(doc(guest(), "tables/meja-01"), { sessionId: SID, sessionOpenedAt: serverTimestamp(), movedFrom: null, movedTo: null }));
});
test("kunci meja tidak bisa dibaca pelanggan", async () => {
  const { getDoc } = require("firebase/firestore");
  await assertFails(getDoc(doc(guest(), "tableKeys/meja-01")));
});

/* ---------- Validasi harga ---------- */
const order = (items, extra = {}) => {
  const total = items.reduce((a, i) => a + i.price * i.qty, 0);
  const count = items.reduce((a, i) => a + i.qty, 0);
  return { code: "ORD-123456", mejaId: "meja-02", mejaName: "Meja 02", area: "Indoor", items, count, total, note: "", status: "baru", sessionId: SID, fee: {}, createdAt: serverTimestamp(), ...extra };
};
const kopi = (qty = 1, over = {}) => ({ id: "kopi", name: "Kopi Susu", price: 22000, qty, ...over });
const teh = (qty = 1) => ({ id: "teh", name: "Teh Tarik", price: 18000, qty });
const put = (db, data) => setDoc(doc(db, "orders/o" + Math.random().toString(36).slice(2)), data);

test("pesanan sah: berhasil", async () => { await assertSucceeds(put(guest(), order([kopi(2), teh(1)]))); });
test("harga item dipalsukan: ditolak", async () => { await assertFails(put(guest(), order([kopi(1, { price: 1 })]))); });
test("total dipalsukan: ditolak", async () => { await assertFails(put(guest(), order([kopi(2)], { total: 100 }))); });
test("nama item diganti: ditolak", async () => { await assertFails(put(guest(), order([kopi(1, { name: "Kopi Gratis" })]))); });
test("id menu tidak dikenal: ditolak", async () => { await assertFails(put(guest(), order([kopi(1, { id: "tidak-ada" })]))); });
test("qty 0 atau negatif: ditolak", async () => {
  await assertFails(put(guest(), order([kopi(0)])));
  await assertFails(put(guest(), order([kopi(1), { ...teh(1), qty: -1 }])));
});
test("qty pecahan atau >99: ditolak", async () => {
  await assertFails(put(guest(), order([kopi(1.5)])));
  await assertFails(put(guest(), order([kopi(100)])));
});
test("tanpa item: ditolak", async () => { await assertFails(put(guest(), order([], { total: 0, count: 0 }))); });
test("13 baris item: ditolak", async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const m = {}; for (let i = 0; i < 13; i++) m["m" + i] = { p: 1000, n: "Menu " + i };
    await setDoc(doc(ctx.firestore(), "settings/prices"), { m });
  });
  const items = Array.from({ length: 13 }, (_, i) => ({ id: "m" + i, name: "Menu " + i, price: 1000, qty: 1 }));
  await assertFails(put(guest(), order(items)));
});
test("12 baris item: berhasil", async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const m = {}; for (let i = 0; i < 12; i++) m["m" + i] = { p: 1000, n: "Menu " + i };
    await setDoc(doc(ctx.firestore(), "settings/prices"), { m });
  });
  const items = Array.from({ length: 12 }, (_, i) => ({ id: "m" + i, name: "Menu " + i, price: 1000, qty: 3 }));
  await assertSucceeds(put(guest(), order(items)));
});
test("tanpa settings/prices: pesanan ditolak", async () => {
  await env.withSecurityRulesDisabled(async (ctx) => { await require("firebase/firestore").deleteDoc(doc(ctx.firestore(), "settings/prices")); });
  await assertFails(put(guest(), order([kopi(1)])));
});

/* ---------- Ganti metode pembayaran ---------- */
async function seedOrder(over = {}) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "orders/o1"), { code: "ORD-1", mejaId: "meja-02", status: "menunggu_bayar", payMethod: "transfer", proofs: [], total: 22000, createdAt: Timestamp.now(), sessionId: SID, ...over });
  });
}
test("ganti transfer ke tunai: berhasil", async () => {
  await seedOrder();
  await assertSucceeds(updateDoc(doc(guest(), "orders/o1"), { payMethod: "cash" }));
});
test("ganti tunai ke transfer: berhasil", async () => {
  await seedOrder({ payMethod: "cash" });
  await assertSucceeds(updateDoc(doc(guest(), "orders/o1"), { payMethod: "transfer" }));
});
test("ganti metode sambil mengubah total: ditolak", async () => {
  await seedOrder();
  await assertFails(updateDoc(doc(guest(), "orders/o1"), { payMethod: "cash", total: 1 }));
});
test("ganti metode saat bukti sedang diverifikasi: ditolak", async () => {
  await seedOrder({ status: "verifikasi" });
  await assertFails(updateDoc(doc(guest(), "orders/o1"), { payMethod: "cash" }));
});
test("ganti metode setelah lewat 15 menit: ditolak", async () => {
  await seedOrder({ createdAt: Timestamp.fromMillis(Date.now() - 16 * 60000) });
  await assertFails(updateDoc(doc(guest(), "orders/o1"), { payMethod: "cash" }));
});
test("ganti ke tunai saat tunai dimatikan: ditolak", async () => {
  await seedOrder();
  await env.withSecurityRulesDisabled(async (ctx) => { await setDoc(doc(ctx.firestore(), "settings/outlet"), { acceptOrders: true, payMode: "awal", payCash: false }); });
  await assertFails(updateDoc(doc(guest(), "orders/o1"), { payMethod: "cash" }));
});

/* ---------- Nama pemesan ---------- */
test("nama pemesan 30 karakter: berhasil", async () => {
  await assertSucceeds(put(guest(), order([kopi(1)], { custName: "A".repeat(30) })));
});
test("nama pemesan 31 karakter: ditolak", async () => {
  await assertFails(put(guest(), order([kopi(1)], { custName: "A".repeat(31) })));
});
test("nama bukan teks: ditolak", async () => {
  await assertFails(put(guest(), order([kopi(1)], { custName: 123 })));
});
test("wajib nama aktif, nama kosong: ditolak", async () => {
  await env.withSecurityRulesDisabled(async (ctx) => { await setDoc(doc(ctx.firestore(), "settings/outlet"), { acceptOrders: true, payMode: "akhir", requireName: true }); });
  await assertFails(put(guest(), order([kopi(1)])));
  await assertSucceeds(put(guest(), order([kopi(1)], { custName: "Rocks" })));
});
