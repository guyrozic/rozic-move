// Web equivalent of Hovalot's src/services/orders.ts — customer-facing subset only
// (no driver/admin actions). Writes the exact same OrderRecord field shape so
// orders created from the web show up correctly in the mobile app's admin/driver
// screens with zero changes on that side.
import {
  collection, deleteDoc, doc, getDoc, getDocs, onSnapshot,
  query, serverTimestamp, setDoc, updateDoc, where, writeBatch, deleteField } from 'https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js';
import { db, auth } from './firebase.js';
import { heardFromFieldsForOrder } from './heard-from.js';
// מדרג הביטולים **אינו** מועתק לכאן ביד — הוא נגזר מהקובץ המקומפל מ-
// `~/Hovalot/src/data/pricing.ts`, שעליו `check-web-pricing-sync.ts` אוכף
// זהות. ראו `getCancellationPolicy` למטה.
import { CANCELLATION_POLICY, getCancellationFee } from './data/pricing.js';

/**
 * מסירה `undefined` לעומק, לפני כתיבה ל-Firestore.
 *
 * ⚠️ עותק מקומי, לא ייבוא מ-`guest-checkout.js` — הקובץ הזה נטען **על
 * ידי** `guest-checkout.js` (`saveDraftOrder`/`getActiveDraftOrder`/
 * `clearDraftOrder`, ראו 62.3), וייבוא בכיוון ההפוך היה מעגלי. הכלל
 * זהה בשני המקומות: `JSON.stringify`/`setDoc` משמיטים מפתח עם ערך
 * `undefined` בלי שגיאה, ובדפדפן `setDoc` **דוחה את הכתיבה כולה** על
 * שדה כזה (בניגוד ל-RNFB, לפחות יש כאן `reject`, לא כתיבה חלקית שקטה) —
 * ראו stripUndefined ב-guest-checkout.js לנימוק המלא.
 */
function stripUndefinedDeep(value) {
  if (Array.isArray(value)) return value.map(stripUndefinedDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = stripUndefinedDeep(v);
    }
    return out;
  }
  return value;
}

/**
 * ⚠️ 17.9 — **חמש מתוך תשע התוויות כאן לא היו אותן תוויות שהלקוח רואה
 * באפליקציה,** ושלוש מהן אף סתרו טקסט אחר באותו מסך עצמו.
 *
 * באפליקציה זהו **מקור אמת אחד** — `STATUS_INFO` מוגדר פעמיים, ב-
 * `OrderDetailsScreen.tsx` וב-`tabs/OrdersScreen.tsx`, ושתי ההגדרות
 * זהות מילה במילה (שם גם `Record<OrderStatus>` מלא, כדי שסטטוס עשירי
 * יפיל את tsc במקום להיות מוצג כקוד באנגלית).
 *
 * | סטטוס | האתר הציג | האפליקציה מציגה |
 * |---|---|---|
 * | `pending`     | ממתין למוביל     | מחפשים מוביל |
 * | `en_route`    | המוביל בדרך      | המוביל בדרך אליך |
 * | `in_progress` | הובלה בעיצומה    | המוביל מבצע את ההובלה |
 * | `completed`   | הושלם            | ההובלה הושלמה |
 * | `cancelled`   | בוטל             | בוטלה |
 *
 * ⚠️ **וזה לא היה רק ניסוח.** ב-`order-status.html` התג יושב ישירות מעל
 * `ORDER_PROGRESS_STEPS` (שכן הועתק נכון), כך שאותו רגע בהובלה נקרא
 * בשתי שורות סמוכות בשני נוסחים — "ממתין למוביל" מעל "מחפשים מוביל",
 * "המוביל בדרך" מעל "המוביל בדרך אליך". זו בדיוק הבעיה שהאיחוד
 * ב-`OrderProgressBar.tsx` נועד למנוע, רק שהיא נכנסה כאן מהצד השני.
 *
 * `draft` נשאר 'טיוטה' ולא `null` כמו באפליקציה: שם לטיוטה יש מסך משלה,
 * וכאן `subscribeToUserOrders` מסנן אותן ממילא — התווית היא רשת ביטחון
 * ולא מצב שמוצג בפועל.
 */
export const STATUS_LABELS = {
  draft: 'טיוטה',
  pending_pricing: 'ממתין לתמחור',
  pending_payment: 'ממתין לתשלום',
  pending: 'מחפשים מוביל',
  assigned: 'מוביל שובץ',
  en_route: 'המוביל בדרך אליך',
  // 3.12: `unloading` (המוביל הגיע ובודק פריטים, מ-21.9 באפליקציה) לא היה מוכר באתר — התג הציג "unloading" באנגלית.
  unloading: 'המוביל אצלך, בודק את הפריטים',
  in_progress: 'המוביל מבצע את ההובלה',
  completed: 'ההובלה הושלמה',
  cancelled: 'בוטלה',
};

/**
 * מראה את `OPEN_CUSTOMER_STATUSES`/`ACTIVE_CUSTOMER_STATUSES` ב-
 * Hovalot's src/services/orders.ts — נוספו 16.9 לטובת הטאבים ב-account.html.
 *
 * `OPEN` (כולל שלבים לפני תשלום) הוא טאב "פעילות"; `ACTIVE` (הצר יותר,
 * אחרי תשלום) הוא מה שמגדיר "יש הזמנה פעילה" בשביל נעילת מתג ההתראות
 * ב-settings.html — אותה הבחנה בדיוק כמו ProfileScreen/OrdersScreen באפליקציה.
 */
export const OPEN_CUSTOMER_STATUSES = ['pending_pricing', 'pending_payment', 'pending', 'assigned', 'en_route', 'unloading', 'in_progress'];
export const ACTIVE_CUSTOMER_STATUSES = ['pending', 'assigned', 'en_route', 'unloading', 'in_progress'];
export const HISTORY_STATUSES = ['completed', 'cancelled'];

/**
 * הסכום שהלקוח רואה — פורט מ-customerTotalOf() ב-orders.ts.
 *
 * תוספת התמחור הידני נכנסת ל-`price` **בדיוק פעם אחת**, ברגע היציאה מ-
 * 'pending_pricing'. לפני כן `price` הוא הסכום הקטלוגי בלבד ו-
 * `manualPricingTotal` הוא תוספת שעוד לא נכנסה אליו, אחרי כן היא כבר בפנים
 * והשדה נשאר כפירוט. חיבור עיוור של השניים מציג את התוספת פעמיים.
 */
export function customerTotalOf(order) {
  const price = order.price ?? 0;
  const folded = order.status !== 'draft' && order.status !== 'pending_pricing';
  return folded ? price : price + (order.manualPricingTotal ?? 0);
}

/**
 * מראה את computeInitialOrderStatus() ב-orders.ts. הזמנה שיש בה פריט לתמחור
 * ידני שעוד לא תומחר **לא יכולה ללכת ל-Grow** — אין סכום נכון לחייב עדיין,
 * ו-price מכיל רק את הסכום הקטלוגי בלי אותו פריט. בלי זה הלקוח משלם סכום
 * שלא כולל את הפריט שהוסיף.
 *
 * אין כאן פיצול card/cash כמו באפליקציה — האתר מציע כרטיס בלבד.
 */
function computeInitialOrderStatus(manualPricingItems) {
  if (manualPricingItems?.some(i => i.price === undefined)) return 'pending_pricing';
  return 'pending_payment';
}

