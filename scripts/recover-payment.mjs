
import crypto from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const INVOICE_ID = "261224AgdMAphxU5P2p8";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

const supabase = createClient(
  required("NEXT_PUBLIC_SUPABASE_URL"),
  required("SUPABASE_SECRET_KEY")
);

async function main() {
  console.log("1. Проверяю оплату в Monobank...");

  const monoResponse = await fetch(
    `https://api.monobank.ua/api/merchant/invoice/status?invoiceId=${encodeURIComponent(INVOICE_ID)}`,
    { headers: { "X-Token": required("MONO_TOKEN") } }
  );

  if (!monoResponse.ok) throw new Error("Monobank status request failed");

  const invoice = await monoResponse.json();

  if (invoice.status !== "success") {
    throw new Error("Monobank не подтверждает успешную оплату");
  }

  console.log("Оплата подтверждена.");

  console.log("2. Проверяю заказ в Supabase...");

  const { data: order, error } = await supabase
    .from("orders")
    .select("*")
    .eq("invoice_id", INVOICE_ID)
    .maybeSingle();

  if (error) throw error;
  if (!order) throw new Error("Заказ не найден");

  if (
    invoice.reference !== order.reference ||
    Number(invoice.amount) !== Number(order.amount) ||
    Number(invoice.ccy) !== Number(order.currency)
  ) {
    throw new Error("Данные платежа не совпадают с заказом");
  }

  const paidAt = order.paid_at || new Date().toISOString();

  const { error: updateError } = await supabase
    .from("orders")
    .update({
      status: "success",
      paid_at: paidAt,
      updated_at: new Date().toISOString(),
    })
    .eq("invoice_id", INVOICE_ID);

  if (updateError) throw updateError;

  console.log("Заказ отмечен оплаченным.");

  if (!order.telegram_sent) {
    console.log("3. Отправляю уведомление в Telegram...");

    const message = [
      "✅ ЗАМОВЛЕННЯ AVESTA УСПІШНО ОПЛАЧЕНО",
      "",
      `Курс: ${order.course_name}`,
      `Сума: ${Number(order.amount) / 100} грн`,
      "",
      `Invoice ID: ${INVOICE_ID}`,
    ].join("\n");

    const telegramResponse = await fetch(
      `https://api.telegram.org/bot${required("TELEGRAM_BOT_TOKEN")}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: required("TELEGRAM_CHAT_ID"),
          text: message,
        }),
      }
    );

    const telegramResult = await telegramResponse.json();

    if (!telegramResponse.ok || !telegramResult.ok) {
      throw new Error("Telegram не подтвердил отправку");
    }

    const { error: telegramUpdateError } = await supabase
      .from("orders")
      .update({ telegram_sent: true })
      .eq("invoice_id", INVOICE_ID);

    if (telegramUpdateError) throw telegramUpdateError;

    console.log("Telegram уведомление отправлено.");
  } else {
    console.log("Telegram уже отмечен отправленным — пропускаю.");
  }

  if (!order.purchase_sent) {
    console.log("4. Отправляю Purchase в Meta...");

    const userData = {};

    if (order.customer_email) {
      userData.em = [sha256(order.customer_email.trim().toLowerCase())];
    }

    if (order.customer_phone) {
      userData.ph = [
        sha256(order.customer_phone.replace(/\D/g, "")),
      ];
    }

    const eventId = sha256(`avesta-purchase-${INVOICE_ID}`);

    const body = {
      data: [{
        event_name: "Purchase",
        event_time: Math.floor(new Date(paidAt).getTime() / 1000),
        event_id: eventId,
        action_source: "website",
        event_source_url: "https://www.avestan.com.ua/payment/result",
        user_data: userData,
        custom_data: {
          currency: "UAH",
          value: Number(order.amount) / 100,
          order_id: INVOICE_ID,
          content_name: order.course_name,
        },
      }],
    };

    if (process.env.META_TEST_EVENT_CODE) {
      body.test_event_code = process.env.META_TEST_EVENT_CODE;
    }

    const metaResponse = await fetch(
      `https://graph.facebook.com/v25.0/${required("META_PIXEL_ID")}/events?access_token=${encodeURIComponent(required("META_ACCESS_TOKEN"))}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }
    );

    const metaResult = await metaResponse.json();

    if (
      !metaResponse.ok ||
      metaResult.error ||
      !(Number(metaResult.events_received) > 0)
    ) {
      console.error("Meta API не подтвердил событие:", {
        httpStatus: metaResponse.status,
        error: metaResult.error?.message,
        eventsReceived: metaResult.events_received,
      });
      throw new Error("Meta Purchase не подтверждён. Флаг не изменён.");
    }

    const { error: metaUpdateError } = await supabase
      .from("orders")
      .update({
        purchase_sent: true,
        purchase_event_id: eventId,
      })
      .eq("invoice_id", INVOICE_ID);

    if (metaUpdateError) throw metaUpdateError;

    console.log("Meta приняла Purchase. Событие записано в Supabase.");
    console.log("events_received:", metaResult.events_received);
  } else {
    console.log("Purchase уже отмечен отправленным — пропускаю.");
  }

  console.log("Готово. Обработка заказа завершена.");
}

main().catch((error) => {
  console.error("ОШИБКА:", error.message);
  process.exitCode = 1;
});
