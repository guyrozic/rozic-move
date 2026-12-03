// פרטי הצד השני בהזמנה (המוביל) — מראה `src/services/publicProfile.ts` באפליקציה.
// ⚠️ 3.12 (שלב 2): לא קוראים כאן users/{uid} של משתמש אחר. המקורות הם
// orders/{id}/private/parties ו-publicProfile/{uid} בלבד.
import { doc, getDoc } from 'https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js';
import { db } from './firebase.js';

/** שם תצוגה ציבורי (publicProfile/{uid}, נכתב ע"י syncPublicProfile). null אם אין מסמך. */
export async function getPublicProfile(uid) {
  if (!uid) return null;
  try {
    const snap = await getDoc(doc(db, 'publicProfile', uid));
    return snap.exists() ? { id: snap.id, ...snap.data() } : null;
  } catch (e) {
    console.warn('[users] publicProfile read failed', e?.code || e);
    return null;
  }
}

/**
 * מראה `getOrderParty` ב-src/services/publicProfile.ts (ענף w2-public-profile):
 * orders/{orderId}/private/parties -> (נפילה) users/{uid}. מוחזר בצורת `users`
 * (`name`, `photoUrl`, `phone`, רכב, `idVerificationStatus`) כדי שהכרטיסים
 * הקיימים לא ישתנו. מסמך `parties` נכתב ע"י הטריגר רק אחרי שיבוץ; לפני
 * שהטריגר נפרס הוא פשוט לא קיים והנפילה עובדת כמו היום.
 */
export async function getOrderDriver(orderId, driverUid) {
  if (!driverUid) return null;
  if (orderId) {
    try {
      const snap = await getDoc(doc(db, 'orders', orderId, 'private', 'parties'));
      const d = snap.exists() ? snap.data() : null;
      const party = d && d.driverId === driverUid ? d.driver : null;
      if (party) {
        return {
          id: driverUid,
          name: party.name || '',
          phone: party.phone || null,
          photoUrl: party.photoUrl ?? null,
          vehicleType: party.vehicleType ?? null,
          vehicleMake: party.vehicleMake ?? null,
          vehicleModel: party.vehicleModel ?? null,
          vehiclePlate: party.vehiclePlate ?? null,
          idVerificationStatus: party.idVerified === true ? 'verified' : null,
        };
      }
    } catch (e) {
      // permission-denied לפני שהחוק/הטריגר פרוסים הוא צפוי; כל השאר (רשת) נרשם.
      if (e?.code !== 'permission-denied') console.warn('[users] parties read failed', e?.code || e);
    }
  }
  // 3.12 — שלב 2: אין יותר נפילה ל-users/{uid} של המוביל (החוק נסגר למי שאינו המשתמש עצמו).
  // נפילה לפרופיל הציבורי בלבד: שם ותמונה, בלי טלפון ורכב — כמו `fallbackParty` באפליקציה.
  // נבדק 3.12: לכל 8 ההזמנות עם מוביל יש `private/parties`, כך שזה מצב קצה של שנייה אחרי שיבוץ.
  const pub = await getPublicProfile(driverUid);
  if (!pub) return null;
  return {
    id: driverUid, name: pub.displayName || '', phone: null, photoUrl: pub.photoUrl ?? null,
    vehicleType: null, vehicleMake: null, vehicleModel: null, vehiclePlate: null,
    idVerificationStatus: pub.idVerified === true ? 'verified' : null,
  };
}

// Mirrors VEHICLE_LABELS + formatVehicle in Hovalot's src/constants/vehicleTypes.ts.
const VEHICLE_LABELS = {
  car: 'רכב נוסעים',
  van: 'טנדר / ואן',
  truck: 'משאית',
  trailer: 'נגרר',
  scooter: 'קטנוע',
  truck_small: 'משאית קטנה',
  truck_large: 'משאית גדולה',
};

/** Prefers the driver's actual make+model over the generic vehicleType category — see formatVehicle() in vehicleTypes.ts. */
export function formatVehicle(profile) {
  if (!profile) return null;
  const makeModel = [profile.vehicleMake, profile.vehicleModel].filter(Boolean).join(' ').trim();
  if (makeModel) return makeModel;
  if (profile.vehicleType) return VEHICLE_LABELS[profile.vehicleType] ?? profile.vehicleType;
  return null;
}