/**
 * Creates a submitted order (not a draft) — mirrors createOrder() in orders.ts field-for-field.
 *
 * ⚠️ 63.5 — הכרעת גיא: מוביל שרואה הזמנה פתוחה בלוח רואה רק עיר/רחוב/
 * תאריך/שעה, לא מספר בית ולא נ"צ מדויקים. אלה נחשפים לו רק אחרי
 * שיבוץ. **שלב זה additive בלבד**: המסמך הראשי ממשיך לשאת גם את
 * `fromAddress`/`toAddress`/lat/lng כרגיל (ההסרה שלב נפרד) — ובנוסף,
 * `fromCity`/`fromStreet`/`toCity`/`toStreet` נכתבים כאן, ו**אותם ארבעת
 * השדות הרגישים** (`fromAddress`/`toAddress`/lat/lng) נכתבים גם לתת-מסמך
 * `orders/{id}/private/contact`, שעליו ייסגרו החוקים בהמשך.
 *
 * `fromCity`/`fromStreet`/`toCity`/`toStreet` מגיעים מ-
 * `getAddressCityStreet` ב-`address-autocomplete.js` (מפורק מ-
 * `address_components` של Google, לא רגקס על המחרוזת) — `null` כשלא
 * נבחרה הצעה מאומתת מהרשימה החיה (הקלדה חופשית / צ'יפ מועדף-אחרון /
 * `address_components` חסר). עדיף `null` על ניחוש: כרטיס בלוח בלי עיר
 * לא שימושי, אבל עיר שגויה מטעה.
 *
 * ⚠️ **כתיבה אטומית.** `writeBatch` יחיד למסמך ההזמנה ולתת-המסמך —
 * הזמנה בלי `private/contact` פירושה מוביל משובץ שאין לו כתובת לנסוע
 * אליה, ולכן אסור ששתי הכתיבות ייפרדו לשתי בקשות נפרדות.
 */
/**
 * 8.12 (פאנל הדמה, P23) — ההערה למוביל ("קוד לבניין", "הכלב בחצר") עוברת
 * מהמסמך הראשי, שהלוח חושף לכל מוביל מאומת לפני שיבוץ, אל `private/contact`.
 * תאום ל-`orderContactOf` באפליקציה. המפתח נכתב רק כשיש טקסט (תקרה 1000 בחוק).
 */
function privateNotesField(notes) {
  const n = typeof notes === 'string' ? notes.trim().slice(0, 1000) : '';
  return n ? { notes: n } : {};
}

export async function createOrder(input) {
  const ref = doc(collection(db, 'orders'));
  // "איך שמעת עלינו?" — הקוד וה-src בלבד (heard-from.js). לא זורק.
  const heardFields = await heardFromFieldsForOrder();
  const contactRef = doc(db, 'orders', ref.id, 'private', 'contact');
  const batch = writeBatch(db);
  batch.set(ref, {
    customerId: input.customerId,
    driverId: null,
    serviceType: input.serviceType,
    title: input.title,
    /**
     * ⚠️ 21.9 — הכתובת המלאה והקואורדינטות **אינן נכתבות כאן יותר**.
     * הן ב-`orders/{id}/private/contact` בלבד (הכרעת גיא 63.5).
     *
     * ⚠️ ההערה שישבה כאן הזהירה שבלי הקואורדינטות
     * `flagSuspiciousOrderPrice` "יוצאת מיד ולא בודקת כלום" — וזה היה
     * נכון. הפונקציה **עודכנה באותו יום** לקרוא אותן מתת-המסמך (היא
     * רצה ב-Admin SDK, החוקים אינם חלים עליה), וכך גם
     * `reportCustomerNoShow` ו-`notifyAdminsOnNewOrder`. בלי שלושת
     * השינויים האלה ההסרה כאן הייתה שוברת אותם.
     */
    // עיר/רחוב בלבד — מה שהלוח הפתוח מציג לפני שיבוץ. ראו הערת הפונקציה.
    fromCity: input.fromCity ?? null,
    fromStreet: input.fromStreet ?? null,
    toCity: input.toCity ?? null,
    toStreet: input.toStreet ?? null,
    scheduledDate: input.scheduledDate ?? null,
    timeSlot: input.timeSlot ?? null,
    // 8.12 (P23) — `notes` לא נכתב כאן יותר; ראו `privateNotesField`.
    itemsSummary: input.itemsSummary ?? null,
    price: input.price,
    /**
     * 134.2 (31.10) — הקלטים שמהם השרת מחשב מחדש את המחיר ב-`createGrowCheckout`
     * (יחד עם הקואורדינטות ב-`private/contact` ושדות ההזמנה). צורתו זהה ל-
     * `buildPricingInputs` באפליקציה — ראו order-pricing-inputs.js. הזמנה בלי
     * השדה עדיין עוברת בשרת, אבל רק עד שהדגל `REQUIRE_PRICING_INPUTS` יודלק.
     */
    pricingInputs: input.pricingInputs ? stripUndefinedDeep(input.pricingInputs) : null,
    commissionAmount: input.commissionAmount ?? 0,
    // Card is the only payment method the site offers (matches the app) — orders
    // wait in 'pending_payment' until Grow's webhook (growNotify) confirms payment.
    // אלא אם יש פריט שממתין לתמחור ידני — ראו computeInitialOrderStatus.
    status: computeInitialOrderStatus(input.manualPricingItems),
    createdAt: serverTimestamp(),
    hasInsurance: input.hasInsurance ?? false,
    insuranceAmount: input.insuranceAmount ?? 0,
    paymentMethod: 'card',
    paymentStatus: 'pending',
    packingService: input.packingService ?? false,
    packingServicePrice: input.packingServicePrice ?? 0,
    craneNeeded: input.craneNeeded ?? false,
    craneFloor: input.craneFloor ?? null,
    craneCost: input.craneCost ?? 0,
    craneItems: input.craneItems ?? [],
    manualPricingItems: input.manualPricingItems ?? [],
    manualPricingTotal: input.manualPricingTotal ?? 0,
    // ראיית ההסכמה לתקנון (11.9) — ארבעת השדות זהים בשמם ובמשמעותם לאלה
    // ש-createOrder באפליקציה כותב (Hovalot/src/services/orders.ts), ולכן
    // מסכי האדמין קוראים הזמנה מהאתר ומהאפליקציה באותו אופן בדיוק.
    // ההסכמה עצמה נלקחת בצ'ק-בוקס החוסם שבטופס — ראו orderTermsConsent
    // ב-legal.js; הקריאה כאן לא ממציאה הסכמה, היא רק כותבת את מה שהועבר.
    termsAccepted: input.termsAccepted ?? false,
    termsAcceptedAt: input.termsAcceptedAt ?? null,
    termsVersion: input.termsVersion ?? null,
    termsAcceptedVia: input.termsAcceptedVia ?? null,
    orderSource: 'web',
    ...heardFields,
    /**
     * ⚠️ (task 3, 21.9) — מצב האשף המלא ברגע התשלום, **לא** שדה כספי.
     * קיים כדי ש-`order-status.html` יוכל להציע "ערוך את ההזמנה" על
     * הזמנה ב-`pending_payment`: `itemsSummary` הוא מחרוזת לקריאת אדם
     * ("מיטת יחיד x2") ואי אפשר לשחזר ממנה עגלה בלי ניחוש תוויות שמייצר
     * מחיר שגוי. זה בדיוק אותו `state` שנשמר לטיוטה (ראו `saveDraftOrder`
     * ו-`loadResumeDraft` ב-guest-checkout.js) — לא צורה חדשה.
     *
     * ⚠️ `firestore.rules`'s `serverOnlyMoneyFields()` הוא רשימת-איסור
     * (`hasAny`) ולא רשימת-היתר, ולכן שדה חדש שאינו בה עובר בלי שינוי
     * חוקים — נבדק ואומת (ראו `orderShapeValid`/`allow create`). מטרתו
     * היא שחזור הטופס בלבד — לא לקרוא ממנו מחיר בשום נתיב.
     */
    // ⚠️ 25.11 — בלי הכתובת והקואורדינטות. המסמך הזה נקרא על ידי כל מי שרואה את
    // הלוח, והחוק `addressNotWritten` בודק רק מפתחות עליונים, כך שהעותק שבתוך
    // ה-payload עקף אותו. העריכה משחזרת אותן מ-private/contact.
    editablePayload: input.editablePayload ? withoutAddress(stripUndefinedDeep(input.editablePayload)) : null,
  });
  // אותם ארבעת השדות הרגישים בדיוק, בתת-מסמך שרק צד השרת/מוביל-משובץ
  // יכול לקרוא אחרי שהחוקים ייסגרו. ראו הערת הפונקציה למעלה.
  /**
   * ⚠️ `customerId` נשמר **גם** בתת-המסמך, וזו אינה כפילות מיותרת.
   * ההזמנה ותת-המסמך נכתבים ב-`writeBatch` אחד, וכל הכתיבות ב-batch
   * נבדקות מול מצב הבסיס **שלפני** ה-batch — כלומר `get()` על ההזמנה
   * מתוך החוק של תת-המסמך מחזיר מסמך שאינו קיים עדיין, וכל ה-batch
   * נדחה. לכן `allow create` בודק בעלות על המסמך עצמו.
   * נמדד על האמולטור: החלפת התנאי לבדיקה מול ההורה מפילה בדיוק את
   * הבדיקה "הזמנה + private/contact נכתבים ב-batch אחד".
   */
  batch.set(contactRef, {
    customerId: input.customerId,
    fromAddress: input.fromAddress ?? null,
    toAddress: input.toAddress ?? null,
    fromLat: input.fromLat ?? null,
    fromLng: input.fromLng ?? null,
    toLat: input.toLat ?? null,
    toLng: input.toLng ?? null,
    ...privateNotesField(input.notes),
  });
  await batch.commit();
  return ref.id;
}

