
import { NextResponse } from "next/server";
import crypto from "crypto";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";

let cachedPublicKey: string | null = null;

async function getMonoPublicKey(forceRefresh = false) {
  if (cachedPublicKey && !forceRefresh) return cachedPublicKey;

  const token = process.env.MONO_TOKEN;
  if (!token) throw new Error("MONO_TOKEN is missing");

  const response = await fetch(
    "https://api.monobank.ua/api/merchant/pubkey",
    {
      headers: { "X-Token": token },
      cache: "no-store",
    }
  );

  if (!response.ok) {
    throw new Error("Failed to get Monobank public key");
  }

  const data = await response.json();

  if (!data.key) throw new Error("Monobank public key is missing");

  cachedPublicKey = Buffer.from(data.key, "base64").toString("utf8");
  return cachedPublicKey;
}

function verifyMonoSignature(
  body: string,
  signature: string,
  publicKey: string
) {
  const verifier = crypto.createVerify("SHA256");
  verifier.update(body);
  verifier.end();

  return verifier.verify(publicKey, Buffer.from(signature, "base64"));
}

async function getInvoiceStatus(invoiceId: string) {
  const token = process.env.MONO_TOKEN;
  if (!token) throw new Error("MONO_TOKEN is missing");

  const response = await fetch(
    `https://api.monobank.ua/api/merchant/invoice/status?invoiceId=${encodeURIComponent(invoiceId)}`,
    {
      headers: { "X-Token": token },
      cache: "no-store",
    }
  );

  if (!response.ok) {
    console.error("MONO STATUS ERROR:", response.status);
    throw new Error("Failed to get invoice status");
  }

  return response.json();
}

async function sendTelegramNotification(
  invoice: any,
  courseName: string
) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!botToken || !chatId) {
    throw new Error("Telegram environment variables are missing");
  }

  const amountInUah = Number(invoice.amount) / 100;

  const message = [
    "✅ ЗАМОВЛЕННЯ AVESTA УСПІШНО ОПЛАЧЕНО",
    "",
    `Курс: ${courseName}`,
    `Сума: ${amountInUah} грн`,
    "",
    `Invoice ID: ${invoice.invoiceId}`,
  ].join("\n");

  const response = await fetch(
    `https://api.telegram.org/bot${botToken}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
      }),
    }
  );

  const result = await response.json();

  if (!response.ok || !result.ok) {
    console.error("Telegram notification failed");
    throw new Error("Telegram notification failed");
  }
}

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function normalizePhone(phone: string) {
  return phone.replace(/\D/g, "");
}

function hashSha256(value: string) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

async function sendMetaPurchase(order: any, eventId: string) {
  const accessToken = process.env.META_ACCESS_TOKEN;
  const pixelId = process.env.META_PIXEL_ID;

  if (!accessToken || !pixelId) {
    throw new Error("Meta environment variables are missing");
  }

  const userData: Record<string, string[]> = {};

  if (order.customer_email) {
    const email = normalizeEmail(order.customer_email);
    if (email) userData.em = [hashSha256(email)];
  }

  if (order.customer_phone) {
    const phone = normalizePhone(order.customer_phone);
    if (phone) userData.ph = [hashSha256(phone)];
  }

  const paidAt = order.paid_at
    ? Math.floor(new Date(order.paid_at).getTime() / 1000)
    : Math.floor(Date.now() / 1000);

  const event = {
    event_name: "Purchase",
    event_time: paidAt,
    event_id: eventId,
    action_source: "website",
    event_source_url: "https://www.avestan.com.ua/payment/result",
    user_data: userData,
    custom_data: {
      currency: "UAH",
      value: Number(order.amount) / 100,
      order_id: String(order.invoice_id),
      content_name: order.course_name,
    },
  };

  const body: Record<string, any> = {
    data: [event],
  };

  if (process.env.META_TEST_EVENT_CODE) {
    body.test_event_code = process.env.META_TEST_EVENT_CODE;
  }

  const response = await fetch(
    `https://graph.facebook.com/v25.0/${pixelId}/events?access_token=${encodeURIComponent(accessToken)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    }
  );

  const result = await response.json();

  if (!response.ok || result.error) {
    console.error("Meta Purchase event failed:", {
      status: response.status,
      code: result.error?.code,
      type: result.error?.type,
    });
    throw new Error("Meta Purchase event failed");
  }

  console.log("Meta Purchase event accepted:", {
    eventsReceived: result.events_received,
  });
}

