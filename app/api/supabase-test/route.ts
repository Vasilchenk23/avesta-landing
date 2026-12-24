
import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";

export async function GET() {
  const { error } = await supabaseAdmin
    .from("orders")
    .select("id")
    .limit(1);

  if (error) {
    console.error("Supabase connection error:", error);

    return NextResponse.json(
      { success: false, message: "Database connection failed" },
      { status: 500 }
    );
  }

  return NextResponse.json({ success: true });
}