/**
 * 25.11 (8.6) — השרת סירב לבטל כי דמי הביטול גבוהים ממה שהלקוח אישר. תאום ל-
 * `CancelFeeChangedError` ב-`src/services/cancellation.ts`.
 */
export class CancelFeeChangedError extends Error {
  constructor(fee) {
    super(`דמי הביטול השתנו ל-₪${formatPrice(fee)}, וההזמנה לא בוטלה. לחיצה נוספת על הכפתור תבטל אותה בסכום הזה.`);
    this.fee = fee;
  }
}

/** השדות שמותר להם לשבת רק ב-`orders/{id}/private/contact` (63.5). */
export const PRIVATE_ADDRESS_KEYS = ['fromAddress', 'toAddress', 'fromLat', 'fromLng', 'toLat', 'toLng'];

/** עותק של מצב האשף בלי הכתובת המלאה והקואורדינטות. */
export function withoutAddress(payload) {
  const out = { ...payload };
  for (const k of PRIVATE_ADDRESS_KEYS) delete out[k];
  return out;
}

/** מצב האשף לעריכה, עם הכתובת מהמקום הפרטי. הזמנה ישנה שעוד נושאת אותה עובדת כרגיל. */
export function editableStateOf(orderWithContact) {
  const state = { ...orderWithContact.editablePayload };
  for (const k of PRIVATE_ADDRESS_KEYS) {
    if (state[k] === undefined || state[k] === null || state[k] === '') {
      state[k] = orderWithContact[k] ?? (k.endsWith('Address') ? '' : null);
    }
  }
  return state;
}

function sortByNewest(orders) {
  return [...orders].sort((a, b) => (b.createdAt?.toMillis() ?? 0) - (a.createdAt?.toMillis() ?? 0));
}

export function subscribeToUserOrders(uid, callback) {
  const q = query(collection(db, 'orders'), where('customerId', '==', uid));
  return onSnapshot(q, (snapshot) => {
    const orders = snapshot.docs.map(d => ({ id: d.id, ...d.data() })).filter(o => o.status !== 'draft');
    callback(sortByNewest(orders));
  });
}

/** קריאה חד-פעמית, לא מנוי חי — לדפים כמו order-rate.html שבהם מנוי חי
 *  היה מסכן למחוק בחירות באמצע מילוי טופס אם המסמך יתעדכן משום סיבה אחרת. */
/**
 * הכתובת המלאה והקואורדינטות של הזמנה — מ-`orders/{id}/private/contact`.
 *
 * ⚠️ 21.9 (63.5) — הן ירדו מהמסמך הראשי, כי כל מוביל קורא אותו לפני
 * שיבוץ. תת-המסמך נקרא ע"י הלקוח, המוביל המשובץ והאדמין בלבד.
 *
 * ⚠️ **הנפילה חזרה למסמך הראשי אינה שריד — היא נדרשת.** הזמנות
 * שנוצרו לפני 21.9 עדיין נושאות את השדות שם, ובלי הנפילה מסך המעקב
 * ועמוד הבית היו מציגים הזמנה בלי כתובת ובלי מפה.
 *
 * מחזירה `{}` בכשל קריאה — הקורא נופל למסמך הראשי, ואם גם שם אין,
 * מציג בלי כתובת. **לא זורקת**: אין טעם להפיל מסך שלם בגלל שורת כתובת.
 */
export async function getOrderContact(orderId) {
  try {
    const snap = await getDoc(doc(db, 'orders', orderId, 'private', 'contact'));
    return snap.exists() ? snap.data() : {};
  } catch {
    return {};
  }
}

/**
 * ממזגת הזמנה עם תת-המסמך הפרטי שלה, כך שהקורא מקבל אובייקט אחד
 * בדיוק בצורה שהייתה לפני 21.9. זו הדרך המומלצת לכל מסך לקוח.
 */
export async function getOrderWithContact(orderId) {
  const order = await getOrder(orderId);
  if (!order) return order;
  const c = await getOrderContact(orderId);
  return {
    ...order,
    fromAddress: c.fromAddress ?? order.fromAddress ?? null,
    toAddress: c.toAddress ?? order.toAddress ?? null,
    fromLat: c.fromLat ?? order.fromLat ?? null,
    fromLng: c.fromLng ?? order.fromLng ?? null,
    toLat: c.toLat ?? order.toLat ?? null,
    toLng: c.toLng ?? order.toLng ?? null,
    // 8.12 (P23) — הזמנה ישנה נושאת את ההערה על המסמך הראשי.
    notes: c.notes ?? order.notes ?? null,
  };
}