export async function POST(request: Request) {
  try {
    const signature = request.headers.get("x-sign");

    if (!signature) {
      return NextResponse.json(
        { error: "Invalid signature" },
        { status: 401 }
      );
    }

    const rawBody = await request.text();

    let publicKey = await getMonoPublicKey();
    let isValid = verifyMonoSignature(rawBody, signature, publicKey);

    if (!isValid) {
      publicKey = await getMonoPublicKey(true);
      isValid = verifyMonoSignature(rawBody, signature, publicKey);
    }

    if (!isValid) {
      return NextResponse.json(
        { error: "Invalid signature" },
        { status: 401 }
      );
    }

    const webhook = JSON.parse(rawBody);

    if (!webhook.invoiceId || webhook.status !== "success") {
      return NextResponse.json({ ok: true });
    }

    const invoice = await getInvoiceStatus(webhook.invoiceId);

    if (
      invoice.status !== "success" ||
      invoice.invoiceId !== webhook.invoiceId
    ) {
      throw new Error("Invoice is not confirmed by Monobank");
    }

    const { data: order, error: orderError } = await supabaseAdmin
      .from("orders")
      .select("*")
      .eq("invoice_id", invoice.invoiceId)
      .maybeSingle();

    if (orderError) {
      console.error("Order lookup error:", orderError);
      throw new Error("Could not find order");
    }

    if (!order) {
      console.error("Order not found");
      return NextResponse.json(
        { error: "Order not found" },
        { status: 404 }
      );
    }

    if (
      invoice.reference !== order.reference ||
      Number(invoice.amount) !== Number(order.amount) ||
      Number(invoice.ccy) !== Number(order.currency)
    ) {
      console.error("Payment data mismatch");

      return NextResponse.json(
        { error: "Payment data mismatch" },
        { status: 400 }
      );
    }

    const paidAt = order.paid_at || new Date().toISOString();

    const { error: updateError } = await supabaseAdmin
      .from("orders")
      .update({
        status: "success",
        paid_at: paidAt,
        updated_at: new Date().toISOString(),
      })
      .eq("invoice_id", invoice.invoiceId);

    if (updateError) {
      console.error("Order update error:", updateError);
      throw new Error("Could not update order");
    }

    const failures: string[] = [];

    // Telegram обробляється незалежно від Meta.
    const { data: telegramClaim, error: telegramClaimError } =
      await supabaseAdmin
        .from("orders")
        .update({ telegram_sent: true })
        .eq("invoice_id", invoice.invoiceId)
        .eq("telegram_sent", false)
        .select("invoice_id")
        .maybeSingle();

    if (telegramClaimError) {
      console.error("Telegram claim error:", telegramClaimError);
      failures.push("Telegram claim");
    } else if (telegramClaim) {
      try {
        await sendTelegramNotification(invoice, order.course_name);
      } catch (error) {
        await supabaseAdmin
          .from("orders")
          .update({ telegram_sent: false })
          .eq("invoice_id", invoice.invoiceId);

        console.error("Telegram send error:", error);
        failures.push("Telegram send");
      }
    }

    // Стабільний event_id для повторних webhook-повідомлень.
    const eventId = crypto
      .createHash("sha256")
      .update(`avesta-purchase-${invoice.invoiceId}`)
      .digest("hex");

    // Атомарно забираємо право відправити Purchase у Meta.
    const { data: purchaseClaim, error: purchaseClaimError } =
      await supabaseAdmin
        .from("orders")
        .update({
          purchase_sent: true,
          purchase_event_id: eventId,
        })
        .eq("invoice_id", invoice.invoiceId)
        .eq("purchase_sent", false)
        .select("invoice_id")
        .maybeSingle();

    if (purchaseClaimError) {
      console.error("Meta purchase claim error:", purchaseClaimError);
      failures.push("Meta claim");
    } else if (purchaseClaim) {
      try {
        await sendMetaPurchase(
          { ...order, paid_at: paidAt },
          eventId
        );
      } catch (error) {
        // Дозволяємо повторну спробу, якщо Meta повернула помилку.
        await supabaseAdmin
          .from("orders")
          .update({ purchase_sent: false })
          .eq("invoice_id", invoice.invoiceId);

        console.error("Meta Purchase send error:", error);
        failures.push("Meta send");
      }
    }

    if (failures.length > 0) {
      throw new Error(`Notification failures: ${failures.join(", ")}`);
    }

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Webhook error:", error);

    return NextResponse.json(
      { error: "Webhook processing failed" },
      { status: 500 }
    );
  }
}
