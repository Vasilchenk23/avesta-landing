
import { NextResponse } from "next/server";
import crypto from "crypto";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";

let cachedPublicKey: string | null = null;

async function getMonoPublicKey(forceRefresh = false) {
  if (cachedPublicKey && !forceRefresh) {
    return cachedPublicKey;
  }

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

  if (!data.key) {
    throw new Error("Monobank public key is missing");
  }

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

  return verifier.verify(
    publicKey,
    Buffer.from(signature, "base64")
  );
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
    const errorText = await response.text();
    console.error("MONO STATUS ERROR:", response.status, errorText);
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
    console.error("Telegram notification error:", result);
    throw new Error("Telegram notification failed");
  }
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

    if (!webhook.invoiceId) {
      return NextResponse.json({ ok: true });
    }

    // Нас интересуют только успешные платежи.
    if (webhook.status !== "success") {
      return NextResponse.json({ ok: true });
    }

    // Получаем фактический статус счёта непосредственно у Monobank.
    const invoice = await getInvoiceStatus(webhook.invoiceId);

    if (
      invoice.status !== "success" ||
      invoice.invoiceId !== webhook.invoiceId
    ) {
      throw new Error("Invoice is not confirmed by Monobank");
    }

    // Ищем соответствующий заказ в нашей базе.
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
      console.error("Order not found:", invoice.invoiceId);
      return NextResponse.json(
        { error: "Order not found" },
        { status: 404 }
      );
    }

    // Сверяем reference, сумму и валюту с сохранённым заказом.
    if (
      invoice.reference !== order.reference ||
      Number(invoice.amount) !== order.amount ||
      Number(invoice.ccy) !== order.currency
    ) {
      console.error("Payment data mismatch:", {
        invoiceId: invoice.invoiceId,
        referenceMatches: invoice.reference === order.reference,
        amountMatches: Number(invoice.amount) === order.amount,
        currencyMatches: Number(invoice.ccy) === order.currency,
      });

      return NextResponse.json(
        { error: "Payment data mismatch" },
        { status: 400 }
      );
    }

    // Обновляем статус заказа.
    const { error: updateError } = await supabaseAdmin
      .from("orders")
      .update({
        status: "success",
        paid_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("invoice_id", invoice.invoiceId);

    if (updateError) {
      console.error("Order update error:", updateError);
      throw new Error("Could not update order");
    }

    // Атомарно забираем право отправить Telegram-уведомление.
    // Повторный webhook не сможет забрать уже обработанный заказ.
    const { data: claimedOrder, error: claimError } = await supabaseAdmin
      .from("orders")
      .update({ telegram_sent: true })
      .eq("invoice_id", invoice.invoiceId)
      .eq("telegram_sent", false)
      .select("invoice_id")
      .maybeSingle();

    if (claimError) {
      console.error("Telegram claim error:", claimError);
      throw new Error("Could not claim Telegram notification");
    }

    // Уведомление уже отправляется или было отправлено ранее.
    if (!claimedOrder) {
      return NextResponse.json({ ok: true });
    }

    try {
      await sendTelegramNotification(invoice, order.course_name);
    } catch (telegramError) {
      // Разрешаем повторную попытку, если Telegram явно сообщил об ошибке.
      await supabaseAdmin
        .from("orders")
        .update({ telegram_sent: false })
        .eq("invoice_id", invoice.invoiceId);

      throw telegramError;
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