export async function getOrder(orderId) {
  const snap = await getDoc(doc(db, 'orders', orderId));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

export function subscribeToOrder(orderId, callback, onError) {
  return onSnapshot(doc(db, 'orders', orderId), (snap) => {
    callback(snap.exists() ? { id: snap.id, ...snap.data() } : null);
  }, onError);
}

/**
 * חמשת שלבי ההזמנה, בניסוח הלקוח — מראה ORDER_PROGRESS_STEPS
 * ב-src/components/OrderProgressBar.tsx (מקור אמת יחיד באפליקציה, כדי
 * שהמסך הבא בעל ניסוח 5-שלבים אחר לעולם לא ייווצר). האתר הוא צד הלקוח
 * בלבד, ולכן רק `label` הועתק — לא `driverLabel`.
 */
export const ORDER_PROGRESS_STEPS = [
  { status: 'pending', label: 'מחפשים מוביל' },
  { status: 'assigned', label: 'מוביל שובץ' },
  { status: 'en_route', label: 'המוביל בדרך אליך' },
  { status: 'unloading', label: 'המוביל בודק את הפריטים' },
  { status: 'in_progress', label: 'המוביל מבצע את ההובלה' },
  { status: 'completed', label: 'ההובלה הושלמה' },
];

/**
 * פירוק `itemsSummary` לרשימה מובנית — פורט מ-`parseItemsSummary()`
 * ב-`OrderDetailsScreen.tsx` (שם הוא מיוצא ונבדק), כולל המלכודת שתוקנה שם.
 *
 * ⚠️ 17.9 — **האתר הציג את המחרוזת הזו כשורת טקסט אחת.** באפליקציה זו
 * מקטע משלו ("פריטים שהוזמנו") עם שורה לכל פריט וקיבוץ לפי חדר; באתר
 * הזמנת דירה בת חמישה חדרים נדחסה לשורה אחת ארוכה בתוך טבלת הפרטים, ולא
 * הייתה שום דרך לוודא בה שהפריטים שהוזמנו הם אלה שנבחרו.
 *
 * `isRoomGrouped` חייב לבוא מ-`serviceType` ולא להיגזר מהמחרוזת: הזמנה
 * עם חדר **אחד** אין בה `" | "` בכלל, ושם החדר שלה היה נבלע לתוך התווית
 * של הפריט הראשון.
 *
 * ⚠️ אין פיצול על `","`. תווית פריט יכולה להכיל פסיק משלה ("נברשת גדולה
 * (מפוארת, קוטר 50-100 ס״מ) x1") — פיצול כזה שבר פריט אחד לשני מקטעים
 * שאף אחד מהם לא התאים, וכל הסיכום נפל בשקט לטקסט גולמי. סורקים ישירות
 * את סמני `... xN`.
 *
 * @returns מערך קבוצות, או `null` כשהטקסט אינו בתבנית שאנחנו מייצרים —
 *          ואז הקורא מציג את המחרוזת כמות שהיא במקום להסתיר מידע.
 */
export function parseItemsSummary(itemsSummary, isRoomGrouped) {
  const parseItemList = (str) => {
    const items = [];
    const re = /(.+?)\s+x(\d+)(?:,\s*|$)/g;
    let consumed = 0;
    let m;
    while ((m = re.exec(str)) !== null) {
      items.push({ label: m[1], qty: parseInt(m[2], 10) });
      consumed = m.index + m[0].length;
    }
    return items.length > 0 && consumed === str.length ? items : null;
  };

  if (isRoomGrouped) {
    const groups = [];
    for (const segment of itemsSummary.split(' | ')) {
      const idx = segment.indexOf(': ');
      if (idx === -1) return null;
      const items = parseItemList(segment.slice(idx + 2));
      if (!items) return null;
      groups.push({ room: segment.slice(0, idx), items });
    }
    return groups;
  }

  const items = parseItemList(itemsSummary);
  return items ? [{ room: null, items }] : null;
}

/**
 * הלקוח מאשר את דיווח הסיום של המוביל — הפעולה היחידה שבאמת משלימה
 * את ההזמנה. מראה customerConfirmCompletion() ב-orders.ts.
 *
 * ⚠️ לא בדיקה מקומית: firestore.rules (`completingIsCustomerConfirmOnly`)
 * מתירות את המעבר ל-'completed' רק כשההזמנה כבר 'in_progress' וכבר
 * `driverConfirmedCompletion == true` — אכיפה בשרת, לא כאן.
 */
export async function customerConfirmCompletion(orderId) {
  await updateDoc(doc(db, 'orders', orderId), { status: 'completed' });
}

/**
 * הלקוח מדרג את המוביל אחרי השלמה — מראה submitRating(orderId,'customer',…)
 * ב-orders.ts.
 *
 * ⚠️ **14.11 — זה כבר לא `updateDoc`.** ארבעת שדות הדירוג עברו ל-
 * `serverDecidedOrderFields()` ב-`firestore.rules`, וכתיבה ישירה מהלקוח
 * נדחית. ההסבר המלא ב-`functions/src/submitOrderRating.ts` במאגר
 * האפליקציה.
 *
 * ⚠️ **אין כאן `raterRole`, ולא בטעות:** השרת גוזר את התפקיד מה-uid מול
 * `customerId`/`driverId`. האתר הוא צד הלקוח בלבד ממילא, אבל גם אילו
 * שלח תפקיד — הוא לא היה נקרא.
 *
 * ⚠️ הפונקציה היא `onRequest` ולא `onCall`, כי באתר אין את ה-SDK של
 * functions (אפס מופעי `httpsCallable` בכל `app/`). אותו דפוס בדיוק
 * כמו `rescheduleOrder` ב-`payments.js`.
 */
const RATING_URL = 'https://us-central1-hovalot-6cf65.cloudfunctions.net/submitOrderRating';
/**
 * ⚠️ חייב להיות זהה ל-`RATING_TEXT_MAX` ב-`src/constants/ratingLimits.ts`
 * שבאפליקציה. `check-app-web-const-sync` משווה בין השניים — זה בדיוק סוג
 * הקבוע שהועתק ביד ונסחף בעבר. הקיצוץ כאן הוא רשת בלבד; האכיפה בשרת.
 */
const RATING_TEXT_MAX = 1000;

export async function submitCustomerRating(orderId, score, feedback = {}) {
  if (!auth.currentUser) throw new Error('NOT_LOGGED_IN');
  const token = await auth.currentUser.getIdToken();

  const fb = {};
  if (feedback.tags?.length) fb.ratingTags = feedback.tags;
  if (feedback.text?.trim()) fb.ratingText = feedback.text.trim().slice(0, RATING_TEXT_MAX);
  if (typeof feedback.appScore === 'number') fb.appScore = feedback.appScore;
  if (feedback.appText?.trim()) fb.appText = feedback.appText.trim().slice(0, RATING_TEXT_MAX);

  const res = await fetch(RATING_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ orderId, score, ...(Object.keys(fb).length > 0 ? { feedback: fb } : {}) }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new Error(data?.error ?? 'לא הצלחנו לשמור את הדירוג');
  }
}

/**
 * מיקום המוביל בזמן אמת, כפי שהאפליקציה מפרסמת אותו — מראה
 * subscribeToDriverLocation() ב-src/services/location.ts. **אותו שדה
 * ממש** על מסמך ההזמנה (`orders/{id}.driverLocation`), לא תת-אוסף:
 * המוביל כותב אליו ישירות מהאפליקציה, ולכן אין צורך בכתיבה מהאתר.
 */
export function subscribeToDriverLocation(orderId, callback) {
  return onSnapshot(doc(db, 'orders', orderId), (snap) => {
    callback(snap.exists() ? (snap.data().driverLocation ?? null) : null);
  }, () => callback(null));
}

/** עד גיל זה המיקום נחשב חי. מראה LOCATION_LIVE_MS ב-location.ts. */
export const LOCATION_LIVE_MS = 75_000;
/** מעבר לזה כבר לא מדובר בהפרעה רגעית אלא במעקב שמושהה. מראה LOCATION_LOST_MS. */
export const LOCATION_LOST_MS = 5 * 60_000;

/** מראה getLocationFreshness() ב-location.ts. `null` = אין מיקום בכלל. */
export function locationFreshness(loc, now = Date.now()) {
  if (!loc) return null;
  const ts = loc.updatedAt;
  if (!ts || typeof ts.toMillis !== 'function') return 'stale';
  const age = Math.max(0, now - ts.toMillis());
  if (age < LOCATION_LIVE_MS) return 'live';
  if (age < LOCATION_LOST_MS) return 'stale';
  return 'lost';
}

/** "לפני 4 דקות" / "לפני רגע" — מראה formatLocationAge() ב-location.ts. */
export function formatLocationAge(loc, now = Date.now()) {
  const ts = loc?.updatedAt;
  if (!ts || typeof ts.toMillis !== 'function') return 'לא ידוע מתי';
  const ageMs = Math.max(0, now - ts.toMillis());
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return 'לפני פחות מדקה';
  if (minutes === 1) return 'לפני דקה';
  if (minutes < 60) return `לפני ${minutes} דקות`;
  const hours = Math.floor(minutes / 60);
  return hours === 1 ? 'לפני שעה' : `לפני ${hours} שעות`;
}

/**
 * פורמט סכום — פורט מילה במילה מ-`formatPrice()` ב-`src/utils/money.ts`.
 *
 * ⚠️ הפונקציה קיימת באתר כבר פעמיים, מקומית בתוך `apartment.html`
 * וב-`small-move.html`, ושתיהן העתק של אותו ביטוי. כאן היא מיוצאת כדי
 * שמסך ההזמנה יציג דמי ביטול באותו פורמט **בדיוק** שבו האפליקציה מציגה
 * אותם — סכום כסף שמוצג בשני פורמטים באותו מוצר נראה כמו שני סכומים.
 */
export function formatPrice(amount) {
  const n = amount ?? 0;
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n);
  const sign = rounded < 0 ? '-' : '';
  return sign + Math.abs(rounded).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * שיעור החיוב בביטול אחרי שהמוביל כבר יצא לדרך — מראה
 * `EN_ROUTE_CANCELLATION_RATE` ב-`src/services/cancellation.ts`.
 *
 * ⚠️ **הערך הזה כתוב גם בתקנון (§8), גם בפרומפט של סוכן התמיכה, וגם
 * בשני מסכי הסיכום באפליקציה.** בניגוד למדרג הזמן, שיושב ב-
 * `data/pricing.js` המקומפל ומסונכרן אוטומטית, הקבוע הזה חי ב-
 * `cancellation.ts` — קובץ שאינו מקומפל לאתר — ולכן זהו **עותק שני
 * שנכתב ביד ואיש אינו אוכף עליו התאמה**. `check-app-web-const-sync.mjs`
 * אינו מכיר אותו היום. שינוי שלו באפליקציה חייב להיעשות גם כאן.
 */
