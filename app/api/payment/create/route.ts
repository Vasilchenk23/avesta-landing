
import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";

const courses = {
  1: {
    name: "Структура Зодіаку",
    price: 99900,
  },
  2: {
    name: "Знаки Зодіаку",
    price: 99900,
  },
  3: {
    name: "Планети",
    price: 132000,
  },
  4: {
    name: "Кармічний",
    price: 132000,
  },
} as const;

type CourseId = keyof typeof courses;

async function sendNewOrderToTelegram({
  invoiceId,
  courseName,
  amount,
  name,
  phone,
  telegram,
  email,
  comment,
}: {
  invoiceId: string;
  courseName: string;
  amount: number;
  name: string;
  phone: string;
  telegram: string;
  email: string;
  comment: string;
}) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!botToken || !chatId) {
    console.error(
      "Telegram environment variables are missing"
    );
    return;
  }

  const amountInUah = amount / 100;

  const message = [
    "🟡 НОВЕ ЗАМОВЛЕННЯ AVESTA",
    "",
    `Курс: ${courseName}`,
    `Сума: ${amountInUah} грн`,
    "",
    `👤 Ім'я: ${name}`,
    `📞 Телефон: ${phone}`,
    `✈️ Telegram: ${telegram}`,
    `📧 Email: ${email}`,
    `💬 Коментар: ${comment || "Не залишено"}`,
    "",
    "Статус: очікує оплату",
    `Invoice ID: ${invoiceId}`,
  ].join("\n");

  try {
    const response = await fetch(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          chat_id: chatId,
          text: message,
        }),
      }
    );

    const result = await response.json();

    if (!response.ok || !result.ok) {
      console.error(
        "Telegram new order notification error:",
        result
      );
    }
  } catch (error) {
    console.error(
      "Telegram notification request failed:",
      error
    );
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();

    const courseId = Number(body.courseId);

    const name = String(
      body.customer?.name || ""
    ).trim();

    const phone = String(
      body.customer?.phone || ""
    ).trim();

    const telegram = String(
      body.customer?.telegram || ""
    ).trim();

    const email = String(
      body.customer?.email || ""
    )
      .trim()
      .toLowerCase();

    const comment = String(
      body.customer?.comment || ""
    ).trim();

    if (
      !courseId ||
      !(courseId in courses)
    ) {
      return NextResponse.json(
        { error: "Невідомий курс" },
        { status: 400 }
      );
    }

    if (!name || !phone || !telegram || !email) {
      return NextResponse.json(
        {
          error:
            "Необхідно вказати ім'я, телефон, Telegram та Email",
        },
        { status: 400 }
      );
    }

    if (
      !telegram.startsWith("@") ||
      telegram.length < 2
    ) {
      return NextResponse.json(
        {
          error:
            "Вкажіть Telegram нікнейм у форматі @username",
        },
        { status: 400 }
      );
    }

    const emailIsValid =
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

    if (!emailIsValid) {
      return NextResponse.json(
        { error: "Некоректний Email" },
        { status: 400 }
      );
    }

    if (
      name.length > 100 ||
      phone.length > 50 ||
      telegram.length > 100 ||
      email.length > 200 ||
      comment.length > 1000
    ) {
      return NextResponse.json(
        {
          error:
            "Контактні дані або коментар занадто довгі",
        },
        { status: 400 }
      );
    }

    const course =
      courses[courseId as CourseId];

    const token = process.env.MONO_TOKEN;

    if (!token) {
      console.error("MONO_TOKEN is missing");

      return NextResponse.json(
        {
          error:
            "Платіжна система не налаштована",
        },
        { status: 500 }
      );
    }

    const reference =
      `course-${courseId}-${crypto.randomUUID()}`;

    const monoResponse = await fetch(
      "https://api.monobank.ua/api/merchant/invoice/create",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Token": token,
        },
        body: JSON.stringify({
          amount: course.price,
          ccy: 980,

          merchantPaymInfo: {
            reference,
            destination:
              `Оплата курсу: ${course.name}`,
            comment:
              `AVESTA — ${course.name}`,
            customerEmails: [email],
          },

          redirectUrl:
            "https://avesta-landing.vercel.app/payment/result",

          webHookUrl:
            "https://avesta-landing.vercel.app/api/payment/webhook",
        }),
      }
    );

    const data = await monoResponse.json();

    if (!monoResponse.ok) {
      console.error(
        "Monobank invoice error:",
        data
      );

      return NextResponse.json(
        {
          error:
            "Не вдалося створити платіж",
        },
        { status: monoResponse.status }
      );
    }

    if (!data.invoiceId || !data.pageUrl) {
      console.error(
        "Invalid Monobank invoice response:",
        data
      );

      return NextResponse.json(
        {
          error:
            "Некоректна відповідь платіжної системи",
        },
        { status: 500 }
      );
    }

    const { error: orderError } =
      await supabaseAdmin
        .from("orders")
        .insert({
          invoice_id: data.invoiceId,
          reference,
          course_id: courseId,
          course_name: course.name,
          amount: course.price,
          currency: 980,
          status: "pending",

          customer_name: name,
          customer_phone: phone,
          customer_telegram: telegram,
          customer_email: email,
          customer_comment: comment || null,
        });

    if (orderError) {
      console.error(
        "Order save error:",
        orderError
      );

      return NextResponse.json(
        {
          error:
            "Не вдалося зберегти замовлення",
        },
        { status: 500 }
      );
    }

    await sendNewOrderToTelegram({
      invoiceId: data.invoiceId,
      courseName: course.name,
      amount: course.price,
      name,
      phone,
      telegram,
      email,
      comment,
    });

    return NextResponse.json({
      invoiceId: data.invoiceId,
      pageUrl: data.pageUrl,
    });
  } catch (error) {
    console.error(
      "Payment creation error:",
      error
    );

    return NextResponse.json(
      {
        error:
          "Помилка створення платежу",
      },
      { status: 500 }
    );
  }
}
