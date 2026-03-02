import * as functions from "firebase-functions";
import * as admin from "firebase-admin";
import axios from "axios";

admin.initializeApp();
const db = admin.firestore();

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY!;
const PAYSTACK_CALLBACK_URL = process.env.PAYSTACK_CALLBACK_URL!;

const PAYSTACK_BASE = "https://api.paystack.co";

function toMinorUnitsZAR(rands: number) {
  // Paystack expects amount in minor units (e.g. kobo/cent)
  // For ZAR: cents => multiply by 100
  return Math.round(Number(rands || 0) * 100);
}

// 1) Initialize transaction (callable)
export const paystackInitialize = functions.https.onCall(
  async (data, context) => {
    // Require auth so random people can’t initialize payments on your bill
    if (!context.auth) {
      throw new functions.https.HttpsError(
        "unauthenticated",
        "Login required.",
      );
    }

    const { amount, cart, deliveryType, address, notes } = data ?? {};
    const email = (context.auth.token.email as string) || "";

    if (!email) {
      throw new functions.https.HttpsError(
        "failed-precondition",
        "User email missing.",
      );
    }

    const total = Number(amount);
    if (!total || total <= 0) {
      throw new functions.https.HttpsError(
        "invalid-argument",
        "Amount must be > 0.",
      );
    }

    // Optional: create a “pending” order doc now
    const orderRef = db.collection("orders").doc();
    const orderId = orderRef.id;

    await orderRef.set({
      orderId,
      userId: context.auth.uid,
      email,
      cart: Array.isArray(cart) ? cart : [],
      deliveryType: deliveryType ?? "pickup",
      address: address ?? "",
      notes: notes ?? "",
      total,
      status: "payment_pending",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // Paystack initialize payload (authorization_url + reference returned) :contentReference[oaicite:4]{index=4}
    const payload = {
      email,
      amount: toMinorUnitsZAR(total),
      currency: "ZAR",
      callback_url: PAYSTACK_CALLBACK_URL,
      metadata: {
        orderId,
        userId: context.auth.uid,
        deliveryType: deliveryType ?? "pickup",
      },
    };

    try {
      const resp = await axios.post(
        `${PAYSTACK_BASE}/transaction/initialize`,
        payload,
        {
          headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
            "Content-Type": "application/json",
          },
        },
      );

      const authorization_url = resp.data?.data?.authorization_url;
      const reference = resp.data?.data?.reference;

      if (!authorization_url || !reference) {
        throw new Error(
          "Paystack response missing authorization_url/reference.",
        );
      }

      // Save reference to the order
      await orderRef.update({
        paystackReference: reference,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      return { authorization_url, reference, orderId };
    } catch (e: any) {
      console.error("Paystack init error:", e?.response?.data || e?.message);

      await orderRef.update({
        status: "payment_init_failed",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        paymentError: e?.response?.data || e?.message || "init_failed",
      });

      throw new functions.https.HttpsError(
        "internal",
        "Failed to initialize payment.",
      );
    }
  },
);

// 2) Verify transaction (callable)
export const paystackVerify = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Login required.");
  }

  const { reference } = data ?? {};
  if (!reference) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "reference is required.",
    );
  }

  try {
    // Verify endpoint :contentReference[oaicite:5]{index=5}
    const resp = await axios.get(
      `${PAYSTACK_BASE}/transaction/verify/${reference}`,
      {
        headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` },
      },
    );

    const payData = resp.data?.data;
    const status = payData?.status; // "success" etc
    const amountMinor = Number(payData?.amount || 0);
    const currency = String(payData?.currency || "");

    // Pull metadata we stored in initialize
    const orderId = payData?.metadata?.orderId as string | undefined;

    if (orderId) {
      const orderRef = db.collection("orders").doc(orderId);
      const snap = await orderRef.get();
      if (!snap.exists) {
        throw new Error("Order not found for metadata.orderId");
      }

      // Security: ensure this order belongs to the current user
      const order = snap.data() as any;
      if (order.userId !== context.auth.uid) {
        throw new functions.https.HttpsError(
          "permission-denied",
          "Not your order.",
        );
      }

      if (status === "success") {
        await orderRef.update({
          status: "paid",
          paidAt: admin.firestore.FieldValue.serverTimestamp(),
          paystackStatus: status,
          paystackAmountMinor: amountMinor,
          paystackCurrency: currency,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      } else {
        await orderRef.update({
          status: "payment_failed",
          paystackStatus: status,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
    }

    return {
      ok: true,
      status,
      amountMinor,
      currency,
      raw: resp.data,
    };
  } catch (e: any) {
    console.error("Paystack verify error:", e?.response?.data || e?.message);
    throw new functions.https.HttpsError(
      "internal",
      "Failed to verify payment.",
    );
  }
});