const EN_ROUTE_CANCELLATION_RATE = 0.75;

/**
 * כמה שעות נותרו עד מועד ההובלה — פורט אחד לאחד מ-`hoursUntilPickup()`
 * ב-`cancellation.ts`, כולל הנפילה ל-`null` כשאין מספיק מידע.
 *
 * `scheduledDate` נשמר כטקסט "D/M/YYYY" ו-`timeSlot` כטווח "08:00-11:00".
 * מחשבים מול *תחילת* חלון הזמן. ערך שלילי = המועד כבר עבר.
 *
 * ⚠️ **21.9 — מחושב בשעון ישראל, לא בשעון המכשיר.**
 *
 * עד כאן השתמשנו ב-`new Date(y, m-1, d, h)`, שמפרש את השעה באזור הזמן
 * של **הדפדפן**. ההערה הקודמת כאן הגנה על זה בטענה ש"הפורט נאמן למקור"
 * ושזו "תצוגה בלבד" — אבל התצוגה היא מה שהלקוח מחליט לפיו.
 *
 * נמדד על הזמנה ל-22/09 09:00, באותו רגע בדיוק:
 * ישראל 22.4 שעות · סידני 15.4 · ניו-יורק 29.4. זה **חוצה את גבול
 * 24 השעות**, כלומר מדרג ביטול אחר לגמרי. `customerCancelOrder`
 * מתעד את התוצאה: לקוח בסידני על הזמנה של ₪3,000 רואה **₪0**
 * ("ביטול חינם") ומחויב **₪1,500**.
 *
 * ⚠️ **החיוב עצמו לא השתנה ואינו יכול להשתנות מכאן** — הוא נקבע
 * בשרת, ותמיד היה נכון. מה שהשתנה הוא שהמספר שמוצג הפסיק לשקר.
 *
 * הלוגיקה מועתקת מ-`functions/src/israelTime.ts` (`timeZoneOffsetMs`
 * + `israelLocalToEpoch`), כולל שתי האיטרציות שמכסות מעבר שעון קיץ.
 * ⚠️ שני עותקים של חשבון שעון-קיץ הם מפעל באגים — ההערה שם אומרת זאת
 * במפורש — ולכן `check-israel-time-sync` אוכף שהם מסכימים.
 */

/** ההיסט של אזור זמן ברגע נתון, כולל שעון קיץ. מראה `timeZoneOffsetMs`. */
function timeZoneOffsetMs(utcMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (type) => Number(parts.find(p => p.type === type)?.value ?? 0);
  // hour מוחזר כ-24 בחצות בחלק מהמימושים — %24 מנרמל.
  const asIfUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return asIfUtc - utcMs;
}

/**
 * 3.12 — האם חלון הזמן של ההזמנה נגמר (שעון ישראל). מראה `isOrderSlotOver` ב-Hovalot/src/services/orders.ts
 * ואת `slot-over` ב-acceptOrderSecure: תום החלון, ובלי חלון סוף היום. תאריך חסר או שלא נקרא → false.
 */
export function isOrderSlotOver(order, now = Date.now()) {
  if (!order?.scheduledDate) return false;
  const parts = String(order.scheduledDate).split('/').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return false;
  const [day, month, year] = parts;
  const endHour = Number(order.timeSlot?.split('-')[1]?.split(':')[0]);
  return now >= israelLocalToEpoch(year, month, day, Number.isNaN(endHour) ? 24 : endHour);
}

/** שעה מקומית ישראלית ל-epoch. מראה `israelLocalToEpoch`. */
export function israelLocalToEpoch(year, month, day, hour) {
  let guess = Date.UTC(year, month - 1, day, hour);
  for (let i = 0; i < 2; i++) guess = Date.UTC(year, month - 1, day, hour) - timeZoneOffsetMs(guess, 'Asia/Jerusalem');
  return guess;
}

function hoursUntilPickup(order) {
  if (!order.scheduledDate) return null;
  const parts = String(order.scheduledDate).split('/').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
  const [day, month, year] = parts;

  // תחילת חלון הזמן; בלי timeSlot נופלים לתחילת היום.
  const startHour = Number(order.timeSlot?.split('-')[0]?.split(':')[0]);
  const pickupMs = israelLocalToEpoch(year, month, day, Number.isNaN(startHour) ? 0 : startHour);
  if (Number.isNaN(pickupMs)) return null;

  return (pickupMs - Date.now()) / (1000 * 60 * 60);
}

/**
 * מדיניות הביטול כפי שהיא מוצגת ללקוח **לפני** האישור — פורט אחד לאחד
 * מ-`getCancellationPolicy()` ב-`src/services/cancellation.ts`.
 *
 * ## ⚠️ למה זה פורט עכשיו, אחרי שבמפורש הוחלט לא לפורט
 * ההערה שליד כפתור הביטול ב-`order-status.html` אמרה שחישוב צד-לקוח
 * כאן "יהיה חישוב שני שיכול להיפרד מהשרת", ולכן האזהרה נוסחה כמשפט
 * גנרי אחד. **הנימוק נכון, והמסקנה שנגזרה ממנו הייתה שגויה** — כי
 * המשפט הגנרי גובה מחיר בשני הכיוונים:
 *
 * 1. **שלושה מצבים שבהם הביטול חינם** (טרם שולם · טרם שובץ מוביל ·
 *    המוביל לא סימן שיצא והמועד עבר) הוצגו ללקוח כ"ייתכן חיוב דמי
 *    ביטול". התקנון §8 מבטיח לו שאינו מחויב, והאתר הרתיע אותו מלממש
 *    את מה שמובטח לו.
 * 2. **מי שייגבו ממנו 75%** לחץ "אישור" בלי לראות מספר.
 *
 * ## מה מגן מפני הפיצול שההערה חששה ממנו
 * - **הפורט מלא ומדויק**, ולא "רק המקרים הקלים". ערך שונה כאן ושם גרוע
 *   מהמצב הקודם, ולכן אין כאן גרסה מקורבת.
 * - **מדרג הזמן נגזר מ-`data/pricing.js`**, שמקומפל מ-`src/data/pricing.ts`
 *   ונבדק ע"י `check-web-pricing-sync.ts` — לא הועתק לכאן ביד.
 * - **החישוב אינו קובע דבר.** `customerCancelOrder` היא שגובה, וכל מה
 *   שנעשה כאן הוא להציג ולשלוח את המספר הלאה כ-`shownFee`.
 *
 * @param {object} order מסמך ההזמנה
 * @param {'customer'|'driver'} cancellerRole האתר הוא צד הלקוח בלבד;
 *   ענף המוביל פורט כדי שהפונקציה תישאר זהה למקור וניתנת להשוואה מולו.
 * @returns {{allowed:boolean, fee:number, feePercent:number, warningMessage:string, confirmLabel:string}}
 */
