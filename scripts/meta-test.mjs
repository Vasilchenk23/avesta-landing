
import crypto from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const hash = (value) =>
  crypto.createHash("sha256").update(value).digest("hex");

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SECRET_KEY
);

const { data: order, error } = await supabase
  .from("orders")
  .select("customer_email, customer_phone")
  .eq("invoice_id", "261224AgdMAphxU5P2p8")
  .single();

if (error) throw error;

const userData = {};

if (order.customer_email) {
  userData.em = [hash(order.customer_email.trim().toLowerCase())];
}

if (order.customer_phone) {
  userData.ph = [hash(order.customer_phone.replace(/\D/g, ""))];
}

if (!userData.em && !userData.ph) {
  throw new Error("В заказе нет данных клиента для теста");
}

const response = await fetch(
  `https://graph.facebook.com/v25.0/${process.env.META_PIXEL_ID}/events?access_token=${encodeURIComponent(process.env.META_ACCESS_TOKEN)}`,
  {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      data: [{
        event_name: "AvestaCapiTest",
        event_time: Math.floor(Date.now() / 1000),
        event_id: `avesta-test-${Date.now()}`,
        action_source: "website",
        event_source_url: "https://www.avestan.com.ua/",
        user_data: userData,
      }],
      test_event_code: process.env.META_TEST_EVENT_CODE,
    }),
  }
);

const result = await response.json();
console.log(JSON.stringify(result, null, 2));

if (!response.ok || result.error) process.exitCode = 1;
