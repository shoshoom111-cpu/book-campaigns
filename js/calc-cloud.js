// يربط الحاسبة بقاعدة البيانات: نفس حساب المديرة، والبيانات في المستند calc/main
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.17.1/firebase-app.js";
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from "https://www.gstatic.com/firebasejs/12.17.1/firebase-app-check.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/12.17.1/firebase-auth.js";
import { getFirestore, doc, getDoc, getDocs, addDoc, deleteDoc, setDoc, updateDoc, runTransaction, deleteField, onSnapshot, query, orderBy, limit, serverTimestamp, writeBatch, collection } from "https://www.gstatic.com/firebasejs/12.17.1/firebase-firestore.js";

const cfg = window.FIREBASE_CONFIG || {};
const $ = id => document.getElementById(id);
const status = t => { $("cloudMsg").textContent = t; };

if (cfg.projectId && !/ضعي/.test(cfg.projectId + cfg.apiKey)) {
  const app = initializeApp(cfg);
  // حماية App Check: طلبات قاعدة البيانات تحمل إثبات إنها من الموقع الحقيقي
  if (window.APPCHECK_KEY) { try { initializeAppCheck(app, { provider: new ReCaptchaEnterpriseProvider(window.APPCHECK_KEY), isTokenAutoRefreshEnabled: true }); } catch (e) { } }
  const auth = getAuth(app);
  const db = getFirestore(app);
  const ref = doc(db, "calc", "main");
  let timer = null, saving = false, dirty = false, ready = false, stale = false;
  // كل حفظ يحمل رقم نسخة (rev). لو صفحة ثانية أو جهاز ثاني حفظ بعدنا، هذي الصفحة ما تكتب فوقه وتطلب تحديث.
  let rev = 0;
  const staleBar = () => { stale = true; ready = false; status("فيه نسخة أحدث انحفظت من صفحة أو جهاز ثاني. حدّثي الصفحة (F5) قبل ما تكملين عشان ما يضيع شي."); try { alert("فيه نسخة أحدث من الحاسبة انحفظت من صفحة أو جهاز ثاني. حدّثي الصفحة قبل ما تكملين."); } catch (e) {} };

  // موقع الوكالة: نفس القاعدة (siteContent/home و request). كل حفظ يضيف نسخة في siteHistory مثل محرر الصفحة، فيقدر يترجع منه.
  const site = {
    async load() {
      const [h, r] = await Promise.all([getDoc(doc(db, "siteContent", "home")), getDoc(doc(db, "siteContent", "request"))]);
      if (!h.exists() || !r.exists() || !h.data().json || !r.data().json) throw new Error("محتوى موقع الوكالة ما انحفظ بعد. افتحي محرر الصفحة واحفظيها مرة");
      return { home: JSON.parse(h.data().json), request: JSON.parse(r.data().json), _h: h.data().json, _r: r.data().json };
    },
    async publish(s, note) {
      const b = writeBatch(db), by = ((auth.currentUser && auth.currentUser.email) || "").slice(0, 120);
      let n = 0;
      [["home", s.home, s._h], ["request", s.request, s._r]].forEach(([id, obj, old]) => {
        const json = JSON.stringify(obj); if (json === old) return; n++;
        b.set(doc(db, "siteContent", id), { json, updatedAt: serverTimestamp() });
        b.set(doc(collection(db, "siteHistory")), { kind: id, json, at: serverTimestamp(), note: String(note || "").slice(0, 300), by });
      });
      if (n) await b.commit();
      return n;
    }
  };

  let stopReqs = null, stopMain = null, stopHome = null;
  // نسخة التتبّع (track/رقم الطلب) تمشي مع مرحلة الطلب: نفس اللي في لوحة الوكالة
  const trkBusy = new Set();
  const stageOf = d => d.stage || (d.state === "rejected" ? "rejected" : d.state === "approved" ? "prep" : d.agencyOk ? "pricing" : "new");
  const syncTrack = list => {
    if (stale) return;
    const todo = (list || []).filter(d => d && d.id && !trkBusy.has(d.id) && d.trk !== stageOf(d)).slice(0, 40);
    if (!todo.length) return;
    const b = writeBatch(db);
    todo.forEach(d => {
      trkBusy.add(d.id);
      const st = stageOf(d), sv = [...(d.picks || []), ...(d.services || []).map(x => x && x.s)].filter(Boolean).map(x => String(x).slice(0, 120)).slice(0, 30);
      const tr = { stage: st, services: sv, updatedAt: serverTimestamp() }; if (d.pkg) tr.pkg = String(d.pkg).slice(0, 200); if (d.createdAt && d.createdAt.toDate) tr.at = d.createdAt;
      b.set(doc(db, "track", String(d.id).slice(0, 6).toUpperCase()), tr, { merge: true });
      b.update(doc(db, "requests", d.id), { trk: st });
    });
    b.commit().catch(() => {}).finally(() => todo.forEach(d => trkBusy.delete(d.id)));
  };
  // لو المستخدمة طلعت ورجعت دخلت، المراقبات القديمة توقف عشان ما تشتغل مرتين
  const stopWatch = () => { [stopReqs, stopMain, stopHome].forEach(f => { if (f) f(); }); stopReqs = stopMain = stopHome = null; };
  const gate = msg => {
    window.calcCloud = null; window.calcSite = null; window.calcReq = null; window.calcAgr = null; ready = false;
    stopWatch();
    if (msg) $("gateMsg").textContent = msg;
    $("gate").hidden = false;
  };

  async function push() {
    if (!ready) return;
    if (saving) { dirty = true; return; }
    saving = true; dirty = false; status("جارٍ الحفظ…");
    try {
      const json = JSON.stringify(window.calcState());
      await runTransaction(db, async tx => {
        const cur = await tx.get(ref), r = cur.exists() ? (cur.data().rev || 0) : 0;
        if (r !== rev) { const e = new Error("stale"); e.code = "stale"; throw e; }
        tx.set(ref, { json, rev: rev + 1, at: serverTimestamp() });
      });
      rev++;
      saving = false;
      if (dirty) push(); else status("محفوظ");
    } catch (e) {
      saving = false;
      if (e && e.code === "stale") { dirty = false; staleBar(); return; }
      dirty = true;
      status("تعذّر الحفظ، ستُعاد المحاولة…");
      clearTimeout(timer); timer = setTimeout(push, 5000);
    }
  }

  window.addEventListener("beforeunload", e => {
    if (ready && (saving || dirty || timer)) { e.preventDefault(); e.returnValue = ""; }
  });

  onAuthStateChanged(auth, async user => {
    if (!user) return gate("سجّلي الدخول من لوحة التحكم أولًا، ثم ارجعي هنا.");
    status("جارٍ التحميل…");
    try {
      const snap = await getDoc(ref);
      if (snap.exists() && snap.data().json) window.calcLoad(JSON.parse(snap.data().json));
      rev = snap.exists() ? (snap.data().rev || 0) : 0;
      // لو انحفظت نسخة أحدث من مكان ثاني وهذي الصفحة مفتوحة، ننبه بدل ما نكتب فوقها
      stopWatch();
      stopMain = onSnapshot(ref, s => { if (!s.metadata.hasPendingWrites && s.exists() && (s.data().rev || 0) > rev && !saving) staleBar(); }, () => {});
      $("gate").hidden = true;
      ready = true;
      window.calcSite = site;
      window.calcCloud = () => { if (stale) return; dirty = true; clearTimeout(timer); timer = setTimeout(() => { timer = null; push(); }, 800); };
      if (snap.exists()) status("محفوظ"); else push(); // أول مرة: ترفع ما في هذا المتصفح
      // نص الاتفاقية (يتعدّل من لوحة تحكم الوكالة)
      getDoc(doc(db, "calc", "agreement")).then(s => { window.AGR_TPL = s.exists() ? (s.data().client || "") : ""; }).catch(() => {});
      // الحملات الجاهزة: أي تعديل أو حذف أو إضافة في موقع الوكالة ينسحب هنا
      if (window.calcPullSite) site.load().then(s => { if (window.calcPullSite(s)) return site.publish(s, "ربط الحملات الجاهزة بحاسبة الحملات"); }).catch(() => {});
      // والحاسبة مفتوحة: أي تعديل أو حذف للحملات الجاهزة في موقع الوكالة ينسحب هنا على طول
      let lastHome = null;
      stopHome = onSnapshot(doc(db, "siteContent", "home"), s => {
        const j = s.exists() ? s.data().json : null; if (!j) return;
        if (lastHome === null) { lastHome = j; return; }
        if (j === lastHome || stale) return; lastHome = j;
        if (window.calcPullSite) site.load().then(x => { if (window.calcPullSite(x)) return site.publish(x, "ربط الحملات الجاهزة بحاسبة الحملات"); }).catch(() => {});
      }, () => {});
      // طلبات الخدمة: المقبولة تجي هنا للتسعير، والسعر ورد العميل ينحفظون في الطلب نفسه
      window.calcStale = () => stale;
      // الاتفاقيات المحفوظة (agreements): قائمة، حفظ، موافقة العميل، حذف
      window.calcAgr = {
        list: async () => { const s = await getDocs(query(collection(db, "agreements"), orderBy("at", "desc"), limit(300))); return s.docs.map(d => ({ id: d.id, ...d.data({ serverTimestamps: "estimate" }) })); },
        add: v => addDoc(collection(db, "agreements"), { ...v, approved: false, at: serverTimestamp() }),
        approve: (id, on) => updateDoc(doc(db, "agreements", id), on ? { approved: true, approvedAt: serverTimestamp() } : { approved: false, approvedAt: deleteField() }),
        del: id => deleteDoc(doc(db, "agreements", id))
      };
      if (window.calcAgrReady) window.calcAgrReady();
      window.calcReq = {
        get: async id => { const s = await getDoc(doc(db, "requests", id)); return s.exists() ? { id, ...s.data() } : null; },
        set: (id, data) => updateDoc(doc(db, "requests", id), data),
        ts: serverTimestamp, del: deleteField
      };
      if (stopReqs) stopReqs();
      stopReqs = onSnapshot(query(collection(db, "requests"), orderBy("createdAt", "desc"), limit(1000)),
        s => { const list = s.docs.map(d => ({ id: d.id, ...d.data({ serverTimestamps: "estimate" }) })); if (window.calcReqList) window.calcReqList(list); syncTrack(list); }, () => {});
      const rid = new URLSearchParams(location.search).get("req");
      if (rid && window.calcOpenReq) window.calcReq.get(rid).then(d => d ? window.calcOpenReq(d) : alert("ما لقيت الطلب. يمكن انحذف.")).catch(() => {});
    } catch (e) {
      gate(e && e.code === "permission-denied" ? "هذا الحساب ليس حساب المديرة." : "تعذّر الاتصال بقاعدة البيانات. حدّثي الصفحة.");
    }
  });
}