export function getCancellationPolicy(order, cancellerRole = 'customer') {
  if (cancellerRole === 'driver') {
    return {
      allowed: true,
      fee: 0,
      feePercent: 0,
      warningMessage: 'אם תבטל אחרי שלקחת את ההזמנה, יירד מהפיקדון קנס של ₪150.\nכל ביטול נספר: ביטול ראשון ושני = השעיית חשבון לחודש (אפשר לערער מול הצוות). ביטול שלישי = השעיה לצמיתות.',
      confirmLabel: 'כן, בטל את ההזמנה',
    };
  }

  // ── מדיניות ביטול של הלקוח ──
  if (order.status === 'pending_pricing' || order.status === 'pending_payment') {
    return {
      allowed: true,
      fee: 0,
      feePercent: 0,
      warningMessage: 'ההזמנה עדיין לא שולמה — ביטול ללא עלות.',
      confirmLabel: 'כן, בטל את ההזמנה',
    };
  }

  // `pending` = טרם שובץ מוביל. אין מוביל, אין חלון זמן שאבד, ואין את מי
  // לפצות — המדרג כאן היה גובה 75% על כך ש**אנחנו** לא מצאנו מוביל.
  if (order.status === 'pending') {
    return {
      allowed: true,
      fee: 0,
      feePercent: 0,
      warningMessage: 'כל עוד לא שובץ מוביל, אפשר לבטל בכל זמן ובחינם.',
      confirmLabel: 'כן, בטל את ההזמנה',
    };
  }

  if (order.status === 'assigned') {
    const hoursUntil = hoursUntilPickup(order);
    // בלי תאריך/שעה אין מדרג להחיל — נופלים לביטול ללא עלות במקום לנחש
    // לרעת הלקוח.
    if (hoursUntil === null) {
      return {
        allowed: true,
        fee: 0,
        feePercent: 0,
        warningMessage: 'ביטול ההזמנה — ללא עלות.',
        confirmLabel: 'כן, בטל את ההזמנה',
      };
    }

    // המועד עבר והמוביל מעולם לא סימן שיצא. `assigned` (ולא `en_route`)
    // הוא בדיוק העובדה הזו במסד: המוביל לא התחיל. מדרג "אי-הופעה" כאן
    // היה מחייב לקוחה שהמוביל הבריז לה ב-75%.
    if (hoursUntil < 0) {
      return {
        allowed: true,
        fee: 0,
        feePercent: 0,
        warningMessage: 'המוביל לא סימן שיצא לדרך והמועד כבר עבר — ביטול ללא עלות.',
        confirmLabel: 'כן, בטל את ההזמנה',
      };
    }

    const fee = getCancellationFee(order.price, hoursUntil);
    const tier = CANCELLATION_POLICY.find(
      t => hoursUntil >= t.hoursBeforeMin && hoursUntil < t.hoursBeforeMax
    );
    const feePercent = Math.round((tier?.feePct ?? 0.5) * 100);

    if (fee <= 0) {
      return {
        allowed: true,
        fee: 0,
        feePercent: 0,
        warningMessage: `${tier?.description ?? 'ביטול ללא עלות'}.`,
        confirmLabel: 'כן, בטל את ההזמנה',
      };
    }
    return {
      allowed: true,
      fee,
      feePercent,
      warningMessage: `${tier?.description ?? ''}.\nדמי ביטול: ₪${formatPrice(fee)} (${feePercent}% מהמחיר).`,
      // 12.11 (ליאור), תאום לאפליקציה: "ושלם" רמז לחיוב נוסף, אבל הלקוח כבר
      // שילם ודמי הביטול רק מנוכים מההחזר.
      confirmLabel: `כן, בטל (דמי ביטול ₪${formatPrice(fee)})`,
    };
  }

  if (order.status === 'en_route') {
    const fee = Math.round((order.price ?? 0) * EN_ROUTE_CANCELLATION_RATE);
    return {
      allowed: true,
      fee,
      feePercent: Math.round(EN_ROUTE_CANCELLATION_RATE * 100),
      // ⚠️ האחוז **נגזר** ולא כתוב כמחרוזת — אחרת שינוי עתידי של הקבוע
      // היה משנה את החיוב ומותיר את האזהרה ללקוח משקרת.
      warningMessage: `המוביל כבר בדרך אליך.\nביטול בשלב הזה מחויב ב-${Math.round(EN_ROUTE_CANCELLATION_RATE * 100)}% מסכום ההזמנה (₪${formatPrice(fee)} מתוך ₪${formatPrice(order.price ?? 0)}).`,
      confirmLabel: 'כן, בטל את ההזמנה',
    };
  }

  return { allowed: false, fee: 0, feePercent: 0, warningMessage: '', confirmLabel: '' };
}

const CUSTOMER_CANCEL_URL = 'https://us-central1-hovalot-6cf65.cloudfunctions.net/customerCancelOrder';
const SUBMIT_CANCELLATION_REASON_URL = 'https://us-central1-hovalot-6cf65.cloudfunctions.net/submitCancellationReason';

/**
 * ביטול הזמנה ע"י הלקוח — **דרך אותה Cloud Function שהאפליקציה קוראת לה.**
 *
 * ## ⚠️ 16.9 — מה היה כאן, ולמה זה עלה כסף
 * עד היום זה היה `updateDoc` ישיר שכתב `status:'cancelled'` ותו לא.
 * שלושה שדות שהאפליקציה כותבת חסרו:
 *
 * | חסר | התוצאה בפועל |
 * |---|---|
 * | `refundDue` / `refundStatus` | `ordersWithRefundDue` מסנן `refundDue > 0`, ולכן **הזמנה שבוטלה מהאתר לא הופיעה ב-AdminRefundsScreen לעולם.** הכסף נשאר אצלנו ואיש לא ידע שיש חוב ולא כמה |
 * | `cancelledAt` | הדוח החשבונאי נפל ל-`createdAt`, והביטול נספר בחודש היצירה |
 * | דמי ביטול | האתר העביר `0` תמיד; האפליקציה גובה לפי המדרג |
 *
 * ⚠️ **ולא היה תיאורטי:** `order-status.html` מתיר ביטול ב-`pending`
 * וב-`assigned` — **שניהם אחרי תשלום**. והחוקים לא תפסו את זה, כי
 * `refundDueIsDerived()` מאמת את `refundDue` רק אם הוא **נכתב**.
 *
 * ## למה קריאה לשרת ולא חישוב כאן
 * ⚠️ **חישוב בצד-לקוח הוא בדיוק מה שיצר את הפער.** `customerCancelOrder`
 * מחשבת את המדרג **בשעון ישראל** — לקוח שמכשירו מוגדר לאזור זמן אחר
 * קיבל היסט מלא, ונמדד ₪0 מוצג מול ₪1,500 שנגבים. היא גם כותבת את
 * `refundDue` ומנקה את שדות המוביל. האתר קורא לה, לא משכפל אותה.
 *
 * החסם היה CORS — הפונקציה נפרסה בלי `{ cors: true }`, ולכן הדפדפן
 * חסם את הקריאה לפני שיצאה. ⚠️ **נפתר ואומת מול הפונקציה החיה (16.9):**
 * preflight מ-`Origin: https://rozicmove.com` מחזיר 204 עם
 * `access-control-allow-origin`.
 *
 * ## ⚠️ `shownFee` — רשת הביטחון, שהייתה מנותקת
 * השרת משווה בין מה שהוצג ללקוח לבין מה שנגבה ממנו בפועל, ורושם ללוג
 * כל פער. זהו **הסימן היחיד** ששני החישובים נפרדו (שעון קיץ, מכשיר
 * בחו"ל, מדרג שהשתנה בצד אחד).
 *
 * עד היום האתר שלח `0` **תמיד**, ובצדק: הוא לא הציג מדרג, ו-`0` אמר
 * "לא הוצג דבר". אלא שמנגנון ההשוואה אינו יודע להבחין בין "לא הוצג
 * דבר" לבין "הוצג ₪0" — ולכן הוא היה **מושבת בפועל על כל ביטול
 * מהאתר**, כולל אלה שנגבו בהם ₪1,500.
 *
 * עכשיו `order-status.html` מציג את המדרג (`getCancellationPolicy`
 * למעלה) ומעביר לכאן את **אותו** מספר שהלקוח ראה על המסך, בדיוק כמו
 * `handleCancel` באפליקציה שמעביר `policy.fee`. הפרמטר חובה ואין לו
 * ברירת מחדל: קורא שישכח אותו יקבל `undefined` ויתגלה מיד, במקום
 * להחזיר בשקט את אותה השתקה.
 *
 * @param {string} orderId
 * @param {number} shownFee דמי הביטול **שהוצגו ללקוח** לפני האישור.
 * @returns {Promise<{fee:number, refundDue:number}>} מה נגבה בפועל ומה חייבים להחזיר.
 */
export async function cancelOrder(orderId, shownFee) {
  if (!auth.currentUser) throw new Error('NOT_LOGGED_IN');
  const token = await auth.currentUser.getIdToken();
  const res = await fetch(CUSTOMER_CANCEL_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ orderId, shownFee }),
  });
  const data = await res.json().catch(() => null);
  if (res.status === 409 && data?.code === 'fee_changed' && typeof data.fee === 'number') throw new CancelFeeChangedError(data.fee);
  if (!res.ok) throw new Error(data?.error ?? 'לא הצלחנו לבטל את ההזמנה');
  return { fee: data?.fee ?? 0, refundDue: data?.refundDue ?? 0 };
}

