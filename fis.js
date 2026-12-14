// Fiş, dekont ve fatura okuma: fotoğraf ya da PDF'i Gemini'ye (Firebase AI Logic) gönderir, JSON yanıtı döndürür.
// Yapay zekâ modülü yalnızca fiş okunurken yüklenir; bir sorun olsa da uygulamanın geri kalanı etkilenmez.
import { APPCHECK_ANAHTARI } from "./firebase-config.js";
const SDK = "https://www.gstatic.com/firebasejs/12.12.0/";
// Sırayla denenir: biri kullanılamıyorsa bir sonrakine geçilir.
const MODELLER = ["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-2.5-flash"];

let aiModulu = null;
let appCheckHazir = false;
// App Check: isteklerin gerçekten bu uygulamadan geldiğini reCAPTCHA ile doğrular (AI Logic için zorunlu).
async function appCheckBaslat(app) {
  if (appCheckHazir) return;
  if (!APPCHECK_ANAHTARI) throw new Error("APPCHECK_YOK");
  const ac = await import(SDK + "firebase-app-check.js");
  ac.initializeAppCheck(app, { provider: new ac.ReCaptchaEnterpriseProvider(APPCHECK_ANAHTARI), isTokenAutoRefreshEnabled: true });
  appCheckHazir = true;
}
async function yapayZeka(app) {
  if (!aiModulu) {
    await appCheckBaslat(app);
    const m = await import(SDK + "firebase-ai.js");
    aiModulu = { m, ai: m.getAI(app, { backend: new m.GoogleAIBackend(), useLimitedUseAppCheckTokens: true }) };
  }
  return aiModulu;
}

// Fotoğrafı küçültüp JPEG'e çevirir (daha hızlı gönderim, daha az kota).
function resmiKucult(dosya, enBuyuk = 1800) {
  return new Promise((coz, reddet) => {
    const url = URL.createObjectURL(dosya);
    const img = new Image();
    img.onload = () => {
      const oran = Math.min(1, enBuyuk / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * oran); c.height = Math.round(img.height * oran);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      coz(c.toDataURL("image/jpeg", 0.85).split(",")[1]);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reddet(new Error("Resim açılamadı.")); };
    img.src = url;
  });
}

function base64(dosya) {
  return new Promise((coz, reddet) => {
    const r = new FileReader();
    r.onload = () => coz(String(r.result).split(",")[1]);
    r.onerror = () => reddet(new Error("Dosya okunamadı."));
    r.readAsDataURL(dosya);
  });
}

export async function dosyaHazirla(dosya) {
  if (dosya.type === "application/pdf") {
    if (dosya.size > 15 * 1024 * 1024) throw new Error("PDF çok büyük (en fazla 15 MB).");
    return { data: await base64(dosya), mimeType: "application/pdf" };
  }
  if (dosya.type.startsWith("image/")) return { data: await resmiKucult(dosya), mimeType: "image/jpeg" };
  throw new Error("Yalnızca fotoğraf ya da PDF seçebilirsiniz.");
}

function jsonCikar(metin) {
  const t = String(metin || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new Error("Yanıt anlaşılamadı.");
}

function anlasilirHata(e) {
  const m = String(e?.message || e);
  if (/replay|limited.?use/i.test(m)) return "Güvenlik ayarı (tekrar oynatma koruması) isteği reddetti. Firebase App Check'te AI Logic için replay protection'ı kapatın.";
  if (/app.?check|recaptcha/i.test(m)) return "Güvenlik doğrulaması (App Check / reCAPTCHA) başarısız oldu. Anahtarın Firebase'e kaydedildiğinden emin olun; birkaç dakika sonra tekrar deneyin.";
  if (/not been used|disabled|API_NOT_ENABLED|api-not-enabled|PERMISSION_DENIED|403/i.test(m)) return "Fiş okuma henüz açılmamış. Firebase'de AI Logic bölümünü etkinleştirin.";
  if (/quota|429|RESOURCE_EXHAUSTED/i.test(m)) return "Ücretsiz kullanım sınırı doldu. Biraz sonra tekrar deneyin.";
  if (/network|fetch|Failed to fetch|offline/i.test(m)) return "İnternet bağlantısı yok gibi görünüyor. Bağlantı gelince tekrar deneyin.";
  return "Belge okunamadı: " + m;
}

// Belgeyi okur ve modelin döndürdüğü JSON nesnesini verir.
export async function belgeOku(app, dosya, talimat) {
  let parca;
  try { parca = await dosyaHazirla(dosya); } catch (e) { throw new Error(e.message); }
  let ai;
  try { ai = await yapayZeka(app); }
  catch (e) {
    if (e.message === "APPCHECK_YOK") throw new Error("Fiş okuma için güvenlik anahtarı (reCAPTCHA) henüz eklenmedi.");
    throw new Error("Fiş okuma modülü yüklenemedi. İnternet bağlantınızı kontrol edin.");
  }
  let sonHata = null;
  for (const model of MODELLER) {
    try {
      const m = ai.m.getGenerativeModel(ai.ai, { model, generationConfig: { responseMimeType: "application/json", temperature: 0.1 } });
      const sonuc = await m.generateContent([talimat, { inlineData: parca }]);
      return jsonCikar(sonuc.response.text());
    } catch (e) {
      sonHata = e;
      // Model bulunamadı / desteklenmiyor ise sıradakini dene; diğer hatalarda dur.
      if (!/not found|404|not supported|unsupported|is not available|invalid model|model/i.test(String(e?.message || e))) break;
    }
  }
  throw new Error(anlasilirHata(sonHata));
}

// Dosya seçtirir (kamera ya da dosya). Kullanıcı dokunuşu içinde çağrılmalı.
export function dosyaSec() {
  return new Promise((coz) => {
    const inp = document.createElement("input");
    inp.type = "file";
    inp.accept = "image/*,application/pdf";
    inp.style.display = "none";
    inp.onchange = () => { coz(inp.files?.[0] || null); inp.remove(); };
    document.body.appendChild(inp);
    inp.click();
  });
}

export function bekletici(yazi) {
  const d = document.createElement("div");
  d.className = "perde";
  d.style.alignItems = "center";
  d.innerHTML = `<div class="pencere" style="border-radius:18px;max-width:320px;text-align:center"><div class="donen"></div><div style="margin-top:12px">${yazi}</div></div>`;
  document.body.appendChild(d);
  return () => d.remove();
}