/**
 * שולח את סיבת הביטול שהלקוח בחר, **אחרי** ש-`cancelOrder` לעיל כבר
 * הצליח — דרך אותה Cloud Function שהאפליקציה קוראת לה
 * (`src/services/cancellationReason.ts`, Hovalot). מדפוס זהה בדיוק
 * ל-`cancelOrder`: קריאה מאומתת ל-Admin SDK, לא כתיבה ישירה מהקליינט.
 *
 * ⚠️ 25.9 (70.2א) — עד עכשיו `order-status.html` כתב את שלושת השדות
 * (`customerCancellationReason`/`...Note`/`...At`) ישירות ל-Firestore
 * דרך `updateDoc`, בלי גבול אורך שרתי ובלי אימות שהקוד הוא אחד מהרשימה
 * הסגורה. `submitCancellationReason` (Cloud Function) סוגרת את זה:
 * מאמתת `reasonCode`, חותכת את ההערה ל-300 תווים בשרת, ומסתמכת על
 * first-write-wins (סיבה שכבר נכתבה לא נדרסת).
 *
 * best-effort במכוון, זהה להתנהגות הקיימת: אם הקריאה נכשלת, הביטול
 * עצמו (שכבר קרה) לא מתבטל — רק הסיבה אובדת. הקורא מתעד אזהרה ולא
 * מציג שגיאה ללקוח על משהו שמבחינתו כבר הצליח.
 *
 * @param {string} orderId
 * @param {string} reasonCode אחד מ-`CANCELLATION_REASON_OPTIONS` ב-order-status.html.
 * @param {string} note הערה חופשית, עד `CANCELLATION_NOTE_MAX` תווים.
 * @returns {Promise<{reasonCode:string, note:string|null, alreadySet:boolean}>}
 */
export async function submitCancellationReason(orderId, reasonCode, note) {
  if (!auth.currentUser) throw new Error('NOT_LOGGED_IN');
  const token = await auth.currentUser.getIdToken();
  const res = await fetch(SUBMIT_CANCELLATION_REASON_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ orderId, reasonCode, note }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? 'לא הצלחנו לשמור את סיבת הביטול');
  return { reasonCode: data?.reasonCode ?? reasonCode, note: data?.note ?? null, alreadySet: data?.alreadySet ?? false };
}

/** Autosaves in-progress wizard state — mirrors saveDraftOrder() in orders.ts. */
export async function saveDraftOrder(customerId, serviceType, step, payload, draftId) {
  if (draftId) {
    await updateDoc(doc(db, 'orders', draftId), {
      draftServiceType: serviceType, draftPayload: payload, draftStep: step,
      draftUpdatedAt: serverTimestamp(), draftReminderSent: false,
    });
    return draftId;
  }
  const ref = doc(collection(db, 'orders'));
  await setDoc(ref, {
    customerId, driverId: null, serviceType, title: '',
    /* ⚠️ 21.9 — `fromAddress`/`toAddress` הוסרו. הם היו תמיד `null`
       בטיוטה ולא הדליפו דבר, אבל `addressNotWritten()` בחוקים בודק
       **קיום מפתח** ולא ערך — ניסוח של ביטוי אחד, אחרי שגרסה שבדקה
       ערכים שרפה את תקציב הביטויים של Firestore ודחתה 48 פעולות
       לגיטימיות. */
    scheduledDate: null, timeSlot: null,
    itemsSummary: null, price: 0, status: 'draft',
    createdAt: serverTimestamp(),
    draftServiceType: serviceType, draftPayload: payload, draftStep: step,
    draftUpdatedAt: serverTimestamp(), draftReminderSent: false,
    orderSource: 'web',
  });
  return ref.id;
}

/* ═══════════ "המוביל לא הגיע" ═══════════════════════════════════════
   תאום ל-`canReportNoShow` + `reportDriverNoShow` באפליקציה
   (`src/services/orders.ts:1776`).

   ⚠️ **המסלול הזה נעדר מהאתר לגמרי עד 20.9.** הערה ב-
   `order-status.html` תיעדה את הסיבה: ב-17.9 `reportNoShow` חסמה
   preflight מ-`rozicmove.com`. אומת מול הייצור עכשיו —
   `OPTIONS` מחזיר 204 עם `access-control-allow-origin: rozicmove.com`
   ו-`Authorization` ברשימת הכותרות. החסם כבר לא קיים.

   ⚠️ **התנאים מועתקים מילה במילה** ולא נוסחו מחדש: `assigned` בלבד,
   לא דווח כבר, ורק אחרי סוף חלון הזמן. בלי חלון — סוף היום, כדי לא
   לפתוח דיווח על הזמנה שאין לה מועד סיום. */
const NO_SHOW_URL = 'https://us-central1-hovalot-6cf65.cloudfunctions.net/reportNoShow';

export function canReportNoShow(order) {
  if (order.status !== 'assigned') return false;
  if (order.noShowReportedAt) return false;
  if (!order.scheduledDate) return false;
  const parts = String(order.scheduledDate).split('/').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return false;
  const [day, month, year] = parts;
  const endHour = Number(order.timeSlot?.split('-')[1]?.split(':')[0]);
  /* ⚠️ 21.9 — בשעון ישראל, מאותה סיבה כמו `hoursUntilPickup`: הכפתור
     "המוביל לא הגיע" נפתח בסוף חלון הזמן, ולקוח שמכשירו אינו על שעון
     ישראל היה רואה אותו נפתח שעות מוקדם מדי או מאוחר מדי. `reportNoShow`
     בשרת בודק את אותו תנאי בשעון ישראל, ולכן לחיצה מוקדמת הייתה נדחית
     עם `too early` — שגיאה שנראית כמו תקלה ואינה כזו. */
  const endMs = israelLocalToEpoch(year, month, day, Number.isNaN(endHour) ? 23 : endHour);
  return Date.now() >= endMs;
}

export async function reportDriverNoShow(orderId) {
  const { auth } = await import('./firebase.js');
  if (!auth.currentUser) throw new Error('NOT_LOGGED_IN');
  const token = await auth.currentUser.getIdToken();
  const res = await fetch(NO_SHOW_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ orderId }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && data.error) || 'NO_SHOW_FAILED');
  return data;
}

export async function getDraftOrderById(orderId) {
  const snap = await getDoc(doc(db, 'orders', orderId));
  if (!snap.exists() || snap.data()?.status !== 'draft') return null;
  return { id: snap.id, ...snap.data() };
}

export async function getActiveDraftOrder(customerId, serviceType) {
  const constraints = [where('customerId', '==', customerId), where('status', '==', 'draft'), where('draftServiceType', '==', serviceType)];
  const snap = await getDocs(query(collection(db, 'orders'), ...constraints));
  if (snap.empty) return null;
  const docs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  docs.sort((a, b) => (b.draftUpdatedAt?.toMillis() ?? 0) - (a.draftUpdatedAt?.toMillis() ?? 0));
  return docs[0];
}

export async function clearDraftOrder(orderId) {
  await deleteDoc(doc(db, 'orders', orderId));
}

/**
 * Turns a draft into a submitted order — mirrors promoteDraftToOrder() in orders.ts.
 *
 * ⚠️ 63.5 — אותה תוספת בדיוק כמו ב-`createOrder` למעלה, ומאותו נימוק:
 * `fromCity`/`fromStreet`/`toCity`/`toStreet` על המסמך הראשי,
 * ו-`fromAddress`/`toAddress`/lat/lng אל `orders/{id}/private/contact`
 * ב-`writeBatch` יחיד. ראו שם לפירוט המלא.
 */
export async function promoteDraftToOrder(orderId, finalFields) {
  const ref = doc(db, 'orders', orderId);
  // "איך שמעת עלינו?" — ראו createOrder.
  const heardFields = await heardFromFieldsForOrder();
  const contactRef = doc(db, 'orders', orderId, 'private', 'contact');
  const batch = writeBatch(db);
  batch.update(ref, {
    title: finalFields.title,
    /**
     * ⚠️ **מחיקה מפורשת ולא השמטה.** קידום טיוטה הוא `update` על מסמך
     * קיים, ולכן שדה שלא נכתב כאן פשוט **נשאר** — וטיוטה שנוצרה לפני
     * 21.9 עלולה לשאת את הכתובת המלאה, שהייתה נחשפת ברגע שההזמנה
     * הופכת ל-`pending`.
     */
    fromAddress: deleteField(),
    toAddress: deleteField(),
    fromLat: deleteField(),
    fromLng: deleteField(),
    toLat: deleteField(),
    toLng: deleteField(),
    fromCity: finalFields.fromCity ?? null,
    fromStreet: finalFields.fromStreet ?? null,
    toCity: finalFields.toCity ?? null,
    toStreet: finalFields.toStreet ?? null,
    scheduledDate: finalFields.scheduledDate ?? null,
    timeSlot: finalFields.timeSlot ?? null,
    // 8.12 (P23) — `notes` לא נכתב כאן יותר; ראו `privateNotesField`.
    itemsSummary: finalFields.itemsSummary ?? null,
    price: finalFields.price,
    // ראו createOrder — אותם קלטי תמחור גם במסלול קידום הטיוטה.
    pricingInputs: finalFields.pricingInputs ? stripUndefinedDeep(finalFields.pricingInputs) : null,
    commissionAmount: finalFields.commissionAmount ?? 0,
    status: computeInitialOrderStatus(finalFields.manualPricingItems),
    hasInsurance: finalFields.hasInsurance ?? false,
    insuranceAmount: finalFields.insuranceAmount ?? 0,
    paymentMethod: 'card',
    paymentStatus: 'pending',
    packingService: finalFields.packingService ?? false,
    packingServicePrice: finalFields.packingServicePrice ?? 0,
    craneNeeded: finalFields.craneNeeded ?? false,
    craneFloor: finalFields.craneFloor ?? null,
    craneCost: finalFields.craneCost ?? 0,
    craneItems: finalFields.craneItems ?? [],
    // היה `[]` קשיח. זה מוחק פריטים שממתינים לתמחור בדיוק ברגע קידום הטיוטה,
    // ובנוסף מפיל את הכתיבה מול firestore.rules: ענף 'pending_pricing' ב-
    // orderShapeValid() דורש `manualPricingItems is list && size() > 0`.
    manualPricingItems: finalFields.manualPricingItems ?? [],
    manualPricingTotal: 0,
    // ראו createOrder למעלה — אותה ראיית הסכמה, גם במסלול קידום הטיוטה.
    termsAccepted: finalFields.termsAccepted ?? false,
    termsAcceptedAt: finalFields.termsAcceptedAt ?? null,
    termsVersion: finalFields.termsVersion ?? null,
    termsAcceptedVia: finalFields.termsAcceptedVia ?? null,
    ...heardFields,
    draftServiceType: null, draftPayload: null, draftStep: null,
    draftUpdatedAt: null, draftReminderSent: null,
  });
  // ⚠️ `customerId` מגיע מהמשתמש המחובר ולא מ-`finalFields` — הוא
  // מושמט שם בכוונה, כי ההזמנה כבר קיימת ובעליה לא משתנים בקידום.
  // ראו ההערה ב-`createOrder` למה תת-המסמך בכל זאת חייב אותו.
  if (!auth.currentUser) throw new Error('NOT_LOGGED_IN');
  batch.set(contactRef, {
    customerId: auth.currentUser.uid,
    fromAddress: finalFields.fromAddress ?? null,
    toAddress: finalFields.toAddress ?? null,
    fromLat: finalFields.fromLat ?? null,
    fromLng: finalFields.fromLng ?? null,
    toLat: finalFields.toLat ?? null,
    toLng: finalFields.toLng ?? null,
    ...privateNotesField(finalFields.notes),
  });
  await batch.commit();
}

/**
 * 17.9 — "המוביל לא הגיע לנקודת האיסוף?" (דיווח שהמוביל שולח), צד הלקוח.
 *
 * מראה `CUSTOMER_NO_SHOW_RESPONSES` ב-Hovalot/src/services/orders.ts —
 * שלוש התשובות שהלקוח יכול לתת כשמוביל מדווח שהוא בכתובת ולא מוצא אותה.
 * **זכות תגובה, לא הכרעה**: התשובה נכנסת לתיק שהצוות בודק לפיו, ואינה
 * מבטלת ואינה מאשרת דבר בעצמה.
 */
export const CUSTOMER_NO_SHOW_RESPONSES = {
  here:          'אני כאן',
  wrong_address: 'אתה בכתובת הלא נכונה',
  on_the_way:    'אני בדרך, מאחר',
};

/**
 * מראה `respondToCustomerNoShow` ב-orders.ts — כתיבת לקוח ישירה (לא Cloud
 * Function): אין כאן שום דבר שהשרת צריך לאמת (זו דעתו של הלקוח) ואין תנועת
 * כסף, ו-firestore.rules כבר מתירות ללקוח לכתוב על ההזמנה שלו כל שדה שאינו
 * שדה כסף.
 */
export async function respondToCustomerNoShow(orderId, response) {
  await updateDoc(doc(db, 'orders', orderId), {
    customerNoShowResponse: response,
    customerNoShowRespondedAt: serverTimestamp(),
  });
}

/**
 * האם למשתמש יש הזמנה פעילה כרגע. תאום ל-`hasActiveOrders`
 * ב-`orders.ts:1026`, כולל רשימות הסטטוסים.
 *
 * ⚠️ **הבדיקה הזו נוספה באפליקציה ב-21.8 כהגנה על כסף, לא כנוחות.**
 * הנימוק שם, מילה במילה: *"אצל מוביל זו הייתה דרך מלאה להתחמק מהמחיר
 * של ביטול — לוקחים הזמנה, מוחקים חשבון, ואין קנס פיקדון, אין סטרייק
 * ואין השעיה. אצל לקוח זה משאיר מוביל בדרך להזמנה של אף אחד."*
 *
 * ⚠️ **הרשימה ללקוח רחבה מזו של המוביל בכוונה.** לקוח עם הזמנה
 * ב-`pending_payment` או `pending_pricing` הוא לקוח שיש לו התחייבות
 * פתוחה מולנו; מוביל באותם סטטוסים אינו משובץ לכלום.
 *
 * ⚠️ האתר הוא ממשק לקוח בלבד, אבל השאילתה כוללת גם `driverId` —
 * **אותו משתמש יכול להיות מוביל שנכנס מהדפדפן.** בדיקה שמסתכלת רק על
 * `customerId` הייתה משאירה בדיוק את חור-הבריחה שהאפליקציה סגרה.
 */
/**
 * ⚠️ **לא רשימה חדשה.** `ACTIVE_CUSTOMER_STATUSES` הצר (שורה 63) הוא
 * "יש הזמנה פעילה" לצורך נעילת מתג ההתראות, ואינו כולל את השלבים שלפני
 * התשלום — כלומר לקוח שההזמנה שלו ממתינה לתשלום היה עובר את הבדיקה
 * ומוחק חשבון עם התחייבות פתוחה. `OPEN_CUSTOMER_STATUSES` הוא בדיוק
 * הקבוצה ש-`orders.ts:1030` בודק מולה, ולכן הוא זה שנמצא בשימוש כאן.
 *
 * ההכרזה הראשונה שכתבתי כאן הייתה `ACTIVE_CUSTOMER_STATUSES` — שם שכבר
 * תפוס בקובץ הזה. זו הייתה הכרזה כפולה שמפילה את **כל** דף שמייבא את
 * המודול, לא רק את המחיקה.
 */
const DELETION_BLOCKING_DRIVER_STATUSES = ['assigned', 'en_route', 'unloading', 'in_progress'];

export async function hasActiveOrders(uid) {
  const [asDriver, asCustomer] = await Promise.all([
    getDocs(query(collection(db, 'orders'), where('driverId', '==', uid), where('status', 'in', DELETION_BLOCKING_DRIVER_STATUSES))),
    getDocs(query(collection(db, 'orders'), where('customerId', '==', uid), where('status', 'in', OPEN_CUSTOMER_STATUSES))),
  ]);
  return !asDriver.empty || !asCustomer.empty;
}
